'use strict';
/**
 * OpsLens 平台抽象层
 *
 * 把 Windows 与 macOS 在网络探测上的差异收敛到本文件，业务层只调用统一接口。
 * 差异集中在四类：
 *   1) 命令与参数（ping -n/-c、route print/-n get、tracert/traceroute）
 *   2) 输出格式与语言（中文 GBK / 英文 UTF-8）
 *   3) 时间单位（traceroute 在 macOS 的 -w 是「秒」，Windows 的 -w 是「毫秒」）
 *   4) 无线信息获取方式（airport 在 macOS 14.4+ 已移除，需改用 networksetup）
 *
 * 所有解析函数均导出，便于用真实命令输出样本做单元验证。
 */

const os = require('os');
const { execFile } = require('child_process');

const platform = process.platform;
const isMac = platform === 'darwin';
const isWin = platform === 'win32';
const isLinux = platform === 'linux';

/**
 * 解码命令输出
 *
 * Windows 上不同命令的输出编码并不统一：
 *   - ping / arp / tracert / ipconfig 走系统 ANSI 代码页（中文系统为 GBK）
 *   - netsh 走 UTF-8
 * 若一律按 GBK 解码，netsh 的中文会全部变成乱码；
 * 一律按 UTF-8 解码，ping 的时延与丢包又取不到（曾导致「网络正常」被误判为「出口中断」）。
 * 因此先尝试 UTF-8 严格解码，失败再回退 GBK：两个方向都有确定判据，不会两边都错。
 */
function decodeOutput(buf, plat) {
  const buffer = buf || Buffer.alloc(0);
  if (!buffer.length) return '';
  if (plat !== 'win32') {
    try {
      return new TextDecoder('utf-8').decode(buffer);
    } catch (e) {
      return String(buffer);
    }
  }
  try {
    // fatal 模式：字节序列不是合法 UTF-8 时抛错，用作编码判据
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch (e) {
    try {
      return new TextDecoder('gbk').decode(buffer);
    } catch (e2) {
      return String(buffer);
    }
  }
}

/**
 * 执行外部命令并返回文本
 * 编码策略见 decodeOutput：Windows 上按 UTF-8 → GBK 自动识别。
 */
function execText(file, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        encoding: 'buffer',
        timeout: opts.timeout || 8000,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024
      },
      (err, buf) => {
        const text = decodeOutput(buf, platform);
        resolve({ err, text, code: err ? err.code : 0 });
      }
    );
  });
}

/* ------------------------------------------------------------------ */
/* ping                                                                */
/* ------------------------------------------------------------------ */

/**
 * 解析 ping 输出中的平均时延与丢包率
 * 同时兼容：Windows 中文（平均 = 9ms / 丢失 = 0）、Windows 英文（Average = 9ms）、
 *          macOS/Linux（round-trip min/avg/max = 9.1/9.4/9.8 ms 或 rtt min/avg/max）
 * @param {string} text 命令输出
 * @param {number} count 发送包数
 */
