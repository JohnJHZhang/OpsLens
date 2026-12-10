'use strict';
/**
 * OpsLens 系统扩展检查器
 *
 * 覆盖四类「工程师常被问到但 OpsLens 原本答不上来」的问题：
 *   1) 启动项  —— 开机自动跑的东西有哪些，来自哪里
 *   2) 系统服务 —— launchd / Windows 服务状态是否异常
 *   3) 存储检查 —— 宗卷级别的介质类型、读写速率、SMART 健康
 *   4) 用户会话 —— 本机有哪些账号、谁在登录、是否管理员
 *
 * 全部为只读诊断。启动项与服务不提供「一键禁用」——
 * 这类动作的副作用（系统不稳定、安全软件失效）远超诊断工具应有的权限边界，
 * 因此只做定位与跳转，把处置权交还用户和管理员。
 *
 * 平台差异仍收敛在本文件，业务层不出现裸平台判断。
 */

const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const P = require('./platform');

const isMac = P.isMac;
const isWin = P.isWin;

function execText(file, args, timeout = 12000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const finish = (err, stdout, stderr) => done({
      ok: !err,
      text: P.decodeOutput(stdout, P.platform) || '',
      stderr: P.decodeOutput(stderr, P.platform) || '',
      message: err ? (err.message || String(err)) : ''
    });
    try {
      execFile(file, args, { timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer' }, finish);
    } catch (e) {
      done({ ok: false, text: '', stderr: e.message || String(e), message: e.message || String(e) });
    }
  });
}

/* ==================== 1. 启动项 ==================== */

/** 启动项来源类型 */
const STARTUP_KINDS = {
  LOGIN_ITEM: '登录项',
  LAUNCH_AGENT: '用户代理',
  LAUNCH_DAEMON: '系统守护',
  RUN_KEY: '注册表启动',
  STARTUP_FOLDER: '启动文件夹',
  SCHEDULED: '计划任务'
};

/**
 * macOS 启动项枚举
 * 三个来源：用户 LaunchAgents、系统 LaunchAgents/Daemons、登录项（loginwindow）
 * 只读解析 plist，不调用任何修改接口。
 */
async function listStartupMac() {
  const items = [];
  const home = os.homedir();

  // 1) launchd 目录扫描：用户级与系统级分别标注
  const dirs = [
    { dir: path.join(home, 'Library/LaunchAgents'), kind: STARTUP_KINDS.LAUNCH_AGENT, scope: '当前用户' },
    { dir: '/Library/LaunchAgents', kind: STARTUP_KINDS.LAUNCH_AGENT, scope: '所有用户' },
    { dir: '/Library/LaunchDaemons', kind: STARTUP_KINDS.LAUNCH_DAEMON, scope: '系统级' }
  ];

  for (const conf of dirs) {
    let names = [];
    try {
      names = fs.readdirSync(conf.dir).filter((f) => f.endsWith('.plist'));
    } catch (e) {
      // 目录不存在或无权限读取，跳过而非报错
      continue;
    }
    for (const name of names) {
      const full = path.join(conf.dir, name);
      const meta = readPlistMeta(full);
      items.push({
        id: full,
        name: meta.label || name.replace(/\.plist$/, ''),
        kind: conf.kind,
        scope: conf.scope,
        path: full,
        program: meta.program,
        runAtLoad: meta.runAtLoad,
        enabled: meta.disabled === true ? false : true,
        note: meta.disabled === true ? '已被标记为禁用' : null
      });
    }
  }

  // 2) 登录项：用 osascript 读取，失败则跳过（不影响其它来源）
  const loginRes = await execText('osascript', ['-e', 'tell application "System Events" to get the name of every login item'], 8000);
  if (loginRes.ok && loginRes.text.trim()) {
    const names = loginRes.text.split(',').map((s) => s.trim()).filter(Boolean);
    for (const n of names) {
      items.push({
        id: `login:${n}`,
        name: n,
        kind: STARTUP_KINDS.LOGIN_ITEM,
        scope: '当前用户',
        path: null,
        program: null,
        runAtLoad: true,
        enabled: true,
        note: '登录时自动打开'
      });
    }
  }

  return items;
}

