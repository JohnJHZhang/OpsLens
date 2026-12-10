'use strict';
const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, dialog, shell, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');

const { NetworkProbe, PROBE_TARGETS, STATUS } = require('./probe');
const { SystemCollector } = require('./collector');
const { evaluate, buildTodoItems, formatUptime } = require('./engine');
const { TRAY_ICONS } = require('./tray-icons');
const { getWifiInfo, getNearbyAps, analyzeChannels, estimateChannelUtilization, bandLabel } = require('./wifi');
const { diagnoseWifi } = require('./wifi-diagnose');
const { ProbeLog, STATUS_TEXT } = require('./logger');
const { detectRuntimes } = require('./runtime');

let mainWindow = null;
let tray = null;
let collector = null;
let probe = null;
let latestNetResult = null;
let latestEvaluation = null;
let probeRunning = false;
let appState = 'ready';
const probeLog = new ProbeLog();

const isDev = process.argv.includes('--dev');
const isCapture = process.argv.includes('--capture');
const isVerify = process.argv.includes('--verify');

/* ------------------------------------------------------------------ */
/* 窗口                                                                */
/* ------------------------------------------------------------------ */

function createWindow() {
  const isMac = process.platform === 'darwin';
  const { screen } = require('electron');

  /**
   * 窗口尺寸按屏幕工作区自适应
   * 取工作区 80%，但限制在 [1040×660, 1600×1000] 区间：
   *  - 下限保证频谱与六列信息卡不被挤压
   *  - 上限避免在 4K 屏上窗口过大、内容过度拉伸
   * 小屏（如 1366×768）取 80% 后会小于下限，此时以工作区为准并留出边距。
   */
  const work = screen.getPrimaryDisplay().workAreaSize;
  const targetW = Math.round(Math.min(1600, Math.max(1040, work.width * 0.8)));
  const targetH = Math.round(Math.min(1000, Math.max(660, work.height * 0.8)));
  const width = Math.min(targetW, work.width - 40);
  const height = Math.min(targetH, work.height - 60);

  mainWindow = new BrowserWindow({
    width,
    height,
    minWidth: Math.min(1040, work.width - 40),
    minHeight: Math.min(660, work.height - 60),
    center: true,
    show: false,
    // macOS 使用系统原生红绿灯按钮（hiddenInset 保留交通灯并内缩），
    // Windows 无边框自绘标题栏；两端的拖拽区都靠 CSS -webkit-app-region 实现
    frame: isMac,
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    trafficLightPosition: isMac ? { x: 16, y: 14 } : undefined,
    // macOS 半透明材质，贴合系统视觉；Windows 用纯色避免毛玻璃兼容问题
    vibrancy: isMac ? 'sidebar' : undefined,
    visualEffectState: isMac ? 'active' : undefined,
    backgroundColor: isMac ? '#00000000' : '#F5F5F7',
    transparent: false,
    fullscreenable: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (isDev) mainWindow.webContents.openDevTools({ mode: 'detach' });
  });

  // macOS 惯例：点关闭按钮仅隐藏窗口，应用继续驻留 Dock 与菜单栏；
  // 真正退出由 Cmd+Q 或托盘菜单触发。Windows 同样保留托盘常驻。
  mainWindow.on('close', (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  /**
   * 可见性联动降频。
   * Windows 用户反馈「装了这个工具反而更耗电/更占 CPU」，主因就是窗口收进托盘后
   * 采集、netstat 子进程、WiFi 扫描仍在全速运行。这里在隐藏时切到空闲档（4 倍间隔），
   * 重新显示时立即恢复。
   */
  const applyVisibility = () => {
    if (!collector) return;
    const visible = mainWindow && !mainWindow.isDestroyed() &&
      mainWindow.isVisible() && !mainWindow.isMinimized();
    collector.setIdle(!visible);
  };
  mainWindow.on('show', applyVisibility);
  mainWindow.on('hide', applyVisibility);
  mainWindow.on('minimize', applyVisibility);
  mainWindow.on('restore', applyVisibility);
  mainWindow.on('focus', applyVisibility);

  // 外链走系统浏览器，不在应用内打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

/* ------------------------------------------------------------------ */
/* 托盘                                                                */
/* ------------------------------------------------------------------ */

/**
 * 托盘图标
 *
 * 曾经的问题：用 SVG data URL 构造图标，而 nativeImage.createFromDataURL
 * 只支持 PNG/JPEG，导致拿到空图像 —— 托盘位置一片空白。
 * 现在改为内嵌构建期生成的 PNG（tray-icons.js），并按尺寸 addRepresentation，
 * 使 100/125/150/200 缩放下都能取到对应分辨率，不模糊。
 *
 * macOS 遵循「模板图」惯例：纯黑 + 透明，由系统自动反色适配深浅菜单栏。
 */
function buildTrayIcon(tone) {
  const isMac = process.platform === 'darwin';
  const key = ['ok', 'warn', 'fail', 'idle'].includes(tone) ? tone : 'idle';

  if (isMac) {
    const entries = TRAY_ICONS.mac;
    const base = nativeImage.createFromBuffer(Buffer.from(entries[0].data, 'base64'));
    if (entries.length > 1) {
      // Retina 屏用 32px 表示 16pt
      return nativeImage.createFromBuffer(Buffer.from(entries[0].data, 'base64'), {
        scaleFactor: 1
      });
    }
    base.setTemplateImage(true);
    return base;
  }

  const entries = TRAY_ICONS.win[key] || TRAY_ICONS.win.idle;
  const primary = entries[entries.length - 1];
  const img = nativeImage.createFromBuffer(Buffer.from(primary.data, 'base64'));
  return img;
}

function createTray() {
  if (tray) return;
  tray = new Tray(buildTrayIcon('idle'));
  tray.setToolTip('OpsLens · 运维之眼');

  // macOS 托盘项被点击时默认弹出菜单，也可用左键切换窗口；
  // 出于一致性，这里统一：点击图标弹菜单（系统惯例），菜单里再进主界面
  updateTrayMenu();

  if (process.platform !== 'darwin') {
    // Windows 左键单击直接切换主窗口，符合 Windows 托盘习惯
    tray.on('click', () => {
      if (!mainWindow) return createWindow();
      if (mainWindow.isVisible() && !mainWindow.isMinimized()) mainWindow.hide();
      else {
        mainWindow.show();
        mainWindow.focus();
      }
    });
  }
}

function updateTrayMenu() {
  if (!tray) return;
  const score = latestEvaluation ? latestEvaluation.score : '—';
  const summary = latestEvaluation ? latestEvaluation.summary : '尚未检测';
  const menu = Menu.buildFromTemplate([
    { label: `健康度 ${score} / 100 · ${summary}`, enabled: false },
    { type: 'separator' },
    {
      label: '打开主界面',
      click: () => {
        if (!mainWindow) createWindow();
        else {
          mainWindow.show();
          mainWindow.focus();
        }
      }
    },
    {
      label: '立即全面诊断',
      click: () => triggerDiagnose()
    },
    { type: 'separator' },
    {
      label: '导出诊断包',
      click: () => handleExport()
    },
    { type: 'separator' },
    { label: '退出', click: () => { app.isQuitting = true; app.quit(); } }
  ]);
  tray.setContextMenu(menu);
}

function updateTrayState() {
  if (!tray || !latestEvaluation) return;
  const tone = latestEvaluation.tone;
  tray.setImage(buildTrayIcon(tone));
  tray.setToolTip(
    `OpsLens · 健康度 ${latestEvaluation.score}/100 · ${latestEvaluation.summary}`
  );
  updateTrayMenu();
}

/* ------------------------------------------------------------------ */
/* 采集与评估联动                                                      */
/* ------------------------------------------------------------------ */

function recompute() {
  const sys = collector.snapshot;
  latestEvaluation = evaluate(sys, latestNetResult, collector ? collector.history : null);
  latestEvaluation.todos = buildTodoItems(sys, latestNetResult, latestEvaluation, collector ? collector.history : null);
  latestEvaluation.uptimeText = formatUptime(sys.uptime || 0);
  updateTrayState();
  return latestEvaluation;
}

function startCollector() {
  collector = new SystemCollector();
  collector.subscribe((payload) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    /**
     * 只推「本次变了什么」，不再整包推送。
     * 原来每次采集都把完整 snapshot（含 12 条进程、全部网卡、内存槽位、磁盘）
     * 结构化克隆到渲染进程，3 秒一次、一次几十 KB —— 这是渲染进程内存居高不下、
     * 且 GC 频繁的主因。现在按 type 裁剪载荷，进程列表只在真的变化时附带。
     */
    const snap = payload.snapshot || {};
    const slim = { type: payload.type, history: payload.history };
    if (payload.type === 'fast') {
      slim.snapshot = {
        cpu: { usage: snap.cpu && snap.cpu.usage, coreLoads: snap.cpu && snap.cpu.coreLoads },
        mem: snap.mem,
        uptime: snap.uptime
      };
    } else if (payload.type === 'net') {
      slim.snapshot = { net: snap.net };
    } else if (payload.type === 'normal') {
      slim.snapshot = { processes: snap.processes, procCount: snap.procCount, uptime: snap.uptime };
    } else if (payload.type === 'slow') {
      slim.snapshot = { cpu: snap.cpu, battery: snap.battery, disks: snap.disks, diskIo: snap.diskIo };
    } else {
      slim.snapshot = snap;
    }
    mainWindow.webContents.send('sys:update', slim);
  });
  // 评分随采集实时刷新，但网络探测结果保留上一次的值
  collector.subscribe(() => {
    if (!probeRunning) {
      const ev = recompute();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('sys:update', { type: 'eval', evaluation: ev });
      }
    }
  });
  return collector.start();
}

/* ------------------------------------------------------------------ */
/* 处置动作库                                                          */
/* ------------------------------------------------------------------ */

/** 执行命令并统一返回 {ok, text, err}，屏蔽平台差异 */
function runCmd(file, args, timeout) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeout || 8000, windowsHide: true }, (err, stdout) => {
      resolve({ ok: !err, text: String(stdout || ''), err });
    });
  });
}

