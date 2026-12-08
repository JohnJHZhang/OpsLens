'use strict';
/**
 * OpsLens 出口 IP 信息采集
 *
 * 参考 ip.skk.moe 的做法：不只查一个源，而是用多个源交叉校验。
 * 这对诊断很有价值 —— 当不同源返回不同 IP 时，说明链路存在分流
 * （常见于「国内直连 + 国际走代理」的办公网络，或运营商 NAT 池轮换）。
 * 只看单一源会把这种分流彻底掩盖掉。
 *
 * 设计要点：
 *   - 纯 HTTPS 请求，不依赖系统命令，跨平台一致
 *   - 每个源独立超时，任一失败不影响其余
 *   - IPv6 探测走「仅 IPv6 记录」的域名；本机无 IPv6 时返回 unsupported 而非 error
 *   - 归属地/ASN 只取一个主源做展示，避免多家字段不一致造成困惑
 */

const https = require('https');
const http = require('http');

const UA = 'OpsLens/1.2 (network diagnostics)';
const DEFAULT_TIMEOUT = 7000;

/**
 * IPv4 出口源
 * 国内源与国际源各取一个：两者不一致即说明存在分流
 */
const V4_SOURCES = [
  {
    id: 'ipip',
    name: 'IPIP（国内）',
    url: 'https://myip.ipip.net/json',
    parse: (raw) => {
      const j = JSON.parse(raw);
      const ip = (j.data && j.data.ip) || null;
      const loc = (j.data && j.data.location) || [];
      return {
        ip,
        country: loc[0] || null,
        region: loc[1] || null,
        city: loc[2] || null,
        isp: loc[4] || null,
        asn: null
      };
    }
  },
  {
    id: 'ipinfo',
    name: 'IPinfo（国际）',
    url: 'https://ipinfo.io/json',
    parse: (raw) => {
      const j = JSON.parse(raw);
      const org = j.org || '';
      const asnMatch = org.match(/^(AS\d+)\s*(.*)$/);
      return {
        ip: j.ip || null,
        country: j.country || null,
        region: j.region || null,
        city: j.city || null,
        isp: asnMatch ? asnMatch[2] : org || null,
        asn: asnMatch ? asnMatch[1] : null
      };
    }
  },
  {
    id: 'ipapi',
    name: 'ipapi.co（国际）',
    url: 'https://ipapi.co/json/',
    parse: (raw) => {
      const j = JSON.parse(raw);
      return {
        ip: j.ip || null,
        country: j.country_name || j.country || null,
        region: j.region || null,
        city: j.city || null,
        isp: j.org || null,
        asn: j.asn || null
      };
    }
  }
];

/**
 * IPv6 出口源
 * 使用仅解析 AAAA 记录的专用域名，确保请求真的走 IPv6
 */
const V6_SOURCES = [
  { id: 'v6ident', name: 'ident.me', url: 'https://v6.ident.me/' },
  { id: 'icanhazip', name: 'icanhazip', url: 'https://ipv6.icanhazip.com/' }
];

/** 发起 HTTPS 请求并返回文本 */
function fetchText(url, timeoutMs = DEFAULT_TIMEOUT) {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const finish = (ok, text, err) => {
      if (settled) return;
      settled = true;
      resolve({ ok, text, ms: Date.now() - start, error: err || null });
    };

    let req;
    try {
      const mod = url.startsWith('https:') ? https : http;
      req = mod.get(url, { timeout: timeoutMs, headers: { 'User-Agent': UA, Accept: 'application/json, text/plain' } }, (res) => {
        // 跟随一次重定向，避免部分源强制跳转导致失败
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          settled = true;
          return fetchText(res.headers.location, timeoutMs).then(resolve);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return finish(false, null, 'HTTP ' + res.statusCode);
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { body += c; });
        res.on('end', () => finish(true, body.trim(), null));
      });
      req.on('error', (e) => finish(false, null, e.code || e.message));
      req.on('timeout', () => {
        req.destroy();
        finish(false, null, '超时');
      });
    } catch (e) {
      finish(false, null, e.message);
    }
  });
}

