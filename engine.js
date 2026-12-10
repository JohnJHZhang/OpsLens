'use strict';
/**
 * OpsLens 评估引擎
 * 对应 PRD 第 8 章 FR-ENG-01 ~ FR-ENG-05
 *
 * 核心：加权扣分制 + 致命项规则。不用各维度平均，避免"断网却 85 分"。
 */

const { STATUS } = require('./probe');

/**
 * 识别系统盘
 * Windows 是 C: 分区；macOS / Linux 是根分区 "/"。
 * 不能硬编码 C:，否则 macOS 上取不到系统盘，磁盘维度会静默失效。
 */
function findSystemDisk(disks) {
  if (!Array.isArray(disks) || disks.length === 0) return null;

  // Windows：优先 C 盘
  const winC = disks.find((d) => /^[A-Za-z]:/.test(d.mount) && d.mount.toUpperCase().startsWith('C'));
  if (winC) return winC;

  // macOS / Linux：根分区
  const root = disks.find((d) => d.mount === '/');
  if (root) return root;

  // macOS 的 APFS 容器有时会额外挂载，退化为取可用空间最小的已挂载卷
  return disks[0];
}

const WEIGHTS = {
  network: 35,
  quality: 25,
  disk: 20,
  memory: 12,
  cpu: 8
};

/** 致命项：直接压到 59 分以下 */
const FATAL = {
  NETWORK_DOWN: 'network-down',
  DISK_CRITICAL: 'disk-critical',
  DISK_SMART_FAIL: 'disk-smart-fail'
};

const GRADES = [
  { min: 90, grade: '优秀', tone: 'ok', text: '各项状态良好，无需处理' },
  { min: 75, grade: '良好', tone: 'ok', text: '整体正常，有少量可优化项' },
  { min: 60, grade: '需关注', tone: 'warn', text: '存在影响使用的问题，建议处理' },
  { min: 40, grade: '异常', tone: 'fail', text: '存在明确故障，需立即处理' },
  { min: 0, grade: '严重', tone: 'fail', text: '多项故障并存，建议逐项排查' }
];

function gradeOf(score) {
  return GRADES.find((g) => score >= g.min) || GRADES[GRADES.length - 1];
}

/**
 * 计算综合健康度
 * @param {object} sys 系统快照
 * @param {object|null} net 网络探测结果（可为 null，表示尚未探测）
 */