function parsePing(text, count) {
  const src = String(text || '');
  let avg = null;
  let loss = null;

  // Windows 中文：平均 = 9ms
  const cnAvg = src.match(/平均\s*=\s*(\d+)\s*ms/i);
  if (cnAvg) avg = Number(cnAvg[1]);

  // macOS / Linux 汇总行：round-trip min/avg/max/stddev = 9.1/9.4/9.8/0.3 ms
  if (avg === null) {
    const unixAvg = src.match(/(?:round-trip|rtt)\s+min\/avg\/max(?:\/[a-z]+)?\s*=\s*[\d.]+\/([\d.]+)\/[\d.]+/i);
    if (unixAvg) avg = Math.round(Number(unixAvg[1]));
  }

  // Windows 英文：Average = 9ms
  if (avg === null) {
    const enAvg = src.match(/Average\s*=\s*(\d+)\s*ms/i);
    if (enAvg) avg = Number(enAvg[1]);
  }

  // 丢包：中文「丢失 = 0」/ 英文「Lost = 0」/ unix「0.0% packet loss」
  const cnLoss = src.match(/丢失\s*=\s*(\d+)/);
  const enLoss = src.match(/Lost\s*=\s*(\d+)/i);
  const pctLoss = src.match(/([\d.]+)%\s*packet\s+loss/i);
  const sumLoss = src.match(/(\d+)\s+packets\s+received/i);
  if (cnLoss) loss = Number(cnLoss[1]);
  else if (enLoss) loss = Number(enLoss[1]);
  else if (pctLoss) loss = Math.round((Number(pctLoss[1]) / 100) * count);

  // 逐行回包兜底：time=9.1 ms / 时间=9ms
  if (avg === null) {
    const times = [...src.matchAll(/(?:time|时间)\s*[=<]\s*([\d.]+)\s*ms/gi)].map((m) => Number(m[1]));
    if (times.length > 0) {
      avg = Math.round(times.reduce((a, b) => a + b, 0) / times.length);
      if (loss === null) loss = count - times.length;
    }
  }

  // 有 received 计数但没拿到百分比时，用收发差推算
  if (loss === null && sumLoss) {
    loss = Math.max(0, count - Number(sumLoss[1]));
  }

  return {
    avg,
    loss: loss !== null ? Math.max(0, (loss / count) * 100) : null,
    // macOS 在目标不可达时以非零码退出但仍会打印统计行，故可用性看 avg 是否取到
    reachable: avg !== null
  };
}

/**
 * ICMP ping
 * @returns {{ok:boolean, avg:number|null, loss:number|null, raw:string}}
 */
async function pingHost(host, count = 4, timeoutMs = 4000) {
  let args;
  if (isMac) {
    // macOS：-c 次数，-W 单包等待毫秒，-n 不做反解加速
    args = ['-c', String(count), '-W', String(Math.max(500, timeoutMs)), '-n', host];
  } else if (isWin) {
    args = ['-n', String(count), '-w', '1200', host];
  } else {
    // Linux：-W 单位为秒
    args = ['-c', String(count), '-W', String(Math.max(1, Math.ceil(timeoutMs / 1000))), host];
  }

  const { err, text } = await execText('ping', args, { timeout: timeoutMs + 2000 });
  const parsed = parsePing(text, count);

  return {
    ok: !err && parsed.reachable,
    avg: parsed.avg,
    loss: parsed.loss,
    raw: text.slice(0, 800)
  };
}

/* ------------------------------------------------------------------ */
/* 默认网关                                                            */
/* ------------------------------------------------------------------ */

/**
 * 解析默认网关
 * macOS: route -n get default → "gateway: 192.168.1.1" / "interface: en0"
 * Windows: route print 0.0.0.0 → "0.0.0.0  0.0.0.0  192.168.1.1  192.168.1.100"
 */
function parseRouteDefault(text, plat) {
  const src = String(text || '');

  if (plat === 'darwin') {
    const gw = src.match(/gateway:\s*(\d{1,3}(?:\.\d{1,3}){3})/i);
    const iface = src.match(/interface:\s*(\S+)/i);
    if (gw) {
      return { ok: true, gateway: gw[1], iface: iface ? iface[1] : null, ifaceIp: null };
    }
    return { ok: false, gateway: null, iface: null, ifaceIp: null };
  }

  if (plat === 'win32') {
    const m = [...src.matchAll(/\s+0\.0\.0\.0\s+0\.0\.0\.0\s+(\d{1,3}(?:\.\d{1,3}){3})\s+(\d{1,3}(?:\.\d{1,3}){3})/g)];
    if (m.length > 0) {
      return { ok: true, gateway: m[0][1], iface: null, ifaceIp: m[0][2] };
    }
    return { ok: false, gateway: null, iface: null, ifaceIp: null };
  }

  // Linux: ip route show default → "default via 192.168.1.1 dev eth0"
  const linux = src.match(/default\s+via\s+(\d{1,3}(?:\.\d{1,3}){3})(?:\s+dev\s+(\S+))?/i);
  if (linux) {
    return { ok: true, gateway: linux[1], iface: linux[2] || null, ifaceIp: null };
  }
  return { ok: false, gateway: null, iface: null, ifaceIp: null };
}

