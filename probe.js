'use strict';
/**
 * OpsLens 网络六层探测引擎
 * 对应 PRD 第 6 章 FR-NET-01 ~ FR-NET-11
 *
 * 分层：L1 网卡链路 / L2 网关内网 / L3 域名解析 / L4 出口公网 / L5 目标服务 / L6 链路质量
 * 策略：递进 + 短路。某层判定为「异常」后停止后续探测，结论直接指向该层。
 */

const os = require('os');
const dns = require('dns');
const net = require('net');
const tls = require('tls');
const { execFile } = require('child_process');
const si = require('systeminformation');
const P = require('./platform');

const STATUS = {
  OK: 'ok',
  SUSPECT: 'suspect',
  FAIL: 'fail',
  SKIPPED: 'skipped',
  UNKNOWN: 'unknown'
};

const LAYER_META = [
  { id: 'L1', name: '网卡链路', hint: '本机适配器与信号' },
  { id: 'L2', name: '网关内网', hint: '默认网关可达性' },
  { id: 'L3', name: '域名解析', hint: 'DNS 解析' },
  { id: 'L4', name: '出口公网', hint: '公网连通性' },
  { id: 'L5', name: '目标服务', hint: '业务端口' },
  { id: 'L6', name: '链路质量', hint: '延迟与丢包' }
];

/** 探测节点池：多运营商、多地域，用于区分单线路异常与全网异常 */
const PROBE_TARGETS = {
  /**
   * 出口节点：优先选择 443 开放的公共端点。
   * DNS 服务器（如 114.114.114.114）通常只开放 53 端口，不能直接用 443 判定可达性。
   */
  primary: [
    { host: 'www.baidu.com', name: '百度', isp: '多线', port: 443 },
    { host: 'www.aliyun.com', name: '阿里云', isp: '电信/联通', port: 443 }
  ],
  secondary: [
    { host: 'www.qq.com', name: '腾讯', isp: '多线', port: 443 },
    { host: 'www.jd.com', name: '京东', isp: '联通/电信', port: 443 }
  ],
  /** ICMP 探测节点：仅用于时延参考，不单独作为可达性判据 */
  icmpTargets: [
    { host: '223.5.5.5', name: '阿里 DNS' },
    { host: '119.29.29.29', name: '腾讯 DNS' }
  ],
  publicDns: ['223.5.5.5', '119.29.29.29', '8.8.8.8'],
  dnsTestDomains: ['www.baidu.com', 'www.qq.com', 'www.aliyun.com'],
  /** 服务预设：必须是真实可连的 Web 端点，否则会把「正常网络」误判为「服务故障」 */
  servicePresets: [
    { name: '搜索引擎', host: 'www.baidu.com', port: 443 },
    { name: '视频会议', host: 'meeting.tencent.com', port: 443 },
    { name: '代码托管', host: 'github.com', port: 443 },
    { name: '网盘服务', host: 'pan.baidu.com', port: 443 }
  ]
};

function withTimeout(promise, ms, label) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve({ timeout: true, label });
    }, ms);
    promise.then((v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    }).catch((e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ error: e.message || String(e), label });
    });
  });
}

/**
 * 以 Buffer 执行外部命令并按平台编码解码
 * Windows 中文系统的 ping/arp/tracert 输出为 GBK，按 UTF-8 解析会得到乱码，
 * 导致时延与丢包全部解析失败，进而把「网络正常」误判为「出口中断」（PRD 风险 R3）。
 * 具体编码策略与命令差异统一收敛在 platform.js。
 */
function execGBK(file, args, opts = {}) {
  return P.execText(file, args, opts);
}

/** ICMP ping（命令参数与输出解析按平台分发，见 platform.js） */async function ping(host, count = 4, timeoutMs = 4000) {
  return P.pingHost(host, count, timeoutMs);
}

/** TCP 端口连通性测试，返回握手耗时 */
function tcpConnect(host, port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = new net.Socket();
    let settled = false;
    const finish = (ok, errMsg) => {
      if (settled) return;
      settled = true;
      const ms = Date.now() - start;
      socket.destroy();
      resolve({ ok, ms, error: errMsg || null });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false, '连接超时'));
    socket.once('error', (e) => finish(false, e.code || e.message));
    try {
      socket.connect(port, host);
    } catch (e) {
      finish(false, e.message);
    }
  });
}