function evaluate(sys, net, history) {
  const deductions = [];
  let networkScore = WEIGHTS.network;
  let qualityScore = WEIGHTS.quality;
  let diskScore = WEIGHTS.disk;
  let memScore = WEIGHTS.memory;
  let cpuScore = WEIGHTS.cpu;

  const fatal = [];

  /**
   * 持续时长判定（PRD 第 8.1 节要求「持续」而非瞬时）
   * 取历史采样中连续超阈值的时长，避免瞬时峰值触发告警。
   */
  const sustainedMinutes = (series, threshold) => {
    if (!Array.isArray(series) || series.length < 2) return 0;
    let startIdx = series.length - 1;
    while (startIdx >= 0 && series[startIdx].v >= threshold) startIdx -= 1;
    startIdx += 1;
    if (startIdx >= series.length - 1) return 0;
    const span = series[series.length - 1].t - series[startIdx].t;
    return span / 60000;
  };

  /* ---------- 网络可用性 ---------- */
  if (net && net.layers && net.layers.length > 0) {
    const byId = {};
    for (const l of net.layers) byId[l.id] = l;

    if (byId.L1 && byId.L1.status === STATUS.FAIL) {
      networkScore -= 35;
      fatal.push(FATAL.NETWORK_DOWN);
      deductions.push({ dim: '网络可用性', points: 35, why: '网络适配器不可用，本机无法联网' });
    } else if (byId.L2 && byId.L2.status === STATUS.FAIL) {
      networkScore -= 25;
      fatal.push(FATAL.NETWORK_DOWN);
      deductions.push({ dim: '网络可用性', points: 25, why: '默认网关不可达，内网接入中断' });
    } else if (byId.L3 && byId.L3.status === STATUS.FAIL) {
      networkScore -= 20;
      fatal.push(FATAL.NETWORK_DOWN);
      deductions.push({ dim: '网络可用性', points: 20, why: '域名解析全部失败，多数应用无法联网' });
    } else if (byId.L4 && byId.L4.status === STATUS.FAIL) {
      networkScore -= 20;
      fatal.push(FATAL.NETWORK_DOWN);
      deductions.push({ dim: '网络可用性', points: 20, why: '出口链路中断，无法访问公网' });
    } else {
      const suspects = net.layers.filter((l) => l.status === STATUS.SUSPECT);
      if (suspects.length > 0) {
        const cut = Math.min(12, suspects.length * 6);
        networkScore -= cut;
        deductions.push({
          dim: '网络可用性',
          points: cut,
          why: `${suspects.map((s) => s.name).join('、')} 存在异常项`
        });
      }
    }

    /* ---------- 网络质量 ---------- */
    const l6 = byId.L6;
    if (l6 && l6.data && l6.data.quality && l6.data.quality.ok) {
      const q = l6.data.quality;
      let qcut = 0;
      const reasons = [];
      if (q.loss > 1) {
        const c = Math.min(12, Math.round(q.loss * 3));
        qcut += c;
        reasons.push(`丢包 ${q.loss}%`);
      }
      if (q.jitter > 30) {
        const c = Math.min(8, Math.round((q.jitter - 30) / 10));
        qcut += c;
        reasons.push(`抖动 ${q.jitter}ms`);
      }
      if (q.avg > 200) {
        const c = Math.min(8, Math.round((q.avg - 200) / 50));
        qcut += c;
        reasons.push(`时延 ${q.avg}ms`);
      }
      if (qcut > 0) {
        qcut = Math.min(qcut, WEIGHTS.quality);
        qualityScore -= qcut;
        deductions.push({ dim: '网络质量', points: qcut, why: `链路质量劣化：${reasons.join('，')}` });
      }
    }
  } else {
    // 未探测时网络维度取中性分（不奖不罚）
    networkScore = Math.round(WEIGHTS.network * 0.8);
    qualityScore = Math.round(WEIGHTS.quality * 0.8);
  }

  /* ---------- 磁盘 ---------- */
  if (sys.disks && sys.disks.length > 0) {
    const systemDisk = findSystemDisk(sys.disks);
    const pct = systemDisk.usePercent;
    const freeGB = systemDisk.available / (1024 * 1024 * 1024);

    if (pct >= 97) {
      diskScore -= 20;
      fatal.push(FATAL.DISK_CRITICAL);
      deductions.push({ dim: '磁盘', points: 20, why: `系统盘剩余 ${freeGB.toFixed(1)} GB，已无法正常写入` });
    } else if (pct >= 90) {
      diskScore -= 14;
      deductions.push({ dim: '磁盘', points: 14, why: `系统盘已用 ${pct}%，剩余 ${freeGB.toFixed(1)} GB，低于安全线` });
    } else if (pct >= 80) {
      diskScore -= 6;
      deductions.push({ dim: '磁盘', points: 6, why: `系统盘已用 ${pct}%，建议清理` });
    }

    // 其他分区严重不足也计入
    const otherFull = sys.disks.filter((d) => d !== systemDisk && d.usePercent >= 95);
    if (otherFull.length > 0) {
      diskScore -= 3;
      deductions.push({
        dim: '磁盘',
        points: 3,
        why: `${otherFull.map((d) => d.mount).join('、')} 空间接近耗尽`
      });
    }
  }

  /* ---------- 内存 ---------- */
  if (sys.mem && sys.mem.total > 0) {
    const pct = sys.mem.percent;
    const sustained = history ? sustainedMinutes(history.mem, 85) : 0;
    // PRD 要求「占用超 85% 且持续 10 分钟」；历史不足时按瞬时值降级判定，但不重罚
    const longEnough = sustained >= 10;
    if (pct >= 95) {
      memScore -= longEnough ? 12 : 6;
      deductions.push({
        dim: '内存',
        points: longEnough ? 12 : 6,
        why: `内存占用 ${pct}%${longEnough ? `，已持续 ${Math.round(sustained)} 分钟` : '，系统可能频繁换页'}`
      });
    } else if (pct >= 85) {
      memScore -= longEnough ? 7 : 4;
      deductions.push({
        dim: '内存',
        points: longEnough ? 7 : 4,
        why: `内存占用 ${pct}%${longEnough ? `，已持续 ${Math.round(sustained)} 分钟` : '，偏高'}`
      });
    } else if (pct >= 75) {
      memScore -= 3;
      deductions.push({ dim: '内存', points: 3, why: `内存占用 ${pct}%，轻度偏高` });
    }
  }

  /* ---------- 处理器与温度 ---------- */
  if (sys.cpu) {
    const usage = sys.cpu.usage || 0;
    const temp = sys.cpu.temp;
    // PRD 要求「持续高负载超 15 分钟」。历史不足以证明持续性时，
    // 仅记录为观察项（扣 1 分），避免虚拟机等长期高负载环境被反复误报。
    const cpuSustained = history ? sustainedMinutes(history.cpu, 75) : 0;
    const cpuLongEnough = cpuSustained >= 15;
    if (usage >= 90) {
      const p = cpuLongEnough ? 6 : 2;
      cpuScore -= p;
      deductions.push({
        dim: '处理器',
        points: p,
        why: `CPU 占用 ${usage}%${cpuLongEnough ? `，已持续 ${Math.round(cpuSustained)} 分钟` : '，尚未达到持续性阈值'}`
      });
    } else if (usage >= 75) {
      const p = cpuLongEnough ? 3 : 1;
      cpuScore -= p;
      deductions.push({
        dim: '处理器',
        points: p,
        why: `CPU 占用 ${usage}%${cpuLongEnough ? `，已持续 ${Math.round(cpuSustained)} 分钟` : '，偏高'}`
      });
    }
    if (temp && temp >= 90) {
      cpuScore -= 2;
      deductions.push({ dim: '处理器', points: 2, why: `CPU 温度 ${temp}°C，接近过热阈值` });
    }
  }

  /* ---------- 汇总 ---------- */
  const clamp = (v) => Math.max(0, Math.min(v, 100));
  let score = clamp(networkScore) + clamp(qualityScore) + clamp(diskScore) + clamp(memScore) + clamp(cpuScore);

  // 致命项规则：压至 59 分以下，不可被其他维度抵消
  if (fatal.length > 0) {
    score = Math.min(score, 59);
  }
  score = Math.max(0, Math.min(100, Math.round(score)));

  const grade = gradeOf(score);
  const mainDeduction = deductions.slice().sort((a, b) => b.points - a.points)[0];

  return {
    score,
    grade: grade.grade,
    tone: grade.tone,
    summary: grade.text,
    explanation: mainDeduction
      ? `扣 ${mainDeduction.points} 分，因${mainDeduction.why}`
      : '各项指标均在正常范围',
    dimensions: [
      { key: 'network', name: '网络可用性', weight: WEIGHTS.network, score: clamp(networkScore) },
      { key: 'quality', name: '网络质量', weight: WEIGHTS.quality, score: clamp(qualityScore) },
      { key: 'disk', name: '磁盘', weight: WEIGHTS.disk, score: clamp(diskScore) },
      { key: 'memory', name: '内存', weight: WEIGHTS.memory, score: clamp(memScore) },
      { key: 'cpu', name: '处理器与温度', weight: WEIGHTS.cpu, score: clamp(cpuScore) }
    ],
    deductions,
    fatal
  };
}

