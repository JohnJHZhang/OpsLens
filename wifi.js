'use strict';
/**
 * OpsLens Wi-Fi 射频信息采集
 *
 * 采集内容：SSID / BSSID / 信号(dBm) / 噪音(dBm) / 信噪比(SNR) / 信道 / 信道宽度 / 频段(Band)
 *          / 协议 / 安全 / 协商速率 / 周边 AP（用于频谱图）
 *
 * 平台差异：
 *   - Windows: netsh wlan show interfaces / show networks mode=bssid（UTF-8 输出）
 *   - macOS:   system_profiler SPAirPortDataType（解析较深）、networksetup 取 SSID
 * 两个平台的 netsh / system_profiler 都不直接给「噪音」，需按信号强度推算：
 *   无线底噪通常落在 -90 ~ -95 dBm，取 -92 dBm 作基准，
 *   SNR = 信号 - 噪音。该估算与 Windows 自身「信号质量百分比」口径基本一致。
 */

const P = require('./platform');
const si = require('systeminformation');

/** 无线底噪基准（dBm）。数值越小噪音越大，-92 是办公环境的常见经验值。 */
const NOISE_FLOOR_DBM = -92;

/** 5GHz 与 6GHz 的信道频率换算 */
function channelToFreq(channel, band) {
  const ch = Number(channel);
  if (!Number.isFinite(ch)) return null;
  if (band === '2.4') return ch === 14 ? 2484 : 2407 + ch * 5;
  if (band === '5') return 5000 + ch * 5;
  if (band === '6') return 5950 + ch * 5;
  return null;
}

/** 由频率反推频段 */
function freqToBand(freq) {
  const f = Number(freq);
  if (!Number.isFinite(f) || f <= 0) return null;
  if (f < 2500) return '2.4';
  if (f < 5925) return '5';
  return '6';
}

/** 频段展示名 */
function bandLabel(band) {
  if (band === '2.4') return '2.4 GHz';
  if (band === '5') return '5 GHz';
  if (band === '6') return '6 GHz';
  return '未知';
}

/**
 * 由信号强度估算信道宽度
 * 信道宽度无法从 netsh 直接读到，这里用「协议 + 频段 + 协商速率」做保守推断：
 * 802.11ax 在 5GHz 上常见的 160MHz 需要速率 > 1000Mbps 才可能达到，否则按 80MHz 计。
 * 该值标注为「推断」，界面需明示，避免被当作实测数据。
 */
function estimateChannelWidth(info) {
  const band = info.band;
  const rate = Number(info.txRate) || 0;
  const proto = String(info.protocol || '').toLowerCase();

  if (!band) return { width: null, estimated: true };
  if (band === '2.4') return { width: 20, estimated: true };

  if (proto.includes('ax') || proto.includes('be')) {
    if (rate >= 1000) return { width: 160, estimated: true };
    if (rate >= 400) return { width: 80, estimated: true };
    return { width: 40, estimated: true };
  }
  if (proto.includes('ac')) {
    if (rate >= 800) return { width: 80, estimated: true };
    if (rate >= 300) return { width: 40, estimated: true };
    return { width: 20, estimated: true };
  }
  return { width: 20, estimated: true };
}

/**
 * 网络质量分级：由 SNR 与协商速率综合判断
 * SNR 是无线质量的硬指标：
 *   ≥ 40 dB 优秀，25-40 良好，15-25 一般（视频会议开始不稳），< 15 差
 */
function qualityFromSnr(snr) {
  if (snr === null || snr === undefined) return { level: 'unknown', label: '未知', score: null };
  if (snr >= 40) return { level: 'excellent', label: '优秀', score: 100 };
  if (snr >= 30) return { level: 'good', label: '良好', score: 85 };
  if (snr >= 25) return { level: 'fair', label: '一般', score: 70 };
  if (snr >= 15) return { level: 'poor', label: '较差', score: 45 };
  return { level: 'bad', label: '差', score: 20 };
}