async function getDefaultGateway() {
  let args;
  if (isMac) args = ['-n', 'get', 'default'];
  else if (isWin) args = ['print', '0.0.0.0'];
  else args = ['show', 'default'];

  const file = isLinux && !isMac ? 'ip' : 'route';
  const { text } = await execText(file, args, { timeout: 5000 });
  return parseRouteDefault(text, platform);
}

/* ------------------------------------------------------------------ */
/* ARP                                                                 */
/* ------------------------------------------------------------------ */

/**
 * 解析 ARP 表中的 MAC
 * macOS: ? (192.168.1.1) at 70:0b:4f:f8:60:65 on en0 ifscope [ethernet]
 * Windows: 192.168.1.1  70-0b-4f-f8-60-65  动态
 * 全 0、广播、组播地址视为无效解析。
 */
function parseArp(text) {
  const src = String(text || '');
  const macMatch = src.match(/([0-9a-f]{2}[:-]){5}[0-9a-f]{2}/i);
  const mac = macMatch ? macMatch[0] : null;
  const valid =
    !!mac &&
    !/^(00[:-]){5}00$/i.test(mac) &&
    !/^(ff[:-]){5}ff$/i.test(mac) &&
    !/^(01[:-]){5}00[:-]5e/i.test(mac);
  // macOS 无对应条目时会输出 "incomplete" 或 "(incomplete)"
  const incomplete = /incomplete/i.test(src);
  return { ok: valid && !incomplete, mac: valid ? mac : null, incomplete, raw: src.slice(0, 300) };
}

/**
 * ARP 二次确认：判断网关是否在二层可解析
 * 很多企业网关与路由器默认屏蔽 ICMP，仅靠 ping 会误判为「内网故障」，
 * 因此 ICMP 失败时必须用 ARP 做二次确认，避免误报（PRD 风险 R3/R6）。
 */
async function checkArp(gateway) {
  const args = isWin ? ['-a', gateway] : ['-n', gateway];
  const { text } = await execText('arp', args, { timeout: 4000 });
  return parseArp(text);
}

/* ------------------------------------------------------------------ */
/* 系统 DNS                                                            */
/* ------------------------------------------------------------------ */

/**
 * 解析系统配置的 DNS 服务器
 * macOS: scutil --dns → "nameserver[0] : 192.168.1.1"
 * Windows: PowerShell Get-DnsClientServerAddress → 每行一个 IP
 */
function parseSystemDns(text, plat) {
  const src = String(text || '');
  let ips = [];

  if (plat === 'darwin') {
    ips = [...src.matchAll(/nameserver\[\d+\]\s*:\s*(\d{1,3}(?:\.\d{1,3}){3})/gi)].map((m) => m[1]);
  } else {
    ips = [...src.matchAll(/(\d{1,3}(?:\.\d{1,3}){3})/g)].map((m) => m[1]);
  }

  return [...new Set(ips)].filter((ip) => !/^127\./.test(ip) && !/^0\./.test(ip));
}

async function getSystemDns() {
  if (isMac) {
    const { text } = await execText('scutil', ['--dns'], { timeout: 6000 });
    return parseSystemDns(text, 'darwin');
  }
  if (isWin) {
    const { text } = await execText(
      'powershell',
      ['-NoProfile', '-Command',
        'Get-DnsClientServerAddress -AddressFamily IPv4 | Where-Object {$_.ServerAddresses} | Select-Object -ExpandProperty ServerAddresses'
      ],
      { timeout: 6000 }
    );
    return parseSystemDns(text, 'win32');
  }
  // Linux: resolvectl / resolv.conf
  const { text } = await execText('cat', ['/etc/resolv.conf'], { timeout: 3000 });
  const ips = [...text.matchAll(/nameserver\s+(\d{1,3}(?:\.\d{1,3}){3})/g)].map((m) => m[1]);
  return [...new Set(ips)].filter((ip) => !/^127\./.test(ip));
}

/* ------------------------------------------------------------------ */
/* 路由追踪                                                            */
/* ------------------------------------------------------------------ */

/**
 * 解析路由追踪输出
 * macOS/Linux: " 1  192.168.1.1  1.234 ms  1.456 ms  1.789 ms"
 * Windows:     "  1     1 ms     1 ms     1 ms  192.168.1.1"
 * 超时行（* * *）该跳 avg 记为 null。
 */