/** 校验 IPv4 格式 */
function isIPv4(s) {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(String(s || '')) &&
    String(s).split('.').every((n) => Number(n) >= 0 && Number(n) <= 255);
}

/** 校验 IPv6 格式（宽松：含冒号且能被 node 解析） */
function isIPv6(s) {
  const v = String(s || '');
  if (!v.includes(':')) return false;
  return /^[0-9a-f:]+$/i.test(v);
}

/**
 * 并发查询全部 IPv4 源
 * @returns {{results:Array, primary:Object|null, split:boolean, splitDetail:Object|null}}
 */
async function queryIPv4() {
  const results = await Promise.all(
    V4_SOURCES.map(async (src) => {
      const r = await fetchText(src.url);
      if (!r.ok) {
        return { id: src.id, name: src.name, ok: false, ms: r.ms, error: r.error, ip: null };
      }
      try {
        const parsed = src.parse(r.text);
        // 源可能返回 HTML 错误页，需校验 IP 格式
        if (!parsed.ip || !isIPv4(parsed.ip)) {
          return { id: src.id, name: src.name, ok: false, ms: r.ms, error: '返回内容非有效 IP', ip: null };
        }
        return Object.assign({ id: src.id, name: src.name, ok: true, ms: r.ms }, parsed);
      } catch (e) {
        return { id: src.id, name: src.name, ok: false, ms: r.ms, error: '解析失败', ip: null };
      }
    })
  );

  const okList = results.filter((r) => r.ok);
  const uniqueIps = [...new Set(okList.map((r) => r.ip))];

  // 主源优先取国内源（对国内用户地理信息更准），其次任一成功源
  const primary = okList.find((r) => r.id === 'ipip') || okList[0] || null;

  return {
    results,
    primary,
    // 多源返回不同 IP = 存在分流或 NAT 池
    split: uniqueIps.length > 1,
    splitIps: uniqueIps
  };
}

/** 查询 IPv6 出口 */
async function queryIPv6() {
  const results = await Promise.all(
    V6_SOURCES.map(async (src) => {
      const r = await fetchText(src.url, 6000);
      if (!r.ok) return { id: src.id, name: src.name, ok: false, ms: r.ms, error: r.error, ip: null };
      const ip = r.text.trim();
      if (!isIPv6(ip)) {
        return { id: src.id, name: src.name, ok: false, ms: r.ms, error: '返回内容非有效 IPv6', ip: null };
      }
      return { id: src.id, name: src.name, ok: true, ms: r.ms, ip };
    })
  );

  const ok = results.find((r) => r.ok) || null;

  // 全部失败且都是域名解析失败 → 本机无 IPv6，属正常情况
  const allDnsFail = results.every((r) => !r.ok && /ENOTFOUND|EAI_AGAIN|ENETUNREACH/.test(r.error || ''));

  return {
    available: !!ok,
    ip: ok ? ok.ip : null,
    results,
    // 三态：available / unsupported（无 IPv6 网络）/ error
    state: ok ? 'available' : allDnsFail ? 'unsupported' : 'error'
  };
}

/**
 * 采集出口信息总入口
 */
async function getEgressInfo() {
  const [v4, v6] = await Promise.all([queryIPv4(), queryIPv6()]);

  return {
    ok: v4.results.some((r) => r.ok) || v6.available,
    ipv4: {
      ip: v4.primary ? v4.primary.ip : null,
      country: v4.primary ? v4.primary.country : null,
      region: v4.primary ? v4.primary.region : null,
      city: v4.primary ? v4.primary.city : null,
      isp: v4.primary ? v4.primary.isp : null,
      asn: v4.primary ? v4.primary.asn : null,
      sources: v4.results,
      split: v4.split,
      splitIps: v4.splitIps
    },
    ipv6: {
      available: v6.available,
      ip: v6.ip,
      state: v6.state,
      sources: v6.results
    },
    fetchedAt: Date.now()
  };
}

module.exports = { getEgressInfo, isIPv4, isIPv6, V4_SOURCES, V6_SOURCES };