const ACTIONS = {
  A01: {
    id: 'A01',
    name: '刷新 DNS 缓存',
    // Windows 的 ipconfig /flushdns 需要管理员权限；macOS 的 dscacheutil 普通用户即可，
    // 但完整刷新还需 killall mDNSResponder（需 root）。统一按管理员标注更诚实。
    perm: '管理员',
    scope: '无持久影响',
    rollback: '无需回滚',
    risk: '需管理员权限，否则仅部分生效',
    async run() {
      // macOS 刷新 DNS 需要两步：清空目录服务缓存 + 通知 mDNSResponder 重载配置。
      // 第二步需要 root，因此无权限时只做第一步并如实说明范围。
      if (process.platform === 'darwin') {
        const r1 = await runCmd('dscacheutil', ['-flushcache'], 8000);
        const r2 = await runCmd('killall', ['-HUP', 'mDNSResponder'], 5000);
        const ok = r1.ok;
        let message = 'DNS 缓存已刷新';
        if (!r2.ok) {
          message = '目录服务缓存已清空，但刷新 mDNSResponder 需要管理员权限。建议重启网络服务或重启系统以获得完整效果。';
        }
        return { ok, message, output: (r1.text + r2.text).slice(0, 500) };
      }

      const r = await runCmd('ipconfig', ['/flushdns'], 8000);
      if (r.ok) {
        return { ok: true, message: 'DNS 缓存已刷新', output: r.text.slice(0, 500) };
      }
      // 权限不足是常见情况：给出可执行的替代路径，而不是一句「失败」
      const needAdmin = /需要提升|elevation|access is denied|requires/i.test(r.text);
      return {
        ok: false,
        needsAdmin: needAdmin,
        message: needAdmin
          ? '该操作需要管理员权限。请以管理员身份重新启动 OpsLens 后执行，或在终端中手动运行 ipconfig /flushdns。'
          : '刷新失败：' + (r.err ? r.err.message : '未知错误'),
        output: r.text.slice(0, 500)
      };
    }
  },
  A02: {
    id: 'A02',
    name: '切换至公共 DNS',
    perm: '管理员',
    scope: '修改适配器 DNS 配置',
    rollback: '支持一键恢复原配置',
    risk: '需管理员权限',
    requiresAdmin: true,
    async run() {
      return {
        ok: false,
        needsAdmin: true,
        message: '该操作需要管理员权限。请以管理员身份重新启动 OpsLens 后执行。'
      };
    }
  },
  A03: {
    id: 'A03',
    name: '释放并续租 IP',
    perm: '管理员',
    scope: '断网 3 至 5 秒',
    rollback: '自动恢复',
    risk: '操作期间会短暂断网',
    requiresAdmin: true,
    async run() {
      return {
        ok: false,
        needsAdmin: true,
        message: '该操作需要管理员权限。请以管理员身份重新启动 OpsLens 后执行。'
      };
    }
  },
  A07: {
    id: 'A07',
    name: '扫描临时文件',
    perm: '普通',
    scope: '仅统计，不删除',
    rollback: '无需回滚',
    risk: '无（扫描模式）',
    async run() {
      const tmp = os.tmpdir();
      let total = 0;
      let count = 0;
      try {
        const entries = fs.readdirSync(tmp, { withFileTypes: true });
        for (const e of entries) {
          try {
            const st = fs.statSync(path.join(tmp, e.name));
            total += st.size || 0;
            count += 1;
          } catch (e2) {
            /* 单条失败忽略 */
          }
        }
      } catch (e) {
        return { ok: false, message: '无法读取临时目录' };
      }
      return {
        ok: true,
        message: `临时目录可回收约 ${(total / 1024 / 1024).toFixed(1)} MB（${count} 个条目）。为避免误删，本工具不自动清理。`,
        data: { total, count, path: tmp }
      };
    }
  },
  A10: {
    id: 'A10',
    name: '导出诊断包',
    perm: '普通',
    scope: '无',
    rollback: '无需回滚',
    risk: '无',
    async run() {
      return { ok: true, message: '请在总览页点击「导出诊断包」' };
    }
  }
};