function parseTraceroute(text) {
  const src = String(text || '');
  const hops = [];

  for (const line of src.split(/\r?\n/)) {
    // 跳号 + 其余内容；排除表头（如 "traceroute to ..."）
    const m = line.match(/^\s*(\d{1,2})\s+(.*)$/);
    if (!m) continue;
    const idx = Number(m[1]);
    if (!Number.isFinite(idx) || idx <= 0 || idx > 64) continue;
    const rest = m[2];

    const ips = [...rest.matchAll(/(\d{1,3}(?:\.\d{1,3}){3})/g)].map((x) => x[1]);
    // 支持整数与小数时延（macOS 常见 1.234 ms）
    const times = [...rest.matchAll(/([\d.]+)\s*ms/gi)].map((x) => Number(x[1]));
    const starOnly = /^\s*\*/.test(rest) && times.length === 0;

    hops.push({
      hop: idx,
      ip: ips[0] || null,
      times,
      avg: times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null,
      timeout: times.length === 0 && starOnly
    });
  }

  // 去重：同一跳号只保留第一条
  const seen = new Set();
  const unique = [];
  for (const h of hops) {
    if (seen.has(h.hop)) continue;
    seen.add(h.hop);
    unique.push(h);
  }

  return unique.sort((a, b) => a.hop - b.hop);
}

/**
 * 路由追踪
 * ⚠️ 关键差异：-w 在 Windows 是「毫秒」，在 macOS/Linux 是「秒」。
 * 若沿用 Windows 的 900 传给 macOS，会被解释为 900 秒，导致命令挂死。
 */
async function traceroute(host, maxHops = 12, timeoutMs = 30000) {
  let file;
  let args;

  if (isMac) {
    file = 'traceroute';
    // -n 不反解，-m 最大跳数，-w 单跳等待秒数，-q 每跳探测次数
    args = ['-n', '-m', String(maxHops), '-w', '2', '-q', '2', host];
  } else if (isWin) {
    file = 'tracert';
    args = ['-d', '-h', String(maxHops), '-w', '900', host];
  } else {
    file = 'traceroute';
    args = ['-n', '-m', String(maxHops), '-w', '2', '-q', '2', host];
  }

  const { text } = await execText(file, args, { timeout: timeoutMs });
  const hops = parseTraceroute(text);
  return { ok: hops.length > 0, hops, raw: text.slice(0, 3000) };
}

/* ------------------------------------------------------------------ */
/* 无线信息                                                            */
/* ------------------------------------------------------------------ */

/**
 * 获取当前 Wi-Fi 的 SSID
 * macOS 14.4 起 airport 命令已被移除，改用 networksetup（对以太网会返回未关联）。
 * networksetup 输出："Current Wi-Fi Network: Corp-5G" 或 "You are not associated with an AirPort network."
 */
function parseWifiSsid(text) {
  const src = String(text || '');
  const m = src.match(/Current (?:Wi-Fi|AirPort) Network:\s*(.+)/i);
  if (m) {
    const name = m[1].trim();
    // macOS 14.4+ 未授予定位权限时，系统用 <redacted> 占位
    if (name && !/not associated/i.test(name) && !/<redacted>/i.test(name)) return name;
  }
  return null;
}

/**
 * 判断输出是否被 macOS 权限脱敏
 * 未授予「定位服务」时 SSID 显示为 <redacted>、周边网络列表为空。
 * 界面据此给出「去系统设置授权」的明确指引，而不是笼统说"未扫描到"。
 */
function isWifiRedacted(text) {
  return /<redacted>/i.test(String(text || ''));
}