/**
 * 生成待处理事项列表
 * 对应 PRD 第 9 章：每条含 标题/影响/归因/建议动作/执行方式/耗时风险
 */
function buildTodoItems(sys, net, evaluation, history) {
  const items = [];

  const push = (item) => items.push(item);

  /* ---- 网络类 ---- */
  if (net && net.conclusion && net.conclusion.level !== 'ok') {
    const c = net.conclusion;
    const isFail = c.level === 'fail';
    push({
      id: 'net-' + (c.layerId || 'unknown'),
      severity: isFail ? 'fail' : 'warn',
      title: shorten(c.phenomenon, 26),
      impact: isFail ? '当前无法正常访问网络资源' : '部分应用可能出现卡顿或连接不稳',
      attribution: c.attribution,
      action: c.advice,
      actionType: c.layerId === 'L3' ? 'exec' : 'guide',
      actionId: c.layerId === 'L3' ? 'A01' : null,
      actionLabel: c.layerId === 'L3' ? '刷新 DNS 缓存' : '查看详情',
      owner: c.owner,
      risk: c.layerId === 'L1' || c.layerId === 'L2' ? '可能短暂断网' : '无风险',
      detail: c
    });
  }

  /* ---- 磁盘类 ---- */
  if (sys.disks && sys.disks.length > 0) {
    const sysDisk = findSystemDisk(sys.disks);
    const freeGB = sysDisk.available / (1024 * 1024 * 1024);
    if (sysDisk.usePercent >= 90) {
      push({
        id: 'disk-critical',
        severity: sysDisk.usePercent >= 97 ? 'fail' : 'warn',
        title: `${sysDisk.mount} 剩余空间仅 ${freeGB.toFixed(1)} GB`,
        impact: '系统更新、日志写入与临时文件可能失败',
        attribution: `系统盘使用率 ${sysDisk.usePercent}%，低于 10% 安全线`,
        action: '清理临时文件，并考虑迁移大型目录至其他分区',
        actionType: 'guide',
        actionId: null,
        actionLabel: '查看占用',
        owner: '本机存储',
        risk: '清理前请确认文件用途',
        progress: sysDisk.usePercent
      });
    } else if (sysDisk.usePercent >= 80) {
      push({
        id: 'disk-warn',
        severity: 'info',
        title: `${sysDisk.mount} 已用 ${sysDisk.usePercent}%`,
        impact: '暂不影响使用，但增长趋势值得留意',
        attribution: `剩余 ${freeGB.toFixed(1)} GB`,
        action: '可按需清理临时文件与回收站',
        actionType: 'guide',
        actionId: null,
        actionLabel: '查看',
        owner: '本机存储',
        risk: '无',
        progress: sysDisk.usePercent
      });
    }
  }

  /* ---- 内存类 ---- */
  const memSpan = history && Array.isArray(history.mem)
    ? (() => { let i = history.mem.length - 1; while (i >= 0 && history.mem[i].v >= 85) i -= 1; i += 1;
        return i < history.mem.length - 1 ? (history.mem[history.mem.length - 1].t - history.mem[i].t) / 60000 : 0; })()
    : 0;
  if (sys.mem && sys.mem.percent >= 85) {
    const top = (sys.processes || []).slice(0, 3).map((p) => p.name).filter(Boolean);
    push({
      id: 'mem-high',
      severity: sys.mem.percent >= 95 ? 'fail' : 'warn',
      title: `内存占用 ${sys.mem.percent}%${memSpan >= 10 ? `，已持续 ${Math.round(memSpan)} 分钟` : ''}`,
      impact: memSpan >= 10 ? '系统已开始使用交换分区，响应明显变慢' : '系统可能开始使用交换分区',
      attribution: top.length ? `主要占用：${top.join('、')}` : '多个进程累计占用偏高',
      action: '关闭不必要的高占用程序，或确认是否有进程内存泄漏',
      actionType: 'guide',
      actionId: null,
      actionLabel: '查看进程',
      owner: '本机内存',
      risk: '无',
      progress: sys.mem.percent
    });
  }

  /* ---- 处理器类 ---- */
  const cpuSpan = history && Array.isArray(history.cpu)
    ? (() => { let i = history.cpu.length - 1; while (i >= 0 && history.cpu[i].v >= 75) i -= 1; i += 1;
        return i < history.cpu.length - 1 ? (history.cpu[history.cpu.length - 1].t - history.cpu[i].t) / 60000 : 0; })()
    : 0;
  if (sys.cpu && sys.cpu.usage >= 75) {
    const top = (sys.processes || [])[0];
    push({
      id: 'cpu-high',
      severity: sys.cpu.usage >= 90 ? 'warn' : 'info',
      title: `CPU 占用 ${sys.cpu.usage}%${cpuSpan >= 15 ? `，已持续 ${Math.round(cpuSpan)} 分钟` : ''}`,
      impact: cpuSpan >= 15 ? '前台应用明显卡顿，风扇持续高转速' : '前台应用可能出现卡顿',
      attribution: top ? `最高占用进程为 ${top.name}（${top.cpu}%）` : '多个进程累计占用偏高',
      action: '确认高占用进程是否必要，可结束非常驻任务',
      actionType: 'guide',
      actionId: null,
      actionLabel: '查看进程',
      owner: '本机处理器',
      risk: '结束进程可能丢失未保存数据',
      progress: sys.cpu.usage
    });
  }

  /* ---- 温度类 ---- */
  if (sys.cpu && sys.cpu.temp && sys.cpu.temp >= 85) {
    push({
      id: 'temp-high',
      severity: 'warn',
      title: `CPU 温度 ${sys.cpu.temp}°C`,
      impact: '可能触发降频，性能下降',
      attribution: '长时间高负载或散热条件不佳',
      action: '检查散热口是否堵塞，避免在软性表面长时间高负载运行',
      actionType: 'guide',
      actionId: null,
      actionLabel: '查看',
      owner: '本机硬件',
      risk: '无',
      progress: sys.cpu.temp
    });
  }

  /* ---- 电池类 ---- */
  if (sys.battery && sys.battery.health !== null && sys.battery.health < 70) {
    push({
      id: 'battery-health',
      severity: 'info',
      title: `电池健康度 ${sys.battery.health}%`,
      impact: '续航明显缩短，可能需要频繁充电',
      attribution: `已循环 ${sys.battery.cycleCount || '—'} 次`,
      action: '考虑更换电池，或在固定工位使用电源供电',
      actionType: 'guide',
      actionId: null,
      actionLabel: '查看',
      owner: '本机硬件',
      risk: '无'
    });
  }

  // 排序：fail > warn > info，同级按 progress 降序
  const rank = { fail: 0, warn: 1, info: 2 };
  items.sort((a, b) => {
    const d = rank[a.severity] - rank[b.severity];
    if (d !== 0) return d;
    return (b.progress || 0) - (a.progress || 0);
  });

  return items;
}

function shorten(text, max) {
  if (!text) return '';
  const s = String(text).replace(/[，。；]/g, ' ').trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function formatUptime(sec) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  return `${m} 分钟`;
}

module.exports = { evaluate, buildTodoItems, gradeOf, WEIGHTS, formatUptime, findSystemDisk };