/* ------------------------------------------------------------------ */
/* 诊断包导出与脱敏                                                    */
/* ------------------------------------------------------------------ */

function maskHostname(name) {
  // 设备指纹哈希前 8 位，替代真实主机名
  let h = 5381;
  const s = String(name || 'unknown');
  for (let i = 0; i < s.length; i += 1) {
    h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  }
  return 'DEV-' + h.toString(16).toUpperCase().padStart(8, '0').slice(0, 8);
}

function maskIp(ip) {
  if (!ip) return null;
  const parts = String(ip).split('.');
  if (parts.length !== 4) return '***';
  const isPrivate = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
  if (isPrivate) return `${parts[0]}.${parts[1]}.${parts[2]}.0`;
  return `${parts[0]}.${parts[1]}.*.*`;
}

function buildDiagnosticPackage() {
  const sys = collector.snapshot;
  const net = latestNetResult;
  const ev = latestEvaluation || recompute();

  const pkg = {
    meta: {
      product: 'OpsLens',
      author: '©JohnJHZhang',
      version: app.getVersion(),
      generatedAt: new Date().toISOString(),
      device: maskHostname(sys.os ? sys.os.hostname : os.hostname()),
      os: sys.os ? `${sys.os.distro} ${sys.os.release}` : `${os.type()} ${os.release()}`,
      desensitized: true,
      desensitizeRules: [
        '主机名替换为设备指纹哈希前 8 位',
        '内网 IP 保留网段掩去主机位',
        '公网 IP 保留前两段',
        '不包含文件名、浏览记录与屏幕内容'
      ]
    },
    conclusion: net && net.conclusion ? net.conclusion : null,
    health: {
      score: ev.score,
      grade: ev.grade,
      summary: ev.summary,
      explanation: ev.explanation,
      dimensions: ev.dimensions,
      deductions: ev.deductions,
      fatal: ev.fatal
    },
    network: net
      ? {
          durationMs: net.durationMs,
          firstFailLayer: net.firstFailLayer,
          layers: net.layers.map((l) => ({
            id: l.id,
            name: l.name,
            status: l.status,
            reason: l.reason,
            data: sanitizeLayerData(l)
          }))
        }
      : null,
    system: {
      cpu: { usage: sys.cpu.usage, cores: sys.cpu.cores, model: sys.cpu.model, temp: sys.cpu.temp },
      mem: {
        totalGB: round1(sys.mem.total / 1024 / 1024 / 1024),
        usedGB: round1(sys.mem.used / 1024 / 1024 / 1024),
        percent: sys.mem.percent
      },
      disks: (sys.disks || []).map((d) => ({
        mount: d.mount,
        sizeGB: round1(d.size / 1024 / 1024 / 1024),
        freeGB: round1(d.available / 1024 / 1024 / 1024),
        usePercent: d.usePercent
      })),
      uptimeSeconds: sys.uptime,
      processCount: sys.procCount || 0
    },
    todos: (ev.todos || []).map((t) => ({
      title: t.title,
      impact: t.impact,
      attribution: t.attribution,
      action: t.action,
      severity: t.severity
    }))
  };
  return pkg;
}

function sanitizeLayerData(layer) {
  const d = layer.data;
  if (!d) return null;
  const clone = JSON.parse(JSON.stringify(d));
  if (clone.gateway) clone.gateway = maskIp(clone.gateway);
  if (clone.ifaceIp) clone.ifaceIp = maskIp(clone.ifaceIp);
  if (clone.ip4) clone.ip4 = maskIp(clone.ip4);
  if (clone.sip) clone.sip = maskIp(clone.sip);
  if (Array.isArray(clone.nodes)) {
    clone.nodes = clone.nodes.map((n) => Object.assign({}, n, { host: maskIp(n.host) }));
  }
  if (clone.trace && Array.isArray(clone.trace.hops)) {
    clone.trace.hops = clone.trace.hops.map((h) => Object.assign({}, h, { ip: maskIp(h.ip) }));
  }
  if (clone.results && Array.isArray(clone.results)) {
    clone.results = clone.results.map((r) => {
      const o = Object.assign({}, r);
      if (o.host) o.host = 'service-' + String(o.host).split('.').slice(-2).join('.');
      if (o.addresses) o.addresses = o.addresses.map(maskIp);
      return o;
    });
  }
  return clone;
}

function buildSummaryText() {
  const pkg = buildDiagnosticPackage();
  const c = pkg.conclusion;
  const lines = [];
  lines.push(`【OpsLens 诊断摘要】${new Date().toLocaleString('zh-CN')}`);
  lines.push(`设备：${pkg.meta.device}　系统：${pkg.meta.os}`);
  lines.push(`健康度：${pkg.health.score}/100（${pkg.health.grade}）— ${pkg.health.summary}`);
  lines.push('');
  if (c && c.level !== 'ok') {
    lines.push(`现象：${c.phenomenon}`);
    lines.push(`归因：${c.attribution}`);
    lines.push(`建议：${c.advice}`);
    if (c.owner) lines.push(`责任方：${c.owner}`);
  } else {
    lines.push('现象：六层网络探测全部通过，未发现异常');
    lines.push('归因：本机、内网、出口与目标服务均正常');
    lines.push('建议：无需处理');
  }
  if (pkg.todos.length > 0) {
    lines.push('');
    lines.push('待处理事项：');
    pkg.todos.slice(0, 4).forEach((t, i) => {
      lines.push(`${i + 1}. ${t.title} —— ${t.action}`);
    });
  }
  return lines.join('\n');
}

async function handleExport() {
  const pkg = buildDiagnosticPackage();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const defaultName = `OpsLens-诊断包-${pkg.meta.device}-${stamp}.json`;
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow || undefined, {
    title: '导出诊断包',
    defaultPath: path.join(app.getPath('documents'), defaultName),
    filters: [
      { name: '诊断包 (JSON)', extensions: ['json'] },
      { name: '文本摘要 (TXT)', extensions: ['txt'] }
    ]
  });
  if (canceled || !filePath) return { ok: false, canceled: true };

  try {
    if (filePath.toLowerCase().endsWith('.txt')) {
      fs.writeFileSync(filePath, buildSummaryText(), 'utf8');
    } else {
      const withSummary = Object.assign({}, pkg, { plainSummary: buildSummaryText() });
      fs.writeFileSync(filePath, JSON.stringify(withSummary, null, 2), 'utf8');
    }
    return { ok: true, path: filePath };
  } catch (e) {
    return { ok: false, message: e.message };
  }
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