/** 读取 plist 的关键字段（用 plutil 转 JSON，避免自写解析器） */
function readPlistMeta(file) {
  try {
    const { execFileSync } = require('child_process');
    const raw = execFileSync('plutil', ['-convert', 'json', '-o', '-', file], {
      encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore']
    });
    const obj = JSON.parse(raw);
    let program = obj.Program || null;
    if (!program && Array.isArray(obj.ProgramArguments) && obj.ProgramArguments.length) {
      program = obj.ProgramArguments[0];
    }
    return {
      label: obj.Label || null,
      program,
      runAtLoad: obj.RunAtLoad === true,
      disabled: obj.Disabled === true
    };
  } catch (e) {
    return { label: null, program: null, runAtLoad: null, disabled: null };
  }
}

/** Windows 启动项：注册表 Run 键 + 启动文件夹 */
async function listStartupWin() {
  const items = [];
  const keys = [
    { key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', scope: '当前用户', kind: STARTUP_KINDS.RUN_KEY },
    { key: 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', scope: '所有用户', kind: STARTUP_KINDS.RUN_KEY }
  ];
  for (const k of keys) {
    const r = await execText('reg', ['query', k.key], 8000);
    if (!r.ok) continue;
    for (const line of r.text.split('\n')) {
      const t = line.trim();
      if (!t || /^HKEY_/i.test(t)) continue;
      const m = t.match(/^(\S+)\s+REG_\w+\s+(.+)$/);
      if (!m) continue;
      items.push({
        id: `${k.key}\\${m[1]}`,
        name: m[1],
        kind: k.kind,
        scope: k.scope,
        path: m[2].replace(/^"|"$/g, ''),
        program: m[2].replace(/^"|"$/g, ''),
        runAtLoad: true,
        enabled: true,
        note: null
      });
    }
  }

  // 启动文件夹
  const folders = [
    path.join(os.homedir(), 'AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup'),
    'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\StartUp'
  ];
  for (const dir of folders) {
    try {
      for (const f of fs.readdirSync(dir)) {
        if (f.startsWith('.')) continue;
        items.push({
          id: path.join(dir, f),
          name: f,
          kind: STARTUP_KINDS.STARTUP_FOLDER,
          scope: dir.includes('ProgramData') ? '所有用户' : '当前用户',
          path: path.join(dir, f),
          program: null,
          runAtLoad: true,
          enabled: true,
          note: null
        });
      }
    } catch (e) {
      /* 目录不存在则跳过 */
    }
  }

  return items;
}

/**
 * 启动项汇总
 * 排序规则：系统级优先于用户级 —— 系统级出问题的面更大，应排在前面被看到。
 */
async function listStartup() {
  const items = isMac ? await listStartupMac() : (isWin ? await listStartupWin() : []);
  const scopeWeight = { 系统级: 0, 所有用户: 1, 当前用户: 2 };
  items.sort((a, b) => (scopeWeight[a.scope] ?? 3) - (scopeWeight[b.scope] ?? 3));

  const byKind = {};
  for (const item of items) {
    byKind[item.kind] = (byKind[item.kind] || 0) + 1;
  }
  return {
    total: items.length,
    items,
    byKind,
    note: isMac
      ? '仅列出配置项，不代表全部已加载。标为「系统守护」的项多为系统组件，不建议改动。'
      : '注册表启动项与启动文件夹内容，只读展示。'
  };
}

/* ==================== 2. 系统服务 ==================== */

/**
 * macOS 服务状态
 * launchctl list 输出三列：PID / 上次退出码 / 标签
 * PID 为 "-" 表示未运行；退出码非 0 说明上次异常退出，这是最有价值的诊断信号。
 */
function parseLaunchctlList(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t || /^PID\s/.test(t)) continue;
    const cols = t.split(/\s+/);
    if (cols.length < 3) continue;
    const pidRaw = cols[0];
    const codeRaw = cols[1];
    const label = cols.slice(2).join(' ');
    const pid = pidRaw === '-' ? null : Number(pidRaw);
    const lastExit = codeRaw === '-' ? null : Number(codeRaw);
    out.push({
      label,
      pid: Number.isFinite(pid) ? pid : null,
      running: Number.isFinite(pid),
      lastExitCode: Number.isFinite(lastExit) ? lastExit : null,
      abnormal: Number.isFinite(lastExit) && lastExit !== 0
    });
  }
  return out;
}