/** TLS 握手测试 */
function tlsHandshake(host, port = 443, timeoutMs = 6000) {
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
        const result = {
          protocol: socket.getProtocol(),
          validTo: cert.valid_to || null,
          issuer: (cert.issuer && (cert.issuer.O || cert.issuer.CN)) || null
        };
        socket.end();
        finish(true, result);
      }
    );
    socket.once('error', (e) => finish(false, { error: e.code || e.message }));
    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      finish(false, { error: 'TLS 握手超时' });
    });
  });
}

/** HTTP 首字节时延 */
function httpTtfb(url, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const finish = (ok, extra) => {
      if (settled) return;
      settled = true;
      resolve(Object.assign({ ok, ms: Date.now() - start }, extra || {}));
    };
    let mod;
    try {
      mod = url.startsWith('https') ? require('https') : require('http');
    } catch (e) {
      return finish(false, { error: e.message });
    }
    const req = mod.get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'OpsLens/1.0' } }, (res) => {
      res.once('data', () => {
        finish(true, { status: res.statusCode });
        res.destroy();
        req.destroy();
      });
      res.once('end', () => finish(true, { status: res.statusCode }));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish(false, { error: '首字节等待超时' });
    });
    req.once('error', (e) => finish(false, { error: e.code || e.message }));
  });
}

function resolveWith(server, domain, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const resolver = new dns.Resolver({ timeout: timeoutMs, tries: 1 });
    resolver.setServers([server]);
    resolver.resolve4(domain, (err, addresses) => {
      resolve({ ok: !err && Array.isArray(addresses) && addresses.length > 0, addresses: addresses || [], error: err ? err.code : null });
    });
  });
}

async function getDefaultGateway() {
  return P.getDefaultGateway();
}

/**
 * ARP 表查询：判断网关是否在二层可解析
 * 很多企业网关与路由器默认屏蔽 ICMP，仅靠 ping 会误判为「内网故障」，
 * 因此 ICMP 失败时必须用 ARP 做二次确认，避免误报（PRD 风险 R3/R6）。
 */
async function checkArp(gateway) {
  return P.checkArp(gateway);
}

/**
 * 网关 TCP 探测：部分网关屏蔽 ICMP 但开放管理端口
 * 作为 ARP 之外的第三条确认路径
 */
async function probeGatewayTcp(gateway) {
  const ports = [80, 443, 53];
  for (const p of ports) {
    const r = await tcpConnect(gateway, p, 1200);
    if (r.ok) return { ok: true, port: p, ms: r.ms };
  }
  return { ok: false };
}

/** 读取系统当前配置的 DNS 服务器，用于与公共 DNS 做一致性比对 */
async function getSystemDns() {
  return P.getSystemDns();
}

/**
 * 出口探测：以 TCP 握手为主判据，ICMP 仅作辅助
 * 大量企业网络与云环境封锁 ICMP，若只测 ping 会把「网络通畅」误判为「出口中断」。
 */
async function probeEgress(nodes) {
  const results = await Promise.all(nodes.map(async (n) => {
    const port = n.port || 443;
    const tcp = await tcpConnect(n.host, port, 3500);
    const p = await ping(n.host, 2, 2200);
    return {
      host: n.host,
      name: n.name,
      isp: n.isp,
      ok: tcp.ok || p.ok,
      tcpOk: tcp.ok,
      tcpMs: tcp.ok ? tcp.ms : null,
      avg: tcp.ok ? tcp.ms : p.avg,
      loss: p.loss,
      icmpBlocked: !p.ok && tcp.ok
    };
  }));
  return results;
}
async function traceroute(host, maxHops = 12) {
  return P.traceroute(host, maxHops);
}

/**
 * 主动延迟采样：连续多次 TCP 握手，测抖动与丢包
 * 不依赖管理员权限，且比 ICMP 更贴近真实业务体验
 */
