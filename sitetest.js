'use strict';
/**
 * OpsLens 站点延迟与端口检测
 *
 * 参考 ip.skk.moe 的「国内/国际常用站点延迟」思路，但做了两处针对性改动：
 *
 * 1) 不只测 HTTP 首字节，而是分段测「DNS → TCP → TLS → 首字节」。
 *    单看总时延无法定位慢在哪一段：如果 DNS 就慢，那是解析问题；
 *    TCP 慢说明路由绕行或丢包；TLS 慢通常是证书链或中间设备；
 *    首字节慢才是服务端处理慢。这个问题在排障时几乎是必问的。
 *
 * 2) 端口检测并发执行并区分「关闭(ECONNREFUSED)」与「超时(被防火墙丢弃)」。
 *    这两者的含义完全不同：前者说明主机活着但没开这个端口，
 *    后者说明包被中间设备静默丢了 —— 后者往往是公司防火墙或运营商限制。
 */

const net = require('net');
const tls = require('tls');
const dns = require('dns').promises;

/**
 * 站点清单：按「国内 / 国际」分组
 * 只选真实可连、且长期稳定的 Web 端点，避免误判为网络故障
 */
const SITE_TARGETS = [
  // 国内
  { id: 'baidu', name: '百度', group: 'cn', host: 'www.baidu.com', port: 443 },
  { id: 'bilibili', name: '哔哩哔哩', group: 'cn', host: 'www.bilibili.com', port: 443 },
  { id: 'qq', name: '腾讯', group: 'cn', host: 'www.qq.com', port: 443 },
  { id: 'taobao', name: '淘宝', group: 'cn', host: 'www.taobao.com', port: 443 },
  { id: 'jd', name: '京东', group: 'cn', host: 'www.jd.com', port: 443 },
  { id: 'aliyun', name: '阿里云', group: 'cn', host: 'www.aliyun.com', port: 443 },
  // 国际
  { id: 'github', name: 'GitHub', group: 'intl', host: 'github.com', port: 443 },
  { id: 'cloudflare', name: 'Cloudflare', group: 'intl', host: 'www.cloudflare.com', port: 443 },
  { id: 'jsdelivr', name: 'jsDelivr', group: 'intl', host: 'cdn.jsdelivr.net', port: 443 },
  { id: 'google', name: 'Google', group: 'intl', host: 'www.google.com', port: 443 },
  { id: 'apple', name: 'Apple', group: 'intl', host: 'www.apple.com', port: 443 },
  { id: 'microsoft', name: 'Microsoft', group: 'intl', host: 'www.microsoft.com', port: 443 }
];

/** 常用端口清单（按用途分组，便于用户理解） */
const COMMON_PORTS = [
  { port: 80, name: 'HTTP', group: 'web' },
  { port: 443, name: 'HTTPS', group: 'web' },
  { port: 22, name: 'SSH', group: 'remote' },
  { port: 3389, name: 'RDP 远程桌面', group: 'remote' },
  { port: 21, name: 'FTP', group: 'file' },
  { port: 445, name: 'SMB 文件共享', group: 'file' },
  { port: 25, name: 'SMTP 邮件', group: 'mail' },
  { port: 110, name: 'POP3', group: 'mail' },
  { port: 143, name: 'IMAP', group: 'mail' },
  { port: 53, name: 'DNS', group: 'net' },
  { port: 3306, name: 'MySQL', group: 'db' },
  { port: 5432, name: 'PostgreSQL', group: 'db' },
  { port: 6379, name: 'Redis', group: 'db' },
  { port: 8080, name: 'HTTP 备用', group: 'web' }
];

const DEFAULT_TIMEOUT = 5000;