async function listServicesMac() {
  const r = await execText('launchctl', ['list'], 12000);
  const all = parseLaunchctlList(r.text);
  // 读不到时明确回报失败，不返回一个「0 个服务」的假结果
  const failed = !r.ok && all.length === 0;
  const abnormal = all.filter((s) => s.abnormal);
  return {
    total: all.length,
    running: all.filter((s) => s.running).length,
    abnormal,
    services: all
      .slice()
      .sort((a, b) => Number(b.abnormal) - Number(a.abnormal) || a.label.localeCompare(b.label)),
    available: !failed,
    unavailableReason: failed
      ? '无法读取服务列表：' + (r.stderr || r.message || '系统调用被拒绝')
      : null,
    note: failed ? '无法读取服务列表，可能是系统权限限制或命令不可用' : null,
    abnormalCount: abnormal.length
  };
}

/** Windows 服务：sc query 输出解析 */
function parseScQuery(text) {
  const out = [];
  const blocks = String(text || '').split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const nameM = block.match(/SERVICE_NAME:\s*(\S+)/);
    const stateM = block.match(/STATE\s*:\s*\d+\s+(\w+)/);
    const dispM = block.match(/DISPLAY_NAME:\s*(.+)/);
    if (!nameM) continue;
    const state = stateM ? stateM[1] : 'UNKNOWN';
    out.push({
      label: nameM[1],
      displayName: dispM ? dispM[1].trim() : nameM[1],
      state,
      running: state === 'RUNNING',
      abnormal: state === 'STOP_PENDING' || state === 'PAUSED',
      lastExitCode: null
    });
  }
  return out;
}

async function listServicesWin() {
  const r = await execText('sc', ['query', 'type=', 'service', 'state=', 'all'], 15000);
  const all = parseScQuery(r.text);
  return {
    total: all.length,
    running: all.filter((s) => s.running).length,
    abnormal: all.filter((s) => s.abnormal),
    services: all.slice().sort((a, b) => Number(b.abnormal) - Number(a.abnormal) || a.label.localeCompare(b.label)),
    available: r.ok,
    note: r.ok ? null : '无法读取服务列表，可能需要管理员权限',
    abnormalCount: all.filter((s) => s.abnormal).length
  };
}

async function listServices() {
  if (isMac) return listServicesMac();
  if (isWin) return listServicesWin();
  return { total: 0, running: 0, abnormal: [], services: [], available: false, note: '当前平台不支持', abnormalCount: 0 };
}

/* ==================== 3. 存储检查器 ==================== */

/**
 * 宗卷级别信息
 * 与现有磁盘模块的区别：现有模块看「哪个分区快满了」，
 * 这里看「这块盘是什么介质、有多快、健康度如何」——回答的是「该不该换盘」。
 *
 * APFS 陷阱：df 报告的 Size/Avail 是【整个容器】的共享容量，不是该宗卷独占。
 * 因此同一容器下的多个宗卷会显示完全相同的容量与剩余，
 * 直接展示会让人以为「每个宗卷都有 926 GB」，严重误导。
 * 这里识别出这种情况并给出正确的容器级说明。
 */