/**
 * macOS 无线信号强度
 * 通过 system_profiler 读取信号强度（dBm）并映射为 0-100 百分比。
 * -50 dBm 及以上视为满格，-100 dBm 视为无信号。
 */
async function macWifiSignal() {
  if (!P.isMac) return null;
  try {
    const { text } = await P.execText('system_profiler', ['SPAirPortDataType'], { timeout: 8000 });
    const m = text.match(/(-\d{2,3})\s*dBm/);
    if (!m) return null;
    const dbm = Number(m[1]);
    return Math.round(Math.max(0, Math.min(100, (dbm + 100) * 2)));
  } catch (e) {
    return null;
  }
}

async function qualitySample(host, port = 443, rounds = 6) {
  const raw = await Promise.all(
    Array.from({ length: rounds }, () => tcpConnect(host, port, 2200))
  );
  const samples = raw.map((r) => (r.ok ? r.ms : null));
  const okSamples = samples.filter((s) => s !== null);
  const lossRate = ((samples.length - okSamples.length) / samples.length) * 100;
  if (okSamples.length === 0) {
    return { ok: false, loss: 100, avg: null, jitter: null, samples };
  }
  const avg = okSamples.reduce((a, b) => a + b, 0) / okSamples.length;
  let jitter = 0;
  for (let i = 1; i < okSamples.length; i += 1) {
    jitter += Math.abs(okSamples[i] - okSamples[i - 1]);
  }
  jitter = okSamples.length > 1 ? jitter / (okSamples.length - 1) : 0;
  return {
    ok: true,
    loss: Number(lossRate.toFixed(1)),
    avg: Math.round(avg),
    jitter: Math.round(jitter),
    min: Math.min(...okSamples),
    max: Math.max(...okSamples),
    samples
  };
}