/** 单次 TCP 连接测试，返回耗时与失败原因分类 */
function tcpConnect(host, port, timeoutMs = DEFAULT_TIMEOUT) {
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = new net.Socket();
    let settled = false;

    const finish = (state, errorCode) => {
      if (settled) return;
      settled = true;
      const ms = Date.now() - start;
      socket.destroy();
      resolve({ state, ms, error: errorCode || null });
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish('open'));
    socket.once('timeout', () => finish('timeout', 'TIMEOUT'));
    socket.once('error', (e) => {
      const code = e.code || e.message;
      // ECONNREFUSED：主机可达但端口未监听（明确"关闭"）
      // 其余（ETIMEDOUT/EHOSTUNREACH/ENETUNREACH）：被丢包或路由不可达
      if (code === 'ECONNREFUSED') finish('closed', code);
      else finish('filtered', code);
    });

    try {
      socket.connect(port, host);
    } catch (e) {
      finish('filtered', e.message);
    }
  });
}

/** DNS 解析耗时 */
async function timedResolve(host, timeoutMs = 4000) {
  const start = Date.now();
  try {
    const r = await Promise.race([
      dns.lookup(host),
      new Promise((_, rej) => setTimeout(() => rej(new Error('DNS_TIMEOUT')), timeoutMs))
    ]);
    return { ok: true, ms: Date.now() - start, address: r.address };
  } catch (e) {
    return { ok: false, ms: Date.now() - start, error: e.message };
  }
}

/** TLS 握手耗时（含证书信息） */
function timedTls(host, port, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const finish = (ok, extra) => {
      if (settled) return;
      settled = true;
      resolve(Object.assign({ ok, ms: Date.now() - start }, extra || {}));
    };
    const socket = tls.connect(
      { host, port, servername: host, rejectUnauthorized: false, timeout: timeoutMs },
      () => {
        const cert = socket.getPeerCertificate() || {};
        socket.end();
        finish(true, {
          protocol: socket.getProtocol(),
          issuer: (cert.issuer && (cert.issuer.O || cert.issuer.CN)) || null,
          validTo: cert.valid_to || null
        });
      }
    );
    socket.once('error', (e) => finish(false, { error: e.code || e.message }));
    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      finish(false, { error: 'TLS 超时' });
    });
  });
}

/** HTTP 首字节时延 */
function timedTtfb(host, port, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const finish = (ok, extra) => {
      if (settled) return;
      settled = true;
      resolve(Object.assign({ ok, ms: Date.now() - start }, extra || {}));
    };

    // 443 走 https，其余走 http。不能凭 tls.get 判断（tls 模块没有 get 方法）
    const mod = port === 443 ? require('https') : require('http');
    const req = mod.get(
      {
        host,
        port,
        path: '/',
        timeout: timeoutMs,
        rejectUnauthorized: false,
        headers: { 'User-Agent': 'OpsLens/1.2' }
      },
      (res) => {
        res.once('data', () => {
          finish(true, { status: res.statusCode });
          res.destroy();
          req.destroy();
        });
        res.once('end', () => finish(true, { status: res.statusCode }));
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish(false, { error: '首字节超时' });
    });
    req.once('error', (e) => finish(false, { error: e.code || e.message }));
  });
}

/**
 * 测试单个站点：分段耗时
 * 任一阶段失败即停止后续阶段（因为后续必然也失败）
 */
async function testSite(target, timeoutMs) {
  const result = {
    id: target.id,
    name: target.name,
    group: target.group,
    host: target.host,
    port: target.port,
    dns: null,
    tcp: null,
    tls: null,
    ttfb: null,
    total: null,
    state: 'fail',
    address: null,
    error: null
  };

  const t0 = Date.now();

  // 1) DNS
  const d = await timedResolve(target.host, timeoutMs);
  result.dns = { ok: d.ok, ms: d.ms, error: d.error || null };
  if (!d.ok) {
    result.error = 'DNS 解析失败';
    result.total = Date.now() - t0;
    return result;
  }
  result.address = d.address;

  // 2) TCP
  const t = await tcpConnect(target.host, target.port, timeoutMs);
  result.tcp = { state: t.state, ms: t.ms, error: t.error };
  if (t.state !== 'open') {
    result.state = t.state === 'closed' ? 'closed' : 'unreachable';
    result.error = t.state === 'closed' ? '端口拒绝' : (t.error || 'TCP 不可达');
    result.total = Date.now() - t0;
    return result;
  }

  // 3) TLS（仅 443 等 TLS 端口）
  if (target.port === 443) {
    const s = await timedTls(target.host, target.port, timeoutMs);
    result.tls = { ok: s.ok, ms: s.ms, protocol: s.protocol || null, issuer: s.issuer || null, error: s.error || null };
  }

  // 4) 首字节
  if (target.port === 443) {
    const h = await timedTtfb(target.host, target.port, timeoutMs);
    result.ttfb = { ok: h.ok, ms: h.ms, status: h.status || null, error: h.error || null };
  }

  result.total = Date.now() - t0;
  result.state = result.ttfb && result.ttfb.ok ? 'ok'
    : result.tls && result.tls.ok ? 'degraded'
    : 'degraded';

  return result;
}