async function inspectStorage() {
  const si = require('systeminformation');
  const out = { volumes: [], physical: [], note: null, apfsContainerNote: null };

  // 1) 宗卷（挂载点级别）
  let rawVolumes = [];
  try {
    const fsSize = await si.fsSize();
    rawVolumes = fsSize || [];
  } catch (e) {
    out.note = '无法读取宗卷信息';
  }

  // APFS 识别：若多个宗卷的 size 完全相同，几乎可以确定是共享容器
  const sizeCount = new Map();
  for (const v of rawVolumes) {
    if (!v.size) continue;
    sizeCount.set(v.size, (sizeCount.get(v.size) || 0) + 1);
  }

  out.volumes = rawVolumes.map((v) => {
    const shared = v.size && (sizeCount.get(v.size) || 0) > 1;
    return {
      fs: v.fs,
      mount: v.mount,
      type: v.type,
      size: v.size,
      used: v.used,
      available: v.available,
      usePercent: typeof v.use === 'number' ? Math.round(v.use) : null,
      // sharedCapacity 为 true 表示这是 APFS 容器共享容量，
      // 界面必须据此换一种说法，不能报「该宗卷有这么多空间」
      sharedCapacity: !!shared
    };
  });

  if (isMac && out.volumes.some((v) => v.sharedCapacity)) {
    out.apfsContainerNote =
      'APFS 容器内的宗卷共享同一空间池，各宗卷显示的容量与剩余是容器总量而非独占值';
  }

  // 2) 物理磁盘（介质类型、SMART）
  try {
    const disks = await si.diskLayout();
    out.physical = (disks || []).map((d) => ({
      device: d.device,
      name: (d.name || '').trim(),
      type: d.type || '未知',
      vendor: d.vendor || null,
      size: d.size,
      interfaceType: d.interfaceType || null,
      smartStatus: d.smartStatus || '未知',
      serial: d.serialNum || null,
      firmware: d.firmwareRevision || null
    }));
  } catch (e) {
    out.note = out.note || '无法读取物理磁盘信息';
  }

  // 3) 读写速率（macOS 用 iostat 取一次瞬时快照）
  if (isMac) {
    const r = await execText('iostat', ['-d', '-c', '2', '-w', '1'], 6000);
    if (r.ok && r.text.trim()) {
      const speed = parseIostat(r.text);
      if (speed) out.ioSpeed = speed;
    }
  }

  return out;
}

/**
 * iostat 输出解析
 *
 * 真实输出是「多设备并排」的表格，列数远超 4：
 *               disk0               disk3
 *     KB/t  tps  MB/s     KB/t  tps  MB/s
 *    18.42   12  0.21    32.10   45  1.41
 * 表头行给出设备名顺序，每个设备占 3 列（KB/t、tps、MB/s）。
 * 首次采样是自开机以来的累计均值，第二次才是瞬时速率，因此取最后一个数据行。
 */
function parseIostat(text) {
  const lines = String(text || '').split('\n').filter((l) => l.trim());
  if (lines.length < 2) return null;

  // 表头行：只含设备名，形如 "   disk0    disk3"
  let devices = [];
  for (const line of lines) {
    const tokens = line.trim().split(/\s+/);
    if (tokens.length > 0 && tokens.every((tk) => /^disk\d+$/.test(tk))) {
      devices = tokens;
      break;
    }
  }
  if (!devices.length) return null;

  // 数据行：纯数字列，取最后一行（瞬时值）
  let lastRow = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cols = lines[i].trim().split(/\s+/);
    if (cols.length >= devices.length * 3 && cols.every((c) => /^-?[\d.]+$/.test(c))) {
      lastRow = cols.map(Number);
      break;
    }
  }
  if (!lastRow) return null;

  // 逐设备取后三列（MB/s 是该设备最右一列）
  const perDevice = devices.map((name, idx) => {
    const base = idx * 3;
    return {
      device: name,
      kbPerTransfer: Number.isFinite(lastRow[base]) ? lastRow[base] : null,
      tps: Number.isFinite(lastRow[base + 1]) ? lastRow[base + 1] : null,
      mbPerSec: Number.isFinite(lastRow[base + 2]) ? lastRow[base + 2] : null
    };
  });

  // 汇总成单一读数：取吞吐最高的设备代表整机磁盘活动
  const busiest = perDevice.reduce((a, b) => ((a.mbPerSec || 0) >= (b.mbPerSec || 0) ? a : b));
  return Object.assign({}, busiest, { perDevice });
}