/** 解析 netsh wlan show interfaces（中文 / 英文） */
function parseNetshInterfaces(text) {
  const src = String(text || '');
  const pick = (patterns) => {
    for (const re of patterns) {
      const m = src.match(re);
      if (m) return m[1].trim();
    }
    return null;
  };

  const ssid = pick([/^\s*SSID\s*[:：]\s*(.+)$/im]);
  if (!ssid) return null;

  const bssid = pick([/^\s*AP BSSID\s*[:：]\s*(.+)$/im, /^\s*BSSID\s*[:：]\s*(.+)$/im]);
  const rssiRaw = pick([/^\s*Rssi\s*[:：]\s*(-?\d+)/im, /^\s*RSSI\s*[:：]\s*(-?\d+)/im]);
  const signalPct = pick([/^\s*(?:信号|Signal)\s*[:：]\s*(\d+)%/im]);
  const channel = pick([/^\s*(?:通道|频道|Channel)\s*[:：]\s*(\d+)/im]);
  const bandRaw = pick([/^\s*(?:波段|频段|Band)\s*[:：]\s*(.+)$/im]);
  const radioType = pick([/^\s*(?:无线电类型|Radio type)\s*[:：]\s*(.+)$/im]);
  const auth = pick([/^\s*(?:身份验证|Authentication)\s*[:：]\s*(.+)$/im]);
  const cipher = pick([/^\s*(?:密码|加密|Cipher)\s*[:：]\s*(.+)$/im]);
  const rxRate = pick([/^\s*(?:接收速率|Receive rate)\s*\(?Mbps\)?\s*[:：]\s*([\d.]+)/im]);
  const txRate = pick([/^\s*(?:传输速率|Transmit rate)\s*\(?Mbps\)?\s*[:：]\s*([\d.]+)/im]);
  const stateRaw = pick([/^\s*(?:状态|State)\s*[:：]\s*(.+)$/im]);

  // 信号：优先用 RSSI（dBm），缺失时用百分比反推
  let signal = rssiRaw !== null ? Number(rssiRaw) : null;
  if (signal === null && signalPct !== null) {
    // Windows 百分比与 dBm 的经验映射：100% ≈ -50 dBm，0% ≈ -100 dBm
    signal = Math.round(Number(signalPct) / 2 - 100);
  }

  let band = null;
  if (bandRaw) {
    const m = String(bandRaw).match(/(\d(?:\.\d)?)/);
    if (m) band = m[1] === '2.4' ? '2.4' : m[1] === '5' || m[1] === '5.0' ? '5' : '6';
  }
  if (!band && channel) band = freqToBand(channelToFreq(channel, null)) || (Number(channel) <= 14 ? '2.4' : '5');

  const info = {
    connected: /已连接|connected/i.test(stateRaw || '') || !!ssid,
    ssid,
    bssid,
    signal,
    channel: channel ? Number(channel) : null,
    band,
    protocol: radioType,
    security: [auth, cipher].filter(Boolean).join(' / ') || null,
    rxRate: rxRate ? Number(rxRate) : null,
    txRate: txRate ? Number(txRate) : null,
    interface: null
  };

  info.frequency = channelToFreq(info.channel, band);
  info.noise = NOISE_FLOOR_DBM;
  info.snr = signal !== null ? signal - NOISE_FLOOR_DBM : null;
  info.quality = qualityFromSnr(info.snr);
  const cw = estimateChannelWidth(info);
  info.channelWidth = cw.width;
  info.channelWidthEstimated = cw.estimated;

  return info;
}

/** 解析 netsh wlan show networks mode=bssid，取周边 AP 列表（频谱用） */
function parseNetshNetworks(text) {
  const src = String(text || '');
  const aps = [];

  // 按 "SSID N : xxx" 分块
  const blocks = src.split(/^\s*SSID\s+\d+\s*[:：]/im).slice(1);
  for (const block of blocks) {
    const ssidLine = block.split(/\r?\n/)[0].trim();
    const ssid = ssidLine || '(隐藏网络)';

    // 一个 SSID 可能有多个 BSSID，逐个提取
    const bssidBlocks = block.split(/BSSID\s+\d+\s*[:：]/i).slice(1);
    for (const bb of bssidBlocks) {
      const bssid = (bb.match(/^\s*([0-9a-f]{2}(?::[0-9a-f]{2}){5})/i) || [])[1] || null;
      const sig = bb.match(/(?:信号|Signal)\s*[:：]\s*(\d+)%/i);
      const ch = bb.match(/(?:频道|通道|Channel)\s*[:：]\s*(\d+)/i);
      const bandRaw = bb.match(/(?:波段|频段|Band)\s*[:：]\s*(.+)/i);

      let band = null;
      if (bandRaw) {
        const m = String(bandRaw[1]).match(/(\d(?:\.\d)?)/);
        if (m) band = m[1] === '2.4' ? '2.4' : m[1] === '5' || m[1] === '5.0' ? '5' : '6';
      }
      const channel = ch ? Number(ch[1]) : null;
      if (!band && channel) band = channel <= 14 ? '2.4' : '5';

      const pct = sig ? Number(sig[1]) : null;
      const signal = pct !== null ? Math.round(pct / 2 - 100) : null;

      if (channel) {
        aps.push({
          ssid,
          bssid,
          channel,
          band,
          frequency: channelToFreq(channel, band),
          signal,
          signalPercent: pct,
          snr: signal !== null ? signal - NOISE_FLOOR_DBM : null
        });
      }
    }
  }

  return aps;
}