function judgeLayer(layerId, data, baseline) {
  const s = STATUS;
  switch (layerId) {
    case 'L1': {
      if (!data.connected) return { status: s.FAIL, reason: '未检测到可用的网络适配器连接' };
      if (data.signal !== null && data.signal < 40) {
        return { status: s.SUSPECT, reason: `无线信号强度 ${data.signal}%，偏弱，可能影响稳定性` };
      }
      if (data.linkSpeed && data.linkSpeed < 100 && !data.wifi) {
        return { status: s.SUSPECT, reason: `协商速率仅 ${data.linkSpeed} Mbps，低于常规水平` };
      }
      return { status: s.OK, reason: `适配器正常，速率 ${data.linkSpeed || '未知'} Mbps` };
    }
    case 'L2': {
      if (!data.gateway) {
        return { status: s.FAIL, reason: '未获取到默认网关，可能是 DHCP 未分配地址' };
      }
      // ICMP 通：直接判定正常
      if (data.ping && data.ping.ok) {
        if (data.ping.avg > 50) {
          return { status: s.SUSPECT, reason: `网关时延 ${data.ping.avg}ms，高于内网常规值` };
        }
        return { status: s.OK, reason: `网关 ${data.gateway} 可达，时延 ${data.ping.avg}ms` };
      }
      // ICMP 不通：用 ARP 与 TCP 二次确认，避免网关屏蔽 ICMP 造成误报
      if (data.arp && data.arp.ok) {
        return {
          status: s.OK,
          reason: `网关 ${data.gateway} 已通过 ARP 确认在线（${data.arp.mac}），该网关不响应 ICMP，属正常配置`
        };
      }
      if (data.tcpProbe && data.tcpProbe.ok) {
        return {
          status: s.OK,
          reason: `网关 ${data.gateway} 的 ${data.tcpProbe.port} 端口可达，内网链路正常（该网关不响应 ICMP）`
        };
      }
      // 三重确认均失败，才判定为内网异常
      if (data.ping && data.ping.loss !== null && data.ping.loss < 100 && data.ping.loss > 0) {
        return { status: s.SUSPECT, reason: `网关丢包 ${data.ping.loss.toFixed(0)}%，内网链路不稳` };
      }
      return {
        status: s.FAIL,
        reason: `默认网关 ${data.gateway} 不可达，且 ARP 无法解析，内网接入异常`
      };
    }
    case 'L3': {
      if (!data.results || data.results.length === 0) {
        return { status: s.FAIL, reason: '域名解析无响应，DNS 服务器可能不可用' };
      }
      const failed = data.results.filter((r) => !r.ok);
      if (failed.length === data.results.length) {
        return { status: s.FAIL, reason: '全部测试域名解析失败，DNS 服务异常' };
      }
      if (failed.length > 0) {
        return { status: s.SUSPECT, reason: `${failed.length} 个域名解析失败，DNS 服务不稳定` };
      }
      if (data.inconsistent && data.inconsistent.length > 0) {
        return {
          status: s.SUSPECT,
          reason: `系统 DNS 与公共 DNS 解析结果不一致，疑似 DNS 劫持或本地污染`
        };
      }
      const avgMs = data.avgMs;
      const base = baseline && baseline.dnsMs;
      if (base && avgMs > base * 3 && avgMs > 200) {
        return { status: s.SUSPECT, reason: `解析时延 ${avgMs}ms，超过自身基线 ${base}ms 的 3 倍` };
      }
      return { status: s.OK, reason: `解析正常，平均 ${avgMs}ms` };
    }
    case 'L4': {
      const all = data.nodes || [];
      const reachable = all.filter((n) => n.ok);
      if (reachable.length === 0) {
        return { status: s.FAIL, reason: '所有公共探测节点均不可达（TCP 与 ICMP 均失败），出口链路中断' };
      }
      if (reachable.length < all.length) {
        const failedNames = all.filter((n) => !n.ok).map((n) => n.name).join('、');
        return {
          status: s.SUSPECT,
          reason: `${failedNames} 不可达，其余线路正常，可能为单线路故障`
        };
      }
      // 全部可达时检查是否存在异常高的跳点
      const slowHop = (data.trace && data.trace.hops || []).find(
        (h) => h.avg !== null && h.avg > 150
      );
      if (slowHop) {
        return {
          status: s.SUSPECT,
          reason: `第 ${slowHop.hop} 跳时延突增至 ${slowHop.avg}ms，异常位于${slowHop.owner || '运营商侧'}`
        };
      }
      const best = reachable.reduce((a, b) => ((a.avg || 9999) < (b.avg || 9999) ? a : b));
      const icmpBlocked = reachable.some((n) => n.icmpBlocked);
      const note = icmpBlocked ? '（部分节点屏蔽 ICMP，已用 TCP 握手确认）' : '';
      return {
        status: s.OK,
        reason: `${reachable.length} 个线路节点可达，最优时延 ${best.avg}ms（${best.name}）${note}`
      };
    }
    case 'L5': {
      const results = data.results || [];
      if (results.length === 0) return { status: s.UNKNOWN, reason: '未配置目标服务' };
      const failed = results.filter((r) => !r.tcp || !r.tcp.ok);
      if (failed.length === 0) {
        const worst = results.reduce((a, b) => ((a.ttfb && b.ttfb && a.ttfb.ms > b.ttfb.ms) ? a : b));
        return {
          status: s.OK,
          reason: `${results.length} 项业务端口全部可达，首字节 ${worst.ttfb ? worst.ttfb.ms : '—'}ms`
        };
      }
      return {
        status: s.SUSPECT,
        reason: `${failed.map((f) => f.name).join('、')} 连接失败，其余服务正常，判断为目标服务侧问题`
      };
    }
    case 'L6': {
      const q = data.quality;
      if (!q || !q.ok) return { status: s.FAIL, reason: '链路质量采样全部失败' };
      const issues = [];
      if (q.loss > 1) issues.push(`丢包 ${q.loss}%`);
      if (q.jitter > 30) issues.push(`抖动 ${q.jitter}ms`);
      const base = baseline && baseline.latencyMs;
      if (base && q.avg > base * 2) issues.push(`时延 ${q.avg}ms（基线 ${base}ms）`);
      if (issues.length > 0) {
        return { status: s.SUSPECT, reason: `链路质量劣化：${issues.join('，')}` };
      }
      return {
        status: s.OK,
        reason: `时延 ${q.avg}ms，抖动 ${q.jitter}ms，丢包 ${q.loss}%`
      };
    }
    default:
      return { status: s.UNKNOWN, reason: '' };
  }
}