/* ==================== 4. 用户与登录会话 ==================== */

/**
 * 用户账户枚举
 * macOS 用 dscl 读 /Users 下的真实账户，排除系统伪账户
 * Windows 用 net user
 */
async function listUsers() {
  if (isMac) {
    const namesRes = await execText('dscl', ['.', '-list', '/Users'], 8000);
    const names = namesRes.text.split('\n').map((s) => s.trim()).filter(Boolean)
      .filter((n) => !/^(_|daemon|nobody|root$)/.test(n) && n !== 'Shared' && n !== '.localized');

    const users = [];
    for (const name of names.slice(0, 20)) {
      const [uidR, shellR, gidR] = await Promise.all([
        execText('dscl', ['.', '-read', `/Users/${name}`, 'UniqueID'], 4000),
        execText('dscl', ['.', '-read', `/Users/${name}`, 'UserShell'], 4000),
        execText('dscl', ['.', '-read', `/Users/${name}`, 'PrimaryGroupID'], 4000)
      ]);
      const uid = Number((uidR.text.match(/UniqueID:\s*(\d+)/) || [])[1]) || null;
      const shell = ((shellR.text.match(/UserShell:\s*(\S+)/) || [])[1]) || null;
      const gid = Number((gidR.text.match(/PrimaryGroupID:\s*(\d+)/) || [])[1]) || null;
      // macOS 管理员判定：属于 group 80 (admin) 或 uid 为 0
      const isAdmin = uid === 0 ? true : await checkAdminMembership(name);
      users.push({
        name,
        uid,
        gid,
        shell,
        isAdmin,
        note: shell && /false|nologin/i.test(shell) ? '无登录 shell（服务账户）' : null
      });
    }

    // 当前登录会话
    const whoRes = await execText('who', [], 5000);
    const sessions = [];
    for (const line of whoRes.text.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      const cols = t.split(/\s+/);
      sessions.push({
        user: cols[0],
        terminal: cols[1] || null,
        loginAt: cols.slice(2, 5).join(' ') || null,
        host: cols[cols.length - 1] && cols[cols.length - 1].startsWith('(') ? cols[cols.length - 1] : null
      });
    }

    return { users, sessions, currentUser: os.userInfo().username, platform: 'macOS' };
  }

  if (isWin) {
    const r = await execText('net', ['user'], 10000);
    const names = [];
    let inList = false;
    for (const line of r.text.split('\n')) {
      const t = line.trim();
      if (/-{5,}/.test(t)) { inList = true; continue; }
      if (!inList) continue;
      if (/^The command completed/i.test(t) || !t) break;
      for (const n of t.split(/\s+/)) if (n) names.push(n);
    }
    const users = names.map((n) => ({ name: n, uid: null, gid: null, shell: null, isAdmin: null, note: null }));
    return {
      users,
      sessions: [],
      currentUser: os.userInfo().username,
      platform: 'Windows',
      note: 'Windows 下管理员身份需逐账户查询，此处未展开'
    };
  }

  return { users: [], sessions: [], currentUser: os.userInfo().username, platform: P.platform, note: '当前平台不支持' };
}

/** 判断用户是否在 admin 组（macOS dscl 读 GroupMembership） */
async function checkAdminMembership(name) {
  const r = await execText('dscl', ['.', '-read', '/Groups/admin', 'GroupMembership'], 4000);
  if (!r.ok) return false;
  return new RegExp(`(^|\\s)${name}(\\s|$)`).test(r.text.replace(/GroupMembership:\s*/, ''));
}

module.exports = {
  STARTUP_KINDS,
  listStartup,
  listServices,
  inspectStorage,
  listUsers,
  parseLaunchctlList,
  parseScQuery,
  parseIostat
};