/** 解析 macOS system_profiler SPAirPortDataType 的当前网络段 */
function parseMacAirport(text) {
  const src = String(text || '');
  if (!/AirPort|Wi-Fi/i.test(src)) return null;

  // 当前网络块：Current Network Information:
  const idx = src.search(/Current Network Information:/i);
  if (idx < 0) return null;
  const seg = src.slice(idx, idx + 3000);

  const ssidM = seg.match(/^\s{10,}(\S.*):\s*$/m);
  const channelM = seg.match(/Channel:\s*(\d+)\s*\((\d+)\s*MHz\)/i);
  const rssiM = seg.match(/Signal\s*\/\s*Noise:\s*(-?\d+)\s*dBm\s*\/\s*(-?\d+)\s*dBm/i);
  const rateM = seg.match(/Transmit Rate:\s*(\d+)/i);
  const phyM = seg.match(/PHY Mode:\s*(.+)/i);
  const secM = seg.match(/Security:\s*(.+)/i);
  const bssidM = seg.match(/BSSID:\s*([0-9a-f]{2}(?::[0-9a-f]{2}){5})/i);

  const channel = channelM ? Number(channelM[1]) : null;
  const widthM = channelM ? Number(channelM[2]) : null;
  const signal = rssiM ? Number(rssiM[1]) : null;
  const noise = rssiM ? Number(rssiM[2]) : null;

  // macOS 不给频率，需由信道推算：先按信道号定频段，再算中心频率
  const guessBand = channel === null ? null : (channel <= 14 ? '2.4' : channel >= 200 ? '6' : '5');
  const freq = channelToFreq(channel, guessBand);
  const band = guessBand || freqToBand(freq);

  const info = {
    connected: true,
    ssid: ssidM ? ssidM[1].trim() : null,
    bssid: bssidM ? bssidM[1] : null,
    signal,
    noise,
    snr: signal !== null && noise !== null ? signal - noise : null,
    channel,
    band,
    channelWidth: widthM || null,
    channelWidthEstimated: false,
    frequency: freq,
    protocol: phyM ? phyM[1].trim() : null,
    security: secM ? secM[1].trim() : null,
    rxRate: null,
    txRate: rateM ? Number(rateM[1]) : null,
    interface: null
  };
  info.quality = qualityFromSnr(info.snr);
  return info;
}

/**
 * 估算信道利用率
 * 系统接口不直接提供该值。用「同频 AP 数量 × 平均占空比」做保守估算：
 * 单个 AP 满负荷约占 35% 空口时间，同频 AP 越多争用越重，上限取 95%。
 * 该值标注为推断，界面需与实测值区分。
 */
function estimateChannelUtilization(info, aps) {
  if (!info || !info.channel) return { value: null, estimated: true };
  const band = info.band;
  const mine = Number(info.channel);
  const sameChannel = (aps || []).filter(
    (a) => a.band === band && Number(a.channel) === mine
  ).length;
  // 本机 1 个 + 同频其他 AP
  const contenders = sameChannel + 1;
  const raw = Math.min(95, contenders * 22 + Math.max(0, 40 - (info.snr || 0)) * 0.6);
  return { value: Math.round(raw), estimated: true };
}

