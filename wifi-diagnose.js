'use strict';
/**
 * OpsLens Wi-Fi 专项诊断
 *
 * 与六层探测的分工：六层回答「断在哪一层」，本模块回答「无线这一段为什么不好」。
 * 输入是射频指标与周边 AP 分布，输出是可解释的结论：
 *   信号弱 / 信噪比低 / 信道拥塞 / 同频干扰 / 频段选择不当 / 协商速率偏低
 *
 * 注意：信道宽度在系统接口中取不到，属于「按协议与速率推断」，输出里必须标明，
 * 不能让它看起来像实测值。
 */

const { NOISE_FLOOR_DBM, bandLabel } = require('./wifi');

/** 各频段推荐使用的非重叠信道 */
const NON_OVERLAP = {
  '2.4': [1, 6, 11],
  '5': [36, 40, 44, 48, 149, 153, 157, 161, 165],
  '6': [5, 21, 37, 53, 69, 85, 101, 117, 133, 149, 165, 181, 197, 213]
};

/**
 * 判断某信道是否与该频段的非重叠信道冲突
 * 2.4G 信道间隔 5MHz、单个信道占 20MHz，因此相邻 4 个信道内互有重叠。
 */
function overlapChannels(channel, band) {
  const ch = Number(channel);
  if (!Number.isFinite(ch)) return [];
  if (band === '2.4') {
    return [ch - 4, ch - 3, ch - 2, ch - 1, ch, ch + 1, ch + 2, ch + 3, ch + 4]
      .filter((x) => x >= 1 && x <= 14);
  }
  if (band === '5') {
    // 5GHz 的非重叠以 4 个信道为一组（20MHz 一组、80MHz 连用）
    const groupStart = Math.floor((ch - 36) / 4) * 4 + 36;
    return [0, 1, 2, 3].map((i) => groupStart + i).filter((x) => x > 0);
  }
  return [ch];
}

/**
 * 估算同频 / 邻频干扰强度
 * 把周边 AP 按信道聚合，算出落在本机信道重叠范围内的 AP 数量与最强干扰电平。
 */
function interferenceOf(info, aps) {
  if (!info || !info.channel) {
    return { sameChannel: 0, overlapping: 0, strongestRival: null, rivals: [] };
  }
  const band = info.band;
  const mine = Number(info.channel);
  const overlapSet = new Set(overlapChannels(mine, band));

  const rivals = (aps || []).filter((ap) => {
    if (ap.band !== band) return false;
    if (ap.channel === mine && ap.bssid && info.bssid && ap.bssid === info.bssid) return false;
    return overlapSet.has(Number(ap.channel));
  });

  const sameChannel = rivals.filter((ap) => Number(ap.channel) === mine).length;
  const strongest = rivals.reduce((acc, ap) => {
    if (ap.signal === null || ap.signal === undefined) return acc;
    if (acc === null || ap.signal > acc) return ap.signal;
    return acc;
  }, null);

  return {
    sameChannel,
    overlapping: rivals.length,
    strongestRival: strongest,
    rivals: rivals
      .slice()
      .sort((a, b) => (b.signal || -999) - (a.signal || -999))
      .slice(0, 8)
  };
}

/** 判断当前信号是否偏弱 */
function signalVerdict(dbm) {
  if (dbm === null || dbm === undefined) return { level: 'unknown', text: '未知' };
  if (dbm >= -50) return { level: 'excellent', text: '很强' };
  if (dbm >= -60) return { level: 'good', text: '良好' };
  if (dbm >= -67) return { level: 'fair', text: '一般' };
  if (dbm >= -75) return { level: 'poor', text: '偏弱' };
  return { level: 'bad', text: '很弱' };
}

/** 判断 SNR 是否健康 */
function snrVerdict(snr) {
  if (snr === null || snr === undefined) return { level: 'unknown', text: '未知' };
  if (snr >= 40) return { level: 'excellent', text: '优秀' };
  if (snr >= 30) return { level: 'good', text: '良好' };
  if (snr >= 25) return { level: 'fair', text: '一般' };
  if (snr >= 15) return { level: 'poor', text: '较差' };
  return { level: 'bad', text: '差' };
}