async function getWifiSsid() {
  if (!isMac) return null;
  for (const iface of ['en0', 'en1']) {
    try {
      const { text } = await execText('networksetup', ['-getairportnetwork', iface], { timeout: 3000 });
      const ssid = parseWifiSsid(text);
      if (ssid) return ssid;
    } catch (e) {
      /* 该接口非无线，继续尝试下一个 */
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 系统信息                                                            */
/* ------------------------------------------------------------------ */

/** 人类可读的系统名称（plat 可显式传入，便于跨平台验证） */
function osDisplayName(info, plat) {
  const p = plat || platform;
  if (p === 'darwin') {
    const rel = String((info && info.release) || os.release() || '');
    const major = Number(rel.split('.')[0]);
    const names = {
      15: 'macOS 15 Sequoia',
      14: 'macOS 14 Sonoma',
      13: 'macOS 13 Ventura',
      12: 'macOS 12 Monterey',
      11: 'macOS 11 Big Sur'
    };
    return names[major] || `macOS ${rel}`;
  }
  if (p === 'win32') {
    return info && info.distro ? `${info.distro} ${info.release || ''}`.trim() : `Windows ${os.release()}`;
  }
  return info && info.distro ? `${info.distro} ${info.release || ''}`.trim() : `${os.type()} ${os.release()}`;
}

/* ------------------------------------------------------------------ */
/* 网络流量计数                                                        */
/* ------------------------------------------------------------------ */

/**
 * 解析累计收发字节
 * Windows: netstat -e → "字节  2296301104  933642554"
 * macOS:   netstat -ib → 逐接口多列，需按列名定位
 * 之所以不用 systeminformation 的 networkStats：
 * 在虚拟网卡与部分受限环境下它恒返回 0 / null（实测本机一直为 0），
 * 而 netstat 读的是系统真实计数器，稳定可靠。
 */
function parseNetCounters(text, plat) {
  const src = String(text || '');

  if (plat === 'win32') {
    // 中文：「字节  2296301104  933642554」；英文：「Bytes  2296301104  933642554」
    const m = src.match(/^\s*(?:字节|Bytes)\s+(\d+)\s+(\d+)/m);
    if (m) return { rx: Number(m[1]), tx: Number(m[2]), ok: true };
    return { rx: 0, tx: 0, ok: false };
  }

  if (plat === 'darwin') {
    // netstat -ib 表头含 Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes
    const lines = src.split(/\r?\n/);
    const head = lines.find((l) => /\bIbytes\b/.test(l) && /\bObytes\b/.test(l));
    if (!head) return { rx: 0, tx: 0, ok: false };
    const cols = head.trim().split(/\s+/);
    const ibIdx = cols.indexOf('Ibytes');
    const obIdx = cols.indexOf('Obytes');
    const ifIdx = cols.indexOf('Name');
    if (ibIdx < 0 || obIdx < 0) return { rx: 0, tx: 0, ok: false };

    let rx = 0;
    let tx = 0;
    const seen = new Set();
    for (const line of lines.slice(lines.indexOf(head) + 1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length <= Math.max(ibIdx, obIdx)) continue;
      const name = parts[ifIdx] || '';
      if (!name || name === 'lo0' || seen.has(name)) continue;
      seen.add(name);
      rx += Number(parts[ibIdx]) || 0;
      tx += Number(parts[obIdx]) || 0;
    }
    return { rx, tx, ok: rx > 0 || tx > 0 };
  }

  return { rx: 0, tx: 0, ok: false };
}

/** 读取系统累计收发字节 */
async function getNetCounters() {
  if (isWin) {
    const { text } = await execText('netstat', ['-e'], { timeout: 5000 });
    return parseNetCounters(text, 'win32');
  }
  if (isMac) {
    const { text } = await execText('netstat', ['-ib'], { timeout: 5000 });
    return parseNetCounters(text, 'darwin');
  }
  const { text } = await execText('cat', ['/proc/net/dev'], { timeout: 3000 });
  let rx = 0;
  let tx = 0;
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(\w+):\s*(\d+)(?:\s+\d+){7}\s+(\d+)/);
    if (m && m[1] !== 'lo') {
      rx += Number(m[2]);
      tx += Number(m[3]);
    }
  }
  return { rx, tx, ok: rx > 0 };
}

module.exports = {
  platform,
  isMac,
  isWin,
  isLinux,
  execText,
  decodeOutput,
  pingHost,
  parsePing,
  getDefaultGateway,
  parseRouteDefault,
  checkArp,
  parseArp,
  getSystemDns,
  parseSystemDns,
  traceroute,
  parseTraceroute,
  getWifiSsid,
  parseWifiSsid,
  isWifiRedacted,
  osDisplayName,
  getNetCounters,
  parseNetCounters
};