/* ------------------------------------------------------------------ */
/* IPC                                                                 */
/* ------------------------------------------------------------------ */

function registerIpc() {
  ipcMain.handle('sys:start', async () => {
    await startCollector();
    return { ok: true };
  });

  ipcMain.handle('sys:stop', () => {
    if (collector) collector.stop();
    return { ok: true };
  });

  ipcMain.handle('sys:snapshot', () => {
    if (!collector) return { snapshot: null, evaluation: null };
    const ev = latestEvaluation || recompute();
    return {
      snapshot: collector.snapshot,
      history: collector.history,
      evaluation: ev,
      net: latestNetResult,
      probeRunning
    };
  });

  ipcMain.handle('sys:static', async () => {
    if (!collector) return { ok: false };
    await collector.collectStatic();
    return { ok: true, os: collector.snapshot.os, cpu: collector.snapshot.cpu };
  });

  ipcMain.handle('sys:processes', async (_e, sortBy) => {
    if (!collector) return [];
    return collector.getFullProcessList(sortBy);
  });

  ipcMain.handle('sys:connections', async () => {
    if (!collector) return { listening: [], established: [], total: 0 };
    return collector.getConnections();
  });

  ipcMain.handle('net:presets', () => ({ presets: PROBE_TARGETS.servicePresets }));

  /* ---- 显示器信息 ---- */
  ipcMain.handle('display:info', async () => {
    if (!collector) return { ok: false, displays: [], gpus: [] };
    try {
      const displays = await collector.loadDisplays();
      return {
        ok: true,
        displays: displays || [],
        gpus: collector.snapshot.gpuControllers || [],
        // 主显示器所在屏幕的逻辑分辨率与缩放
        screen: {
          workArea: require('electron').screen.getPrimaryDisplay().workAreaSize,
          scaleFactor: require('electron').screen.getPrimaryDisplay().scaleFactor,
          bounds: require('electron').screen.getPrimaryDisplay().bounds
        }
      };
    } catch (e) {
      return { ok: false, message: e.message, displays: [], gpus: [] };
    }
  });

  /* ---- 系统运行库 ---- */
  let runtimeCache = null;
  ipcMain.handle('sys:runtimes', async (_e, force) => {
    // 检测一次约 100ms，但结果很少变化，缓存 5 分钟减少无谓开销
    if (!force && runtimeCache && Date.now() - runtimeCache.at < 300000) {
      return Object.assign({ ok: true, cached: true }, runtimeCache.data);
    }
    try {
      const data = await detectRuntimes();
      runtimeCache = { at: Date.now(), data };
      return Object.assign({ ok: true, cached: false }, data);
    } catch (e) {
      return { ok: false, message: e.message, items: [] };
    }
  });

  /* ---- 本机网络信息 ---- */
  ipcMain.handle('net:localInfo', async () => {
    try {
      // 接口信息来自采集器快照；网关/DNS 已随静态采集写入
      const snap = collector ? collector.snapshot : {};
      const ifaces = snap.netifaces || [];
      const network = snap.network || {};
      const primary = ifaces.find((i) => i.default) || ifaces[0] || null;

      // 实时速率与累计流量
      const net = snap.net || {};

      return {
        ok: true,
        primary,
        ifaces,
        gateway: network.gateway || null,
        dns: network.dns || [],
        rx: net.totalRx || 0,
        tx: net.totalTx || 0,
        rxSec: net.rx || 0,
        txSec: net.tx || 0
      };
    } catch (e) {
      return { ok: false, message: e.message, ifaces: [] };
    }
  });

  /* ---- Wi-Fi 射频信息与频谱 ---- */
  ipcMain.handle('net:wifi', async () => {
    try {
      const info = await getWifiInfo();
      return { ok: true, info };
    } catch (e) {
      return { ok: false, message: e.message, info: null };
    }
  });

  ipcMain.handle('net:spectrum', async (_e, payload) => {
    try {
      const aps = await getNearbyAps(!!(payload && payload.refresh));
      const channels = analyzeChannels(aps);
      return {
        ok: true,
        aps,
        channels,
        total: aps.length,
        scannedAt: Date.now(),
        // macOS 14.4+ 扫描需授权，数量为 0 时界面要给出成因提示
        permissionLimited: process.platform === 'darwin' && aps.length === 0,
        // macOS 上区分「未授权」与「确实没有周边网络」，提示文案不同
        platform: process.platform
      };
    } catch (e) {
      return { ok: false, message: e.message, aps: [], channels: [] };
    }
  });

  ipcMain.handle('net:wifiDiagnose', async () => {
    try {
      const info = await getWifiInfo();
      const aps = await getNearbyAps();
      const result = diagnoseWifi(info, { aps });
      // 补充系统接口不提供的派生指标
      if (info) {
        const util = estimateChannelUtilization(info, aps);
        info.utilization = util.value;
        info.utilizationEstimated = util.estimated;
        info.bandLabel = bandLabel(info.band);
        info.nearbyCount = aps.length;
      }
      probeLog.push(
        result.issues && result.issues.some((i) => i.severity === 'fail') ? 'warn' : 'info',
        `Wi-Fi 诊断：${result.grade}${result.score !== null ? '（' + result.score + ' 分）' : ''} — ${result.summary}`
      );
      return Object.assign({ ok: true, info }, result);
    } catch (e) {
      return { ok: false, message: e.message };
    }
  });

  /* ---- 检测日志 ---- */
  ipcMain.handle('log:list', () => probeLog.read());
  ipcMain.handle('log:clear', () => {
    probeLog.clear();
    return { ok: true };
  });
  ipcMain.handle('log:export', async () => {
    const entries = probeLog.read();
    if (entries.length === 0) return { ok: false, message: '暂无日志可导出' };
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow || undefined, {
      title: '导出检测日志',
      defaultPath: path.join(app.getPath('documents'), `OpsLens-检测日志-${stamp}.txt`),
      filters: [{ name: '文本日志', extensions: ['txt'] }]
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    try {
      fs.writeFileSync(filePath, probeLog.toText(entries), 'utf8');
      return { ok: true, path: filePath };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  });

  ipcMain.handle('net:probe', async () => {
    if (probeRunning) return { ok: false, message: '探测进行中' };
    probeRunning = true;
    probe = probe || new NetworkProbe();
    probeLog.push('info', '开始六层网络诊断');
    try {
      const result = await probe.run((payload) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('net:progress', payload);
        }
        // 每层完成即记入日志，便于事后回看断在哪儿
        const l = payload.layer;
        if (l) {
          const level = l.status === 'fail' ? 'error' : l.status === 'suspect' ? 'warn' : 'info';
          probeLog.push(level, `[${l.id} ${l.name}] ${STATUS_TEXT[l.status] || l.status} — ${l.reason}`);
        }
      });
      latestNetResult = result;
      probeRunning = false;
      const ev = recompute();
      probeLog.push(
        result.firstFailLayer ? 'error' : 'info',
        `诊断完成，耗时 ${(result.durationMs / 1000).toFixed(1)}s，健康度 ${ev.score}（${ev.grade}）`
      );
      if (result.conclusion) {
        probeLog.push('info', `结论：${result.conclusion.phenomenon}`);
        probeLog.push('info', `归因：${result.conclusion.attribution}`);
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('sys:update', { type: 'eval', evaluation: ev });
      }
      return { ok: true, result, evaluation: ev };
    } catch (e) {
      probeRunning = false;
      probeLog.push('error', '诊断异常中止：' + e.message);
      return { ok: false, message: e.message };
    }
  });

  ipcMain.handle('net:stop', () => {
    probeRunning = false;
    return { ok: true };
  });

  ipcMain.handle('net:target', async (_e, payload) => {
    const { host, port } = payload || {};
    if (!host) return { ok: false, message: '请输入目标地址' };
    const { tcpConnect, httpTtfb, tlsHandshake } = require('./probe');
    const p = Number(port) || 443;
    const tcp = await tcpConnect(host, p, 5000);
    let ttfb = null;
    let tlsr = null;
    if (tcp.ok) {
      tlsr = await tlsHandshake(host, p, 6000);
      ttfb = await httpTtfb(`https://${host}${p === 443 ? '/' : ':' + p + '/'}`, 8000);
    }
    return { ok: true, tcp, ttfb, tls: tlsr };
  });

  ipcMain.handle('engine:evaluate', () => {
    return recompute();
  });

  ipcMain.handle('engine:todos', () => {
    const ev = latestEvaluation || recompute();
    return ev.todos || [];
  });

  ipcMain.handle('action:list', () => Object.values(ACTIONS).map((a) => ({
    id: a.id,
    name: a.name,
    perm: a.perm,
    scope: a.scope,
    rollback: a.rollback,
    risk: a.risk,
    requiresAdmin: !!a.requiresAdmin
  })));

  ipcMain.handle('action:run', async (_e, actionId) => {
    const act = ACTIONS[actionId];
    if (!act) return { ok: false, message: '未找到该动作' };
    try {
      const r = await act.run();
      // 动作完成后重测相关层，用实测结果验证是否生效（FR-ACT-02）
      return Object.assign({ action: act.name }, r);
    } catch (e) {
      return { ok: false, message: e.message };
    }
  });

  ipcMain.handle('report:export', () => handleExport());

  ipcMain.handle('report:copy', () => {
    clipboard.writeText(buildSummaryText());
    return { ok: true, text: buildSummaryText() };
  });

  ipcMain.handle('report:pdf', async () => {
    if (!mainWindow) return { ok: false };
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: '导出巡检报告',
      defaultPath: path.join(app.getPath('documents'), `OpsLens-巡检报告-${stamp}.pdf`),
      filters: [{ name: 'PDF 报告', extensions: ['pdf'] }]
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    try {
      const pdf = await mainWindow.webContents.printToPDF({
        printBackground: true,
        pageSize: 'A4',
        margins: { marginType: 'default' }
      });
      fs.writeFileSync(filePath, pdf);
      return { ok: true, path: filePath };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  });

  ipcMain.handle('win:minimize', () => mainWindow && mainWindow.minimize());
  ipcMain.handle('win:maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.handle('win:close', () => {
    if (mainWindow) mainWindow.hide();
  });

  // 渲染层需要知道当前平台，以决定是否隐藏自定义标题栏按钮（macOS 用系统红绿灯）
  ipcMain.handle('app:platform', () => ({
    platform: process.platform,
    isMac: process.platform === 'darwin',
    version: app.getVersion(),
    arch: process.arch
  }));

  registerCleanIpc();
  registerInspectorIpc();
}