/** 把可疑跳的 IP 归属映射成人类可读的责任方 */
function annotateHopOwner(hops) {
  const priv = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/;
  return hops.map((h) => {
    let owner = '运营商侧';
    if (!h.ip) owner = '无响应节点';
    else if (priv.test(h.ip)) owner = '内网';
    else if (h.hop <= 2) owner = '接入网';
    else if (h.hop <= 5) owner = '运营商城域网';
    else if (h.hop <= 9) owner = '骨干网';
    else owner = '目标侧';
    return Object.assign({}, h, { owner });
  });
}

class NetworkProbe {
  constructor() {
    this.baseline = null;
    this.lastResult = null;
  }

  setBaseline(b) {
    this.baseline = b;
  }

  /**
   * 执行全量六层探测
   * @param {(payload:object)=>void} onProgress 每层完成后回调，用于界面即时刷新
   */
  async run(onProgress) {
    const result = {
      startedAt: Date.now(),
      layers: [],
      conclusion: null,
      firstFailLayer: null,
      durationMs: 0
    };
    const emit = (layer) => {
      result.layers.push(layer);
      if (typeof onProgress === 'function') onProgress({ layer, layers: result.layers.slice() });
    };

    const baseline = this.baseline;
    let shortCircuited = false;

    /* ---------- L1 网卡与链路 ---------- */
    let l1Data;
    try {
      const ifaces = await si.networkInterfaces();
      const active = (Array.isArray(ifaces) ? ifaces : [ifaces]).filter(
        (i) => i && !i.internal && i.operstate === 'up' && i.ip4
      );
      const primary = active[0] || null;

      // 无线信息：优先用 systeminformation；
      // macOS 上 si.wifiConnections 依赖已移除的 airport 命令，取不到时改用系统原生命令补齐
      let wifiConn = null;
      try {
        const wifi = await si.wifiConnections();
        wifiConn = (Array.isArray(wifi) ? wifi : []).find((w) => w && w.ssid) || null;
      } catch (e) {
        wifiConn = null;
      }

      let ssid = wifiConn ? wifiConn.ssid : null;
      let signal = wifiConn && typeof wifiConn.quality === 'number' ? wifiConn.quality : null;

      if (P.isMac && !ssid) {
        ssid = await P.getWifiSsid();
        if (ssid && signal === null) {
          signal = await macWifiSignal();
        }
      }

      l1Data = {
        connected: !!primary,
        iface: primary ? primary.iface : null,
        ifaceName: primary ? primary.ifaceName : null,
        ip4: primary ? primary.ip4 : null,
        linkSpeed: primary ? primary.speed || null : null,
        wifi: !!ssid,
        ssid,
        signal,
        v4default: primary ? primary.default : false
      };
    } catch (e) {
      l1Data = { connected: false, error: e.message };
    }
    const l1Judge = judgeLayer('L1', l1Data, baseline);
    const l1 = Object.assign(
      { id: 'L1', name: '网卡链路', hint: '本机适配器与信号', data: l1Data },
      l1Judge
    );
    emit(l1);
    if (l1Judge.status === STATUS.FAIL) shortCircuited = true;

    /* ---------- L2 网关与内网 ---------- */
    if (!shortCircuited) {
      const gw = await getDefaultGateway();
      const gwPing = gw.gateway ? await ping(gw.gateway, 4) : null;
      let arp = null;
      let tcpProbe = null;
      // 仅在 ICMP 失败时启用二次确认，避免无谓开销
      if (gw.gateway && (!gwPing || !gwPing.ok)) {
        arp = await checkArp(gw.gateway);
        if (!arp.ok) {
          tcpProbe = await probeGatewayTcp(gw.gateway);
        }
      }
      const l2Data = { gateway: gw.gateway, ifaceIp: gw.ifaceIp, ping: gwPing, arp, tcpProbe };
      const l2Judge = judgeLayer('L2', l2Data, baseline);
      const l2 = Object.assign(
        { id: 'L2', name: '网关内网', hint: '默认网关可达性', data: l2Data },
        l2Judge
      );
      emit(l2);
      if (l2Judge.status === STATUS.FAIL) shortCircuited = true;
    }

    /* ---------- L3 域名解析 ---------- */
    if (!shortCircuited) {
      const systemDns = await getSystemDns();
      const dnsServer = systemDns[0] || PROBE_TARGETS.publicDns[0];
      const results = await Promise.all(
        PROBE_TARGETS.dnsTestDomains.map(async (domain) => {
          const t0 = Date.now();
          const r = await withTimeout(resolveWith(dnsServer, domain), 3000, domain);
          const ms = Date.now() - t0;
          return {
            domain,
            ok: !r.timeout && !r.error && r.ok,
            ms,
            addresses: r.addresses || [],
            error: r.error || (r.timeout ? '超时' : null)
          };
        })
      );
      let totalMs = 0;
      let count = 0;
      for (const item of results) {
        if (item.ok) {
          totalMs += item.ms;
          count += 1;
        }
      }
      // 一致性校验：系统 DNS 与公共 DNS 结果比对，用于识别劫持或本地污染
      let inconsistent = [];
      if (dnsServer !== PROBE_TARGETS.publicDns[0]) {
        const pairs = await Promise.all(
          PROBE_TARGETS.dnsTestDomains.map(async (domain) => {
            const [sysR, pubR] = await Promise.all([
              withTimeout(resolveWith(dnsServer, domain), 3000, domain),
              withTimeout(resolveWith(PROBE_TARGETS.publicDns[0], domain), 3000, domain)
            ]);
            if (sysR.ok && pubR.ok) {
              const overlap = sysR.addresses.some((a) => pubR.addresses.includes(a));
              return overlap ? null : domain;
            }
            return null;
          })
        );
        inconsistent = pairs.filter(Boolean);
      }
      const l3Data = {
        results,
        avgMs: count > 0 ? Math.round(totalMs / count) : 0,
        inconsistent,
        dnsServer,
        systemDns
      };
      const l3Judge = judgeLayer('L3', l3Data, baseline);
      const l3 = Object.assign(
        { id: 'L3', name: '域名解析', hint: 'DNS 解析', data: l3Data },
        l3Judge
      );
      emit(l3);
      if (l3Judge.status === STATUS.FAIL) shortCircuited = true;
    }

    /* ---------- L4 出口与公网 ---------- */
    if (!shortCircuited) {
      const nodes = await probeEgress(PROBE_TARGETS.primary.concat(PROBE_TARGETS.secondary));
      let trace = null;
      const anyFail = nodes.some((n) => !n.ok);
      if (anyFail) {
        trace = await traceroute('www.baidu.com');
        if (trace && trace.hops) trace.hops = annotateHopOwner(trace.hops);
      }
      const l4Data = { nodes, trace };
      const l4Judge = judgeLayer('L4', l4Data, baseline);
      const l4 = Object.assign(
        { id: 'L4', name: '出口公网', hint: '公网连通性', data: l4Data },
        l4Judge
      );
      emit(l4);
      if (l4Judge.status === STATUS.FAIL) shortCircuited = true;
    }

    /* ---------- L5 目标服务 ---------- */
    if (!shortCircuited) {
      const results = await Promise.all(
        PROBE_TARGETS.servicePresets.map(async (preset) => {
          const tcp = await tcpConnect(preset.host, preset.port, 4000);
          let ttfb = null;
          if (tcp.ok) {
            ttfb = await httpTtfb(`https://${preset.host}/`, 7000);
          }
          return { name: preset.name, host: preset.host, port: preset.port, tcp, ttfb };
        })
      );
      const l5Data = { results };
      const l5Judge = judgeLayer('L5', l5Data, baseline);
      const l5 = Object.assign(
        { id: 'L5', name: '目标服务', hint: '业务端口', data: l5Data },
        l5Judge
      );
      emit(l5);
    }

    /* ---------- L6 链路质量 ---------- */
    if (!shortCircuited) {
      const quality = await qualitySample(PROBE_TARGETS.primary[0].host, 443, 8);
      const l6Data = { quality };
      const l6Judge = judgeLayer('L6', l6Data, baseline);
      const l6 = Object.assign(
        { id: 'L6', name: '链路质量', hint: '延迟与丢包', data: l6Data },
        l6Judge
      );
      emit(l6);
    }

    /* ---------- 补齐未检测层 ---------- */
    for (const meta of LAYER_META) {
      if (!result.layers.find((l) => l.id === meta.id)) {
        result.layers.push({
          id: meta.id,
          name: meta.name,
          hint: meta.hint,
          status: STATUS.SKIPPED,
          reason: '前序环节失败，未执行本层探测',
          data: null
        });
      }
    }

    const failLayer = result.layers.find((l) => l.status === STATUS.FAIL);
    const suspectLayer = result.layers.find((l) => l.status === STATUS.SUSPECT);
    result.firstFailLayer = failLayer ? failLayer.id : null;
    result.conclusion = buildConclusion(result.layers, failLayer, suspectLayer);
    result.durationMs = Date.now() - result.startedAt;
    this.lastResult = result;
    return result;
  }
}