/**
 * 批量测试站点
 * 并发执行但限制并发数，避免瞬间打满连接数导致自身成为瓶颈
 */
async function testSites(targets, options = {}) {
  const list = Array.isArray(targets) && targets.length ? targets : SITE_TARGETS;
  const timeoutMs = options.timeout || DEFAULT_TIMEOUT;
  const concurrency = options.concurrency || 6;

  const results = new Array(list.length);
  let cursor = 0;

  async function worker() {
    while (cursor < list.length) {
      const i = cursor;
      cursor += 1;
      try {
        results[i] = await testSite(list[i], timeoutMs);
      } catch (e) {
        results[i] = {
          id: list[i].id, name: list[i].name, group: list[i].group,
          host: list[i].host, port: list[i].port,
          state: 'error', error: e.message, total: null
        };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));

  // 汇总：按分组算平均时延与可用率
  const summarize = (group) => {
    const arr = results.filter((r) => r && r.group === group && r.total !== null);
    if (arr.length === 0) return { count: 0, avgMs: null, okCount: 0, okRate: null };
    const okArr = arr.filter((r) => r.state === 'ok');
    const avg = okArr.length
      ? Math.round(okArr.reduce((a, r) => a + r.total, 0) / okArr.length)
      : null;
    return {
      count: arr.length,
      avgMs: avg,
      okCount: okArr.length,
      okRate: Math.round((okArr.length / arr.length) * 100)
    };
  };

  return {
    results,
    summary: {
      cn: summarize('cn'),
      intl: summarize('intl')
    },
    testedAt: Date.now()
  };
}

/**
 * 端口检测
 * @param {string} host 目标主机
 * @param {Array<number>} ports 端口列表
 */
async function checkPorts(host, ports, options = {}) {
  const timeoutMs = options.timeout || 3000;
  const concurrency = options.concurrency || 8;
  const list = (Array.isArray(ports) ? ports : []).filter((p) => Number.isInteger(p) && p > 0 && p < 65536);

  if (list.length === 0) return { host, results: [], summary: null };

  const results = new Array(list.length);
  let cursor = 0;

  async function worker() {
    while (cursor < list.length) {
      const i = cursor;
      cursor += 1;
      const port = list[i];
      const r = await tcpConnect(host, port, timeoutMs);
      const meta = COMMON_PORTS.find((p) => p.port === port);
      results[i] = {
        port,
        service: meta ? meta.name : null,
        group: meta ? meta.group : null,
        state: r.state,
        ms: r.ms,
        error: r.error
      };
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));

  const open = results.filter((r) => r.state === 'open');
  const closed = results.filter((r) => r.state === 'closed');
  const filtered = results.filter((r) => r.state === 'filtered');
  const timeout = results.filter((r) => r.state === 'timeout');

  return {
    host,
    results,
    summary: {
      total: results.length,
      open: open.length,
      closed: closed.length,
      filtered: filtered.length + timeout.length,
      openPorts: open.map((r) => r.port)
    },
    checkedAt: Date.now()
  };
}

module.exports = {
  SITE_TARGETS,
  COMMON_PORTS,
  testSites,
  checkPorts,
  testSite,
  tcpConnect
};