/** 综合网络质量评分（0-100），由 SNR、信号、干扰、协商速率四因子加权 */
function qualityScore(info, interference, rateOk) {
  const parts = [];

  if (info && info.snr !== null && info.snr !== undefined) {
    // SNR 是权重最高的一项：它同时反映了信号与噪音
    const s = Math.max(0, Math.min(100, (info.snr / 50) * 100));
    parts.push({ key: 'snr', weight: 0.45, value: s, label: '信噪比' });
  }
  if (info && info.signal !== null && info.signal !== undefined) {
    // -90dBm → 0 分，-40dBm → 100 分
    const s = Math.max(0, Math.min(100, ((info.signal + 90) / 50) * 100));
    parts.push({ key: 'signal', weight: 0.25, value: s, label: '信号强度' });
  }
  if (interference) {
    // 重叠 AP 越多、干扰越强，得分越低
    const count = interference.overlapping || 0;
    const s = Math.max(0, 100 - count * 6);
    parts.push({ key: 'interference', weight: 0.18, value: s, label: '信道干扰' });
  }
  if (info && info.txRate) {
    // 速率达标度：≥400Mbps 视为满档（802.11ax 常见档位）
    const s = Math.max(0, Math.min(100, (info.txRate / 400) * 100));
    parts.push({ key: 'rate', weight: 0.12, value: s, label: '协商速率' });
  }

  if (parts.length === 0) return { score: null, parts: [] };

  const totalWeight = parts.reduce((a, p) => a + p.weight, 0);
  const score = Math.round(parts.reduce((a, p) => a + p.value * p.weight, 0) / totalWeight);
  return { score, parts };
}

function gradeOfScore(score) {
  if (score === null) return { grade: '未知', tone: 'warn' };
  if (score >= 85) return { grade: '优秀', tone: 'ok' };
  if (score >= 70) return { grade: '良好', tone: 'ok' };
  if (score >= 55) return { grade: '一般', tone: 'warn' };
  if (score >= 40) return { grade: '较差', tone: 'fail' };
  return { grade: '差', tone: 'fail' };
}

/**
 * 生成 Wi-Fi 诊断结论
 * @param {object} info 来自 wifi.getWifiInfo()
 * @param {object} spectrum 来自 wifi.getNearbyAps() 的结果
 */