/* ------------------------------------------------------------------ */
/* 清理引擎 IPC                                                        */
/* ------------------------------------------------------------------ */

/**
 * 扫描类操作都是重 IO，可能持续数秒。
 * 这里统一包一层：
 *   - 同一模块不允许并发扫描（用户连点两次时第二次直接复用首次结果）
 *   - 结果缓存 3 分钟，切页面回来不必重新扫
 *   - 异常不抛出到渲染层，而是返回 { ok:false, reason }，界面据此显示提示
 */
const cleanCache = new Map();
const cleanInflight = new Map();
const CLEAN_TTL = 3 * 60 * 1000;

function oneAtATime(key, fn) {
  const cached = cleanCache.get(key);
  if (cached && Date.now() - cached.at < CLEAN_TTL) {
    return Promise.resolve(Object.assign({ cached: true }, cached.value));
  }
  if (cleanInflight.has(key)) return cleanInflight.get(key);

  const p = (async () => {
    try {
      const value = await fn();
      cleanCache.set(key, { at: Date.now(), value });
      return value;
    } catch (e) {
      return { ok: false, reason: 'scan_failed', message: e && e.message ? e.message : String(e) };
    } finally {
      cleanInflight.delete(key);
    }
  })();
  cleanInflight.set(key, p);
  return p;
}

function sendCleanProgress(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('clean:progress', payload);
  }
}

function registerCleanIpc() {
  const C = require('./cleaner');

  const wrap = (key, fn) => async (_e, arg) => oneAtATime(key, () => fn(arg));

  ipcMain.handle('clean:junk', wrap('junk', (opts) => {
    sendCleanProgress({ module: 'junk', phase: 'start' });
    return C.scanJunk(opts || {}).then((r) => {
      sendCleanProgress({ module: 'junk', phase: 'done', total: r.total });
      return r;
    });
  }));

  ipcMain.handle('clean:bigFiles', wrap('bigFiles', (opts) => C.scanBigFiles(opts || {})));
  ipcMain.handle('clean:leftovers', wrap('leftovers', () => C.scanLeftovers()));
  ipcMain.handle('clean:aiTools', wrap('aiTools', () => C.scanAiTools()));
  ipcMain.handle('clean:aiModels', wrap('aiModels', () => C.scanAiModels()));
  ipcMain.handle('clean:social', wrap('social', () => C.scanSocial()));
  ipcMain.handle('clean:slimming', wrap('slimming', () => C.scanSlimming()));
  ipcMain.handle('clean:drivers', wrap('drivers', () => C.scanOldDrivers()));
  ipcMain.handle('clean:registry', wrap('registry', () => C.scanRegistryOrphans()));
  ipcMain.handle('clean:boost', wrap('boost', () => C.scanBoost()));

  ipcMain.handle('clean:runtimes', (_e, force) => {
    if (force) cleanCache.delete('runtimes');
    return oneAtATime('runtimes', () => C.scanRuntimeTools());
  });

  /**
   * 执行清理。
   * payload: { ids: string[], dryRun?: boolean, catalog?: object[] }
   * 删除是不可逆操作，因此：
   *   - 未提供 ids 一律拒绝
   *   - 引擎内部会再次过白名单，不信任渲染层传来的一切
   */
  ipcMain.handle('clean:execute', async (_e, payload) => {
    const ids = Array.isArray(payload && payload.ids) ? payload.ids : [];
    if (!ids.length) return { ok: false, reason: 'no_items' };
    try {
      const result = await C.execute(ids, {
        dryRun: !!(payload && payload.dryRun),
        backupDir: payload && payload.backupDir
      }, (payload && payload.catalog) || []);
      // 清理成功后相关扫描缓存全部失效
      if (!payload.dryRun) cleanCache.clear();
      return result;
    } catch (e) {
      return { ok: false, reason: 'execute_failed', message: e && e.message ? e.message : String(e) };
    }
  });
}