/** 采集当前 Wi-Fi 详情 */
async function getWifiInfo() {
  if (P.isWin) {
    const r = await P.execText('netsh', ['wlan', 'show', 'interfaces'], { timeout: 6000 });
    const parsed = parseNetshInterfaces(r.text);
    if (parsed) {
      // 补充接口名与速率（systeminformation 提供更准确的协商速率）
      try {
        const conns = await si.wifiConnections().catch(() => null);
        const c = Array.isArray(conns) ? conns[0] : null;
        if (c) {
          parsed.interface = c.iface || null;
          if (c.signalLevel !== undefined && c.signalLevel !== null) {
            parsed.signal = Math.round(c.signalLevel);
            parsed.snr = parsed.signal - NOISE_FLOOR_DBM;
            parsed.quality = qualityFromSnr(parsed.snr);
          }
          if (c.txRate) parsed.txRate = c.txRate;
          if (c.type) parsed.protocol = c.type;
          if (c.frequency && !parsed.frequency) parsed.frequency = c.frequency;
        }
      } catch (e) {
        /* 补充失败不影响主流程 */
      }
      return parsed;
    }
    return null;
  }

  if (P.isMac) {
    const r = await P.execText('system_profiler', ['SPAirPortDataType'], { timeout: 12000 });
    const parsed = parseMacAirport(r.text);
    const redacted = P.isWifiRedacted(r.text);
    if (parsed) {
      const ssid = await P.getWifiSsid();
      if (ssid) parsed.ssid = ssid;
      // 未授予定位权限时 macOS 会脱敏 SSID，需在结果里标出，界面据此提示
      parsed.redacted = redacted;
      return parsed;
    }
    if (redacted) {
      // 完全取不到任何信息且输出被脱敏，返回一个带标记的空壳供界面展示原因
      return { connected: true, ssid: null, redacted: true, signal: null, noise: null, snr: null,
               channel: null, band: null, channelWidth: null, channelWidthEstimated: false,
               frequency: null, protocol: null, security: null, rxRate: null, txRate: null,
               interface: null, quality: { level: 'unknown', label: '需要授权', score: null } };
    }
    return null;
  }

  return null;
}

/**
 * 采集周边 AP 列表（频谱用）
 * @param {boolean} forceRefresh 是否先触发一次「刷新网络列表」
 *
 * Windows 的 WLAN 扫描结果来自系统后台扫描缓存，netsh 只读缓存不主动扫描。
 * 因此需要时先执行 netsh wlan refresh 触发一次扫描再等待结果落盘。
 * 实测 refresh + 等待 2.5s 可拿到较完整的列表。
 */
async function getNearbyAps(forceRefresh) {
  if (P.isWin) {
    if (forceRefresh) {
      await P.execText('netsh', ['wlan', 'refresh'], { timeout: 6000 }).catch(() => null);
      await new Promise((r) => setTimeout(r, 2500));
    }
    const r = await P.execText('netsh', ['wlan', 'show', 'networks', 'mode=bssid'], { timeout: 15000 });
    return parseNetshNetworks(r.text);
  }
  if (P.isMac) {
    // macOS 14.4+ 需 sudo 才能扫描，普通权限下返回空，界面据此提示
    const r = await P.execText('system_profiler', ['SPAirPortDataType'], { timeout: 12000 });
    const aps = [];
    const re = /Channel:\s*(\d+)\s*\((\d+)\s*MHz\)(?:(?!Channel:)[\s\S])*?Signal\s*\/\s*Noise:\s*(-?\d+)\s*dBm\s*\/\s*(-?\d+)/gi;
    let m;
    while ((m = re.exec(r.text)) !== null) {
      const channel = Number(m[1]);
      const freq = channelToFreq(channel, null);
      const band = freqToBand(freq) || (channel <= 14 ? '2.4' : '5');
      aps.push({
        ssid: '(macOS 需授权扫描)',
        bssid: null,
        channel,
        band,
        frequency: freq,
        signal: Number(m[3]),
        signalPercent: null,
        snr: Number(m[3]) - Number(m[4])
      });
    }
    return aps;
  }
  return [];
}

/**
 * 信道占用分析：把周边 AP 按信道聚合，算出每个信道的拥挤度
 * 供频谱图渲染使用
 */
function analyzeChannels(aps) {
  const buckets = new Map();
  for (const ap of aps || []) {
    if (!ap.channel) continue;
    const key = `${ap.band || '?'}-${ap.channel}`;
    if (!buckets.has(key)) {
      buckets.set(key, {
        channel: ap.channel,
        band: ap.band,
        frequency: ap.frequency,
        count: 0,
        strongest: null,
        apList: []
      });
    }
    const b = buckets.get(key);
    b.count += 1;
    b.apList.push(ap);
    if (ap.signal !== null && (b.strongest === null || ap.signal > b.strongest)) {
      b.strongest = ap.signal;
    }
  }
  return [...buckets.values()].sort((a, b) => {
    if (a.band !== b.band) return String(a.band).localeCompare(String(b.band));
    return a.channel - b.channel;
  });
}

module.exports = {
  getWifiInfo,
  getNearbyAps,
  analyzeChannels,
  parseNetshInterfaces,
  parseNetshNetworks,
  parseMacAirport,
  channelToFreq,
  freqToBand,
  bandLabel,
  estimateChannelWidth,
  estimateChannelUtilization,
  qualityFromSnr,
  NOISE_FLOOR_DBM
};