/**
 * 结论生成：严格三段式「现象 + 归因 + 建议」
 * 对应 FR-ENG-03
 */
function buildConclusion(layers, failLayer, suspectLayer) {
  const target = failLayer || suspectLayer;
  if (!target) {
    return {
      level: 'ok',
      phenomenon: '六层探测全部通过，未发现网络异常',
      attribution: '本机、内网、出口与目标服务均正常',
      advice: '无需处理。可定期自检以及早发现劣化趋势',
      owner: null
    };
  }

  const map = {
    L1: {
      phenomenon: () => target.reason,
      attribution: '问题位于本机网络适配器或无线连接，与内网及运营商无关',
      advice: '尝试重新连接无线网络或重启网卡；若为有线连接请检查网线与接口',
      owner: '本机'
    },
    L2: {
      phenomenon: () => target.reason,
      attribution: '问题位于本机到网关的内网接入段，尚未到达运营商网络',
      advice: '尝试释放并续租 IP 地址，或重启网络适配器；若仍失败请联系企业网络管理员',
      owner: '企业内网'
    },
    L3: {
      phenomenon: () => target.reason,
      attribution: '网络链路本身可达，问题集中在域名解析环节',
      advice: '先刷新 DNS 缓存；若无效可临时切换至公共 DNS（223.5.5.5）',
      owner: '本机 DNS 配置'
    },
    L4: {
      phenomenon: () => target.reason,
      attribution: '本机与内网均正常，异常出现在出口之后的运营商链路上',
      advice: '可切换至备用线路或手机热点应急，并将诊断包反馈至运营商报障',
      owner: '运营商'
    },
    L5: {
      phenomenon: () => target.reason,
      attribution: '本机网络正常，仅特定服务不可达，判断为服务端问题',
      advice: '无需调整本机网络，建议稍后重试或联系该服务的提供方',
      owner: '服务提供方'
    },
    L6: {
      phenomenon: () => target.reason,
      attribution: '连通性正常，但链路质量已劣化，影响实时性要求高的业务',
      advice: '视频会议等实时业务建议改用有线连接或避开当前时段',
      owner: '链路质量'
    }
  };

  const conf = map[target.id] || map.L4;
  return {
    level: failLayer ? 'fail' : 'suspect',
    phenomenon: conf.phenomenon(),
    attribution: conf.attribution,
    advice: conf.advice,
    owner: conf.owner,
    layerId: target.id,
    layerName: target.name
  };
}

module.exports = {
  NetworkProbe,
  LAYER_META,
  STATUS,
  PROBE_TARGETS,
  ping,
  tcpConnect,
  tlsHandshake,
  httpTtfb,
  traceroute,
  qualitySample,
  checkArp,
  probeGatewayTcp,
  getDefaultGateway,
  getSystemDns,
  execGBK,
  buildConclusion
};