function diagnoseWifi(info, spectrum) {
  if (!info || !info.connected) {
    return {
      ok: true,
      connected: false,
      issues: [
        {
          severity: 'info',
          title: '当前未连接无线网络',
          detail: '本机未通过 Wi-Fi 联网，或正在使用有线连接。',
          advice: null
        }
      ],
      score: null,
      grade: '未知',
      tone: 'warn'
    };
  }

  const aps = (spectrum && spectrum.aps) || [];
  const interference = interferenceOf(info, aps);
  const q = qualityScore(info, interference, true);
  const g = gradeOfScore(q.score);

  const issues = [];
  const sig = signalVerdict(info.signal);
  const snr = snrVerdict(info.snr);

  /* ---- 信号弱 ---- */
  if (sig.level === 'poor' || sig.level === 'bad') {
    issues.push({
      severity: sig.level === 'bad' ? 'fail' : 'warn',
      title: `无线信号${sig.text}（${info.signal} dBm）`,
      detail: `信号强度低于 -67 dBm 时，高速调制方式会降级，实际吞吐明显下降。当前为 ${info.signal} dBm。`,
      advice: '靠近 AP 或减少中间遮挡物（墙体、金属柜）；若在多楼层办公，确认是否连到了较远的 AP。'
    });
  }

  /* ---- 信噪比低 ---- */
  if (snr.level === 'poor' || snr.level === 'bad') {
    issues.push({
      severity: snr.level === 'bad' ? 'fail' : 'warn',
      title: `信噪比偏低（${info.snr} dB，${snr.text}）`,
      detail: '信噪比低于 25 dB 时，丢包与重传概率显著上升，视频会议会出现卡顿与马赛克。',
      advice: '优先排查同频干扰（见下条），或在 AP 侧调整发射功率与信道。'
    });
  }

  /* ---- 信道拥塞 ---- */
  if (interference.overlapping >= 8) {
    issues.push({
      severity: interference.overlapping >= 16 ? 'fail' : 'warn',
      title: `信道 ${info.channel} 拥塞（周边 ${interference.overlapping} 个 AP 重叠）`,
      detail: `同信道 ${interference.sameChannel} 个、邻频重叠共 ${interference.overlapping} 个 AP。` +
        (interference.strongestRival !== null
          ? `最强干扰源 ${interference.strongestRival} dBm，与本机信号接近时竞争会非常激烈。`
          : ''),
      advice: '建议将 AP 信道调整到非重叠信道：2.4G 用 1/6/11，5G 用 36-48 或 149-165。'
    });
  } else if (interference.overlapping >= 4) {
    issues.push({
      severity: 'info',
      title: `信道 ${info.channel} 有一定拥挤（${interference.overlapping} 个重叠 AP）`,
      detail: `同信道 ${interference.sameChannel} 个 AP。当前干扰尚可接受。`,
      advice: '在高峰期若感觉变慢，可考虑切换到更空闲的信道。'
    });
  }

  /* ---- 频段选择 ---- */
  if (info.band === '2.4' && info.snr !== null && info.snr >= 25) {
    issues.push({
      severity: 'info',
      title: '当前使用 2.4 GHz 频段',
      detail: '2.4 GHz 穿墙好但信道少、干扰重，通常只能达到 5 GHz 的三到五成速率。',
      advice: '若设备与 AP 距离不远，优先连接 5 GHz SSID 以获得更高吞吐与更低延迟。'
    });
  }

  /* ---- 协商速率偏低 ---- */
  if (info.txRate && info.txRate < 100) {
    issues.push({
      severity: 'warn',
      title: `协商速率偏低（${info.txRate} Mbps）`,
      detail: '协商速率直接决定理论上限。低于 100 Mbps 时大文件传输与视频会议可能受限。',
      advice: '检查是否因信号弱或干扰导致速率降级；确认 AP 与网卡均支持当前协议（如 802.11ax）。'
    });
  }

  /* ---- 信道宽度为推断值 ---- */
  if (info.channelWidthEstimated && info.channelWidth) {
    issues.push({
      severity: 'info',
      title: `信道宽度约 ${info.channelWidth} MHz（推断值）`,
      detail: '系统接口未直接暴露信道宽度，此处根据协议与协商速率推断，仅供参考。',
      advice: null
    });
  }

  return {
    ok: true,
    connected: true,
    score: q.score,
    grade: g.grade,
    tone: g.tone,
    parts: q.parts,
    interference,
    signalVerdict: sig,
    snrVerdict: snr,
    issues,
    summary: buildSummary(info, q, g, issues),
    spectrumLimited: info && info.band && aps.length === 0
  };
}

function buildSummary(info, q, g, issues) {
  if (!info || !info.connected) return '当前未连接无线网络，无法评估无线质量。';
  const band = bandLabel(info.band);
  const head = `连接 ${info.ssid || '未知网络'}（${band}，信道 ${info.channel || '—'}），` +
    `信号 ${info.signal} dBm，信噪比 ${info.snr} dB。`;
  const bad = issues.filter((i) => i.severity === 'fail' || i.severity === 'warn');
  if (bad.length === 0) {
    return head + `无线质量${g.grade}，未发现明显问题。`;
  }
  return head + `无线质量${g.grade}，主要问题：${bad.map((i) => i.title).join('；')}。`;
}

module.exports = {
  diagnoseWifi,
  interferenceOf,
  overlapChannels,
  signalVerdict,
  snrVerdict,
  qualityScore,
  gradeOfScore,
  NON_OVERLAP
};