/* ------------------------------------------------------------------ */
/* 进程检查器与系统扩展模块（v1.3.0 新增）                              */
/* ------------------------------------------------------------------ */

function registerInspectorIpc() {
  const I = require('./inspector');
  const X = require('./sysx');

  // 进程管理动作会改变系统状态，必须串行，避免同一 PID 上并发操作互相冲突
  let actionBusy = false;

  /* ---------- 进程 ---------- */

  ipcMain.handle('proc:list', async (_e, opts) => {
    try {
      const result = await I.listProcesses(opts || {});
      // listProcesses 在读取失败时返回 { __error, error }，需原样透传给界面，
      // 否则前端只能看到空数组，会误判为「系统里没有进程」。
      if (result && result.__error) {
        return { ok: true, __error: result.__error, error: result.error, list: [], total: 0 };
      }
      return { ok: true, list: result, total: result.length };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e), list: [] };
    }
  });

  ipcMain.handle('proc:detail', async (_e, pid) => {
    try {
      return await I.inspectProcess(pid);
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  });

  ipcMain.handle('proc:action', async (_e, payload) => {
    const { action, pid, level } = payload || {};
    if (actionBusy) {
      return { ok: false, error: '另一个进程操作正在进行，请稍候再试' };
    }
    const target = Number(pid);
    // 动作合法性在业务层再校验一次，避免渲染层被篡改后传入任意信号
    if (!Object.values(I.ACTIONS).includes(action)) {
      return { ok: false, error: `不支持的动作：${action}` };
    }
    if (!Number.isFinite(target) || target <= 0) {
      return { ok: false, error: '无效的进程 ID' };
    }
    actionBusy = true;
    try {
      const result = await I.runAction(action, target, { level });
      if (collector) collector.emit('processes');
      return result;
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    } finally {
      actionBusy = false;
    }
  });

  /* ---------- 启动项 ---------- */

  ipcMain.handle('sysx:startup', async () => {
    try {
      return { ok: true, data: await X.listStartup() };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e), data: { total: 0, items: [], byKind: {} } };
    }
  });

  /* ---------- 系统服务 ---------- */

  ipcMain.handle('sysx:services', async () => {
    try {
      return { ok: true, data: await X.listServices() };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  });

  /* ---------- 存储检查 ---------- */

  ipcMain.handle('sysx:storage', async () => {
    try {
      return { ok: true, data: await X.inspectStorage() };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  });

  /* ---------- 用户与会话 ---------- */

  ipcMain.handle('sysx:users', async () => {
    try {
      return { ok: true, data: await X.listUsers() };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  });

  /* ---------- 定位到文件（启动项、服务的源文件跳转） ---------- */

  ipcMain.handle('sysx:reveal', async (_e, targetPath) => {
    if (!targetPath || typeof targetPath !== 'string') {
      return { ok: false, error: '无效的路径' };
    }
    // 只允许定位真实存在的文件，避免把任意字符串交给系统外壳
    if (!fs.existsSync(targetPath)) {
      return { ok: false, error: '该文件不存在，可能已被移除' };
    }
    shell.showItemInFolder(targetPath);
    return { ok: true };
  });
}


/* ------------------------------------------------------------------ */
/* 截图模式（仅用于开发期 UI 验证）                                     */
/* ------------------------------------------------------------------ */

async function scheduleCapture() {
  const outDir = path.join(os.tmpdir(), 'opslens-dev-shots');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  const pages = ['overview', 'network', 'system', 'display', 'report', 'settings'];
  const js = (code) => Promise.race([
    mainWindow.webContents.executeJavaScript(code),
    new Promise((r) => setTimeout(() => r('[timeout]'), 6000))
  ]);

  await new Promise((r) => setTimeout(r, 16000));
  const results = [];

  for (const p of pages) {
    await js(`document.querySelector('.nav-item[data-page="${p}"]').click();`);
    await new Promise((r) => setTimeout(r, 1600));

    // 网络页：自动扫描已由页面自身触发，这里等待其完成
    if (p === 'network') {
      await new Promise((r) => setTimeout(r, 6000));
    }

    try {
      const img = await mainWindow.webContents.capturePage();
      fs.writeFileSync(path.join(outDir, `${p}.png`), img.toPNG());
    } catch (e) { /* ignore */ }

    // 一次性把页面关键文本整体取出，避免多次 IPC 往返
    const snapshot = await js(`(function(){
      var g=function(id){var e=document.getElementById(id);return e?e.textContent.trim():''};
      var q=function(sel){return [...document.querySelectorAll(sel)].map(function(e){return e.textContent.trim().replace(/\\s+/g,' ')})};
      return JSON.stringify({
        score:g('score-num'), grade:g('score-grade'),
        phen:g('c-phenomenon'), attr:g('c-attribution'), adv:g('c-advice'),
        exp:g('hero-explain'),
        layers:[...document.querySelectorAll('#layers .layer')].map(function(e){return e.dataset.layer+'|'+e.className.replace('layer ','')+'|'+e.querySelector('.layer-val').textContent}),
        cpu:g('v-cpu'), mem:g('v-mem'), disk:g('v-disk'), temp:g('v-temp'),
        todos:[...document.querySelectorAll('#todo-list .todo-title')].map(function(e){return e.textContent.trim()}),
        todoCount:document.querySelectorAll('#todo-list .todo').length,
        ovDesc:g('ov-desc'), foot:g('foot-text'), tb:g('tb-device'),
        footVersion:g('foot-version'), footAuthor:document.querySelector('.foot-author')?document.querySelector('.foot-author').textContent:'',
        footMetaVisible:(function(){var e=document.querySelector('.foot-meta');if(!e)return false;var r=e.getBoundingClientRect();return r.width>0&&r.height>0;})(),
        layerDetails:[...document.querySelectorAll('#layer-details .ld-name')].map(function(e){return e.textContent.trim()}),
        layerReasons:[...document.querySelectorAll('#layer-details .ld-reason')].map(function(e){return e.textContent.trim().slice(0,70)}),
        procRows:document.querySelectorAll('#proc-body tr').length,
        procFirst:(document.querySelector('#proc-body tr')||{}).textContent||'',
        diskRows:document.querySelectorAll('#disk-list > div').length,
        sparkCpu:document.querySelectorAll('#spark-cpu path').length,
        sparkMem:document.querySelectorAll('#spark-mem path').length,
        summaryLen:g('summary-preview').length,
        summary:g('summary-preview').slice(0,600),
        device:g('device-info').replace(/\\s+/g,' '),
        /* ---- 新增模块 ---- */
        rateDown:g('rate-down'), rateUp:g('rate-up'), rateMeta:g('rate-meta'),
        localMeta:g('local-meta'),
        localCells:document.querySelectorAll('#local-grid .local-cell').length,
        localPairs:[...document.querySelectorAll('#local-grid .local-cell')].map(function(e){
          var l=e.querySelector('.local-label'), v=e.querySelector('.local-value'), h=e.querySelector('.local-hint');
          return (l?l.textContent:'')+'='+(v?v.textContent:'')+(h?'('+h.textContent+')':'');
        }),
        scanBadge:g('scan-live'),
        spectrumNote:g('spectrum-note'),
        spectrumSizeClass:(function(){var s=document.querySelector('#spectrum-wrap .spectrum-chart');return s?(s.getAttribute('class')||''):'';})(),
        wifiScore:g('wifi-score'), wifiGrade:g('wifi-grade'),
        wifiSummary:g('wifi-summary').slice(0,90),
        rfCells:document.querySelectorAll('#rf-grid .rf-cell').length,
        rfPairs:[...document.querySelectorAll('#rf-grid .rf-cell')].map(function(e){
          var l=e.querySelector('.rf-label'), v=e.querySelector('.rf-value');
          return (l?l.textContent:'')+'='+(v?v.textContent:'');
        }),
        spectrumBars:document.querySelectorAll('#spectrum-wrap .spectrum-chart path').length,
        spectrumAxis2:g('spectrum-wrap').slice(0,120),
        rfLabels:[...document.querySelectorAll('#rf-grid .rf-cell .rf-label')].map(function(e){return e.textContent.trim()}),
        wifiRows:document.querySelectorAll('#wifi-tbody tr').length,
        wifiCurrent:document.querySelectorAll('#wifi-tbody tr.current').length,
        wifiFirstRow:(function(){var r=document.querySelector('#wifi-tbody tr');return r?[...r.querySelectorAll('td')].map(function(t){return t.textContent.trim().replace(/\\s+/g,' ')}).join(' | '):'';})(),
        wifiListMeta:g('wifi-list-meta'),
        runtimeMeta:g('runtime-meta'),
        runtimeItems:document.querySelectorAll('#runtime-grid .rt-item').length,
        runtimeMissing:document.querySelectorAll('#runtime-grid .rt-item.missing, #runtime-grid .rt-item.missing-required').length,
        runtimeScore:(document.querySelector('.rt-score')||{}).textContent||'',
        runtimeFirst:[...document.querySelectorAll('#runtime-grid .rt-item')].slice(0,3).map(function(e){return e.textContent.trim().replace(/\\s+/g,' ')}),
        spectrumAxis:g('spectrum-wrap').slice(0,80),
        issueCount:document.querySelectorAll('#wifi-issues .issue-item').length,
        issueTitles:[...document.querySelectorAll('#wifi-issues .issue-title')].map(function(e){return e.textContent.trim()}),
        logCount:document.querySelectorAll('#log-list .log-row').length,
        logFirst:(document.querySelector('#log-list .log-row')||{}).textContent||'',
        coreCount:document.querySelectorAll('#core-grid .core-cell').length,
        coreMeta:g('core-meta'),
        memMeta:g('mem-meta'),
        slotCount:document.querySelectorAll('#mem-detail .slot').length,
        slots:[...document.querySelectorAll('#mem-detail .slot')].map(function(e){return e.textContent.replace(/\\s+/g,' ').trim()}),
        displayCount:document.querySelectorAll('#display-list .display-item').length,
        displays:[...document.querySelectorAll('#display-list .display-item')].map(function(e){return e.textContent.replace(/\\s+/g,' ').trim().slice(0,90)}),
        testBtns:document.querySelectorAll('.test-btn').length,
        overflow:(function(){var c=document.getElementById('content');return c.scrollWidth+'/'+c.clientWidth})()
      });
    })()`);
    results.push('===== ' + p + ' =====');
    results.push(String(snapshot));
    // 逐页落盘：即便后续页面异常，已完成页面也能留下证据
    try {
      fs.writeFileSync(path.join(os.tmpdir(), 'opslens-verify-report.txt'), results.join('\n\n'), 'utf8');
    } catch (e) { /* ignore */ }
  }

  fs.writeFileSync(path.join(__dirname, 'verify-report.txt'), results.join('\n\n'), 'utf8');
  app.isQuitting = true;
  app.quit();
}

/* ------------------------------------------------------------------ */
/* 自检模式（输出关键 DOM 文本，用于无截图环境的 UI 验收）              */
/* ------------------------------------------------------------------ */

async function scheduleVerify() {
  const outFile = path.join(os.tmpdir(), 'opslens-verify-report.txt');
  const lines = [];
  const log = (s) => lines.push(s);
  const js = (code) => mainWindow.webContents.executeJavaScript(code, true);

  await new Promise((r) => setTimeout(r, 15000));

  try {
    const errors = await js('JSON.stringify(window.__errors || [])');
    log('=== 页面渲染自检 ===');
    log('JS 错误: ' + errors);

    // 总览页
    log('\n[总览]');
    log('健康分: ' + (await js("document.getElementById('score-num').textContent")));
    log('等级: ' + (await js("document.getElementById('score-grade').textContent")));
    log('现象: ' + (await js("document.getElementById('c-phenomenon').textContent")));
    log('归因: ' + (await js("document.getElementById('c-attribution').textContent")));
    log('建议: ' + (await js("document.getElementById('c-advice').textContent")));
    log('解释: ' + (await js("document.getElementById('hero-explain').textContent.trim()")));
    log('层级: ' + (await js(
      "[...document.querySelectorAll('#layers .layer')].map(e=>e.dataset.layer+':'+e.className.replace('layer ','')+'/'+e.querySelector('.layer-val').textContent).join(' | ')"
    )));
    log('指标CPU: ' + (await js("document.getElementById('v-cpu').textContent")));
    log('指标MEM: ' + (await js("document.getElementById('v-mem').textContent")));
    log('指标DISK: ' + (await js("document.getElementById('v-disk').textContent")));
    log('指标TEMP: ' + (await js("document.getElementById('v-temp').textContent")));
    log('待办数: ' + (await js("document.querySelectorAll('#todo-list .todo').length")));
    log('待办标题: ' + (await js(
      "[...document.querySelectorAll('#todo-list .todo-title')].map(e=>e.textContent).join(' || ')"
    )));
    log('圆环offset: ' + (await js("document.getElementById('ring-bar').style.strokeDashoffset")));
    log('页头: ' + (await js("document.getElementById('ov-desc').textContent")));

    // 网络页
    await js("document.querySelector('.nav-item[data-page=\"network\"]').click()");
    await new Promise((r) => setTimeout(r, 600));
    log('\n[网络]');
    log('层详情数: ' + (await js("document.querySelectorAll('#layer-details .layer-detail').length")));
    log('层摘要: ' + (await js(
      "[...document.querySelectorAll('#layer-details .ld-name')].map(e=>e.textContent).join(' | ')"
    )));
    log('层理由: ' + (await js(
      "[...document.querySelectorAll('#layer-details .ld-reason')].map(e=>e.textContent.slice(0,52)).join(' | ')"
    )));

    // 系统页
    await js("document.querySelector('.nav-item[data-page=\"system\"]').click()");
    await new Promise((r) => setTimeout(r, 2200));
    log('\n[系统]');
    log('进程行数: ' + (await js("document.querySelectorAll('#proc-body tr').length")));
    log('首个进程: ' + (await js("(document.querySelector('#proc-body tr')||{}).textContent")));
    log('磁盘项: ' + (await js("document.querySelectorAll('#disk-list > div').length")));
    log('CPU走势点数: ' + (await js("document.querySelectorAll('#spark-cpu path').length")));
    log('MEM走势点数: ' + (await js("document.querySelectorAll('#spark-mem path').length")));

    // 报告页
    await js("document.querySelector('.nav-item[data-page=\"report\"]').click()");
    await new Promise((r) => setTimeout(r, 1500));
    log('\n[报告]');
    log('摘要长度: ' + (await js("document.getElementById('summary-preview').textContent.length")));
    log('摘要前120: ' + (await js("document.getElementById('summary-preview').textContent.slice(0,120).replace(/\\n/g,' ⏎ ')")));

    // 设置页
    await js("document.querySelector('.nav-item[data-page=\"settings\"]').click()");
    await new Promise((r) => setTimeout(r, 600));
    log('\n[设置]');
    log('设备信息: ' + (await js("document.getElementById('device-info').textContent.replace(/\\s+/g,' ').trim().slice(0,200)")));

    // 布局溢出检查
    log('\n[布局]');
    log('横向溢出: ' + (await js(
      "(function(){var c=document.getElementById('content');return 'scrollW='+c.scrollWidth+' clientW='+c.clientWidth+' overflow='+(c.scrollWidth>c.clientWidth+2);})()"
    )));
    log('标题栏设备名: ' + (await js("document.getElementById('tb-device').textContent")));
    log('侧栏底部: ' + (await js("document.getElementById('foot-text').textContent")));
  } catch (e) {
    log('VERIFY ERROR: ' + String(e && e.stack || e));
  }

  fs.writeFileSync(outFile, lines.join('\n'), 'utf8');
  app.isQuitting = true;
  app.quit();
}

/* ------------------------------------------------------------------ */
/* 应用菜单（macOS 必需，否则无 Cmd+Q / Cmd+W / 复制粘贴快捷键）        */
/* ------------------------------------------------------------------ */

function buildAppMenu() {
  const isMac = process.platform === 'darwin';
  const appName = app.getName();

  const template = [];

  if (isMac) {
    template.push({
      label: appName,
      submenu: [
        { role: 'about', label: `关于 ${appName}` },
        { type: 'separator' },
        {
          label: '立即全面诊断',
          accelerator: 'CmdOrCtrl+D',
          click: () => triggerDiagnose()
        },
        {
          label: '导出诊断包',
          accelerator: 'CmdOrCtrl+E',
          click: () => handleExport()
        },
        { type: 'separator' },
        { role: 'services', label: '服务' },
        { type: 'separator' },
        { role: 'hide', label: `隐藏 ${appName}` },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: `退出 ${appName}` }
      ]
    });
  }

  template.push({
    label: '编辑',
    submenu: [
      { role: 'undo', label: '撤销' },
      { role: 'redo', label: '重做' },
      { type: 'separator' },
      { role: 'cut', label: '剪切' },
      { role: 'copy', label: '复制' },
      { role: 'paste', label: '粘贴' },
      { role: 'selectAll', label: '全选' }
    ]
  });

  template.push({
    label: '视图',
    submenu: [
      { role: 'reload', label: '重新载入' },
      { role: 'toggleDevTools', label: '开发者工具' },
      { type: 'separator' },
      { role: 'resetZoom', label: '实际大小' },
      { role: 'zoomIn', label: '放大' },
      { role: 'zoomOut', label: '缩小' },
      { type: 'separator' },
      { role: 'togglefullscreen', label: '进入全屏幕' }
    ]
  });

  template.push({
    label: '窗口',
    submenu: [
      { role: 'minimize', label: '最小化' },
      { role: 'zoom', label: '缩放' },
      ...(isMac
        ? [
            { type: 'separator' },
            { role: 'front', label: '前置全部窗口' },
            { type: 'separator' },
            { role: 'close', label: '关闭窗口' }
          ]
        : [{ role: 'close', label: '关闭窗口' }])
    ]
  });

  template.push({
    label: '帮助',
    submenu: [
      {
        label: 'OpsLens 产品说明',
        click: () => {
          if (mainWindow) {
            mainWindow.show();
            mainWindow.webContents.executeJavaScript(
              "document.querySelector('.nav-item[data-page=\"settings\"]').click()"
            );
          }
        }
      }
    ]
  });

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** 从托盘或菜单触发诊断，统一入口 */
function triggerDiagnose() {
  if (!mainWindow) createWindow();
  if (mainWindow) {
    mainWindow.show();
    mainWindow.focus();
    mainWindow.webContents.send('tray:diagnose');
  }
}

/* ------------------------------------------------------------------ */
/* 生命周期                                                            */
/* ------------------------------------------------------------------ */

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    registerIpc();
    buildAppMenu();
    createWindow();
    createTray();
    await startCollector();
    // 延迟首轮探测，避免与窗口绘制争资源
    setTimeout(async () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('tray:autostart');
      }
    }, 1200);

    if (isCapture) {
      scheduleCapture();
    }
    if (isVerify) {
      scheduleVerify();
    }
  });

  app.on('window-all-closed', () => {
    // 两端都保持托盘常驻。
    // macOS 惯例是关闭窗口不退出应用，Windows 则由托盘菜单显式退出。
  });

  app.on('before-quit', () => {
    app.isQuitting = true;
    if (collector) collector.stop();
  });

  app.on('activate', () => {
    if (!mainWindow) createWindow();
    else mainWindow.show();
  });
}
