'use strict';
/**
 * OpsLens 进程检查器
 *
 * 定位：回答「到底哪个进程在吃资源，以及能不能处置它」。
 * 与 collector.js 的区别：collector 只提供 TOP 列表用于图表，本模块提供
 * 全量可检索列表 + 单进程深度详情 + 受控的管理动作。
 *
 * 设计底线（与产品「诊断只读、处置受控」一致）：
 *   1) 枚举与详情完全只读，不需要任何权限提升
 *   2) 任何终止/挂起动作必须由用户显式确认，且默认不提供批量操作
 *   3) 系统关键进程（PID 1、内核进程、自身进程）拒绝操作，并说明原因
 *   4) 权限不足时返回可执行的替代路径，而不是笼统的「失败」
 *
 * 平台差异全部收敛在本文件：
 *   macOS  → ps / lsof / kill / renice
 *   Windows→ tasklist / netstat / taskkill / wmic
 */

const { execFile } = require('child_process');
const os = require('os');
const path = require('path');
const P = require('./platform');

const isMac = P.isMac;
const isWin = P.isWin;

/** 绝不允许操作的系统进程（按名称与 PID 双重匹配） */
const PROTECTED_NAMES = new Set([
  'kernel_task', 'launchd', 'System', 'WindowServer', 'loginwindow',
  'init', 'kthreadd', 'systemd', 'System Idle Process', 'Registry',
  'Memory Compression', 'smss.exe', 'csrss.exe', 'wininit.exe', 'services.exe',
  'lsass.exe', 'winlogon.exe', 'svchost.exe'
]);

/** 保护属性：这些进程被终止会立刻导致系统崩溃或当前会话退出 */
const PROTECTED_PIDS = new Set([0, 1]);

/** 进程管理动作 */
const ACTIONS = {
  TERMINATE: 'terminate',
  TERMINATE_TREE: 'terminateTree',
  SUSPEND: 'suspend',
  RESUME: 'resume',
  PRIORITY: 'priority'
};

/** 优先级档位，映射到各平台的 renice 增量 */
const PRIORITY_LEVELS = {
  high: { label: '高', delta: -5 },
  normal: { label: '普通', delta: 0 },
  low: { label: '低', delta: 5 }
};

function execText(file, args, timeout = 8000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const finish = (err, stdout, stderr) => {
      done({
        ok: !err,
        text: P.decodeOutput(stdout, P.platform) || '',
        stderr: P.decodeOutput(stderr, P.platform) || '',
        code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
        message: err ? (err.message || String(err)) : ''
      });
    };
    // execFile 在命令不存在或被策略拦截时会【同步抛出】，必须就地捕获，
    // 否则整个采集流程会中断，界面拿不到任何结果（降级而非报错）。
    try {
      execFile(file, args, { timeout, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer' }, finish);
    } catch (e) {
      done({ ok: false, text: '', stderr: e.message || String(e), code: -1, message: e.message || String(e) });
    }
  });
}

/**
 * 判断是否为受保护进程
 * 返回 null 表示可操作，否则返回不可操作的原因
 */
function guardTarget(pid, name) {
  if (pid === process.pid) {
    return '这是 OpsLens 自身进程，终止它等于关闭工具';
  }
  if (PROTECTED_PIDS.has(pid)) {
    return `PID ${pid} 是系统根进程，终止会导致系统立即崩溃`;
  }
  if (name && PROTECTED_NAMES.has(name)) {
    return `${name} 是系统关键进程，终止会影响整个系统`;
  }
  return null;
}

/* ---------------- 进程枚举 ---------------- */

/**
 * macOS：用 ps 一次性取全量进程
 * -axo 输出固定列，避免解析时受区域设置影响
 * 字段：pid / ppid / %cpu / %mem / rss(KB) / state / etime / user / comm
 */
function parsePsOutput(text) {
  const lines = String(text || '').split('\n');
  const out = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t || /^PID\s/.test(t)) continue;
    // comm 可能含空格，因此只切前 8 个字段，剩余整体作为命令
    const m = t.match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    const command = m[8].trim();
    // ps 的 comm 输出是完整路径，取 basename 作为显示名
    const base = command.split('/').filter(Boolean).pop() || command;
    out.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      cpu: Number(m[3]),
      mem: Number(m[4]),
      rss: Number(m[5]) * 1024,
      state: m[6],
      etime: m[7],
      command,
      name: base,
      user: null
    });
  }
  return out;
}

/** macOS：补充进程所属用户（ps -axo user 单独取，避免命令列解析歧义） */
function parsePsUserOutput(text) {
  const map = new Map();
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t || /^USER\s/.test(t)) continue;
    // 行首是用户名，行尾是 PID，trim 之后末尾没有空白，故不能用 \s 收尾
    const m = t.match(/^(\S+)\s+(\d+)$/);
    if (m) map.set(Number(m[2]), m[1]);
  }
  return map;
}

/** Windows：tasklist CSV 解析 */
function parseTasklistCsv(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t || /^"Image Name"/i.test(t)) continue;
    const cells = t.match(/"[^"]*"/g);
    if (!cells || cells.length < 5) continue;
    const clean = (s) => s.replace(/^"|"$/g, '').trim();
    const name = clean(cells[0]);
    const pid = Number(clean(cells[1]).replace(/[^\d]/g, ''));
    const memStr = clean(cells[4]).replace(/[^\d]/g, '');
    if (!pid) continue;
    out.push({
      pid,
      ppid: 0,
      cpu: 0,
      mem: 0,
      rss: Number(memStr) || 0,
      state: clean(cells[2]) || 'Unknown',
      etime: '—',
      command: name,
      name: name.replace(/\.exe$/i, ''),
      user: null
    });
  }
  return out;
}

/* ---------------- 能耗估算 ---------------- */

/**
 * 能量影响评分（0-100）
 *
 * 思路与 macOS 活动监视器的 Energy Impact 一致但不追求数值对齐：
 * 能耗主要由 CPU 占用驱动，内存驻留与进程类型（后台服务/前台应用）作为修正项。
 * 这不是实测功率，界面上必须标明「估算值」，不能伪装成仪表读数。
 */
function estimateEnergy(proc, totalCore) {
  const cores = totalCore || os.cpus().length || 1;
  // CPU 占用换算成「占整机算力」的百分比
  const cpuShare = (proc.cpu || 0) / cores;
  // 内存驻留按 1GB 折算 1 分，最多贡献 25 分
  const memScore = Math.min(25, (proc.rss || 0) / (1024 * 1024 * 1024) * 1);
  // 后台/空闲进程的能耗权重下调
  const stateFactor = proc.state && /^(S|I|T|U)$/i.test(proc.state) ? 0.55 : 1;
  const raw = (cpuShare * 3.2 + memScore) * stateFactor;
  return Math.round(Math.max(0, Math.min(100, raw)));
}

/* ---------------- 详情采集 ---------------- */

/**
 * 打开的文件与套接字（lsof）
 * 只取前 N 条并做类型归类，避免大进程拖慢界面
 */
async function listOpenResources(pid, limit = 40) {
  if (!isMac) {
    // Windows 用 netstat -ano 反查端口，文件句柄需 handle.exe（不随系统提供）
    const r = await execText('netstat', ['-ano'], 10000);
    if (!r.ok) return { files: [], sockets: [], note: 'netstat 不可用' };
    const sockets = [];
    for (const line of r.text.split('\n')) {
      const t = line.trim();
      if (!/TCP|UDP/i.test(t)) continue;
      const cols = t.split(/\s+/);
      if (cols[cols.length - 1] === String(pid)) {
        sockets.push({
          proto: cols[0],
          local: cols[1],
          remote: cols[2] || '*',
          state: cols[0].toUpperCase() === 'TCP' ? cols[3] : '—'
        });
      }
      if (sockets.length >= limit) break;
    }
    return { files: [], sockets, note: 'Windows 下文件句柄需额外工具，仅提供端口信息' };
  }

  const r = await execText('lsof', ['-nP', '-p', String(pid)], 12000);
  if (!r.ok && !r.text) return { files: [], sockets: [], note: 'lsof 需要权限或被系统限制' };

  const files = [];
  const sockets = [];
  for (const line of r.text.split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 9) continue;
    const type = cols[4];
    const name = cols.slice(8).join(' ');
    if (type === 'REG' || type === 'DIR') {
      if (files.length < limit) files.push({ type, name });
    } else if (type === 'IPv4' || type === 'IPv6') {
      if (sockets.length < limit) sockets.push({ proto: type, name });
    }
  }
  return { files, sockets, note: null };
}

/** 进程详情：命令行、父进程链、子进程、打开的资源 */
async function inspectProcess(pid) {
  const target = Number(pid);
  if (!Number.isFinite(target) || target <= 0) {
    return { ok: false, error: '无效的进程 ID' };
  }
  const procs = await listProcesses();
  const self = procs.find((p) => p.pid === target);
  if (!self) {
    return { ok: false, error: '该进程已退出，无法获取详情' };
  }

  // 父进程链：向上追溯，最多 12 级，防止异常数据导致死循环
  const chain = [];
  let cur = self;
  const seen = new Set([self.pid]);
  for (let i = 0; i < 12; i += 1) {
    const parent = procs.find((p) => p.pid === cur.ppid);
    if (!parent || seen.has(parent.pid)) break;
    seen.add(parent.pid);
    chain.push({ pid: parent.pid, name: parent.name });
    cur = parent;
  }

  // 直接子进程
  const children = procs
    .filter((p) => p.ppid === target)
    .map((p) => ({ pid: p.pid, name: p.name, cpu: p.cpu, mem: p.mem }));

  // 完整命令行（ps 的 comm 只是可执行路径，参数需另取）
  let commandLine = self.command;
  if (isMac) {
    const r = await execText('ps', ['-o', 'command=', '-p', String(target)], 5000);
    if (r.ok && r.text.trim()) commandLine = r.text.trim();
  }

  const resources = await listOpenResources(target);
  const guard = guardTarget(target, self.name);

  return {
    ok: true,
    process: Object.assign({}, self, { commandLine }),
    parentChain: chain,
    children,
    resources,
    protectedReason: guard,
    canOperate: !guard
  };
}

/* ---------------- 列表 ---------------- */

/**
 * 全量进程列表
 * @param {{sortBy?:string}} opts 排序字段：cpu / mem / energy / pid / name
 */
async function listProcesses(opts = {}) {
  const sortBy = opts.sortBy || 'cpu';

  if (isMac) {
    // 两次 ps 并行：一次拿指标，一次拿用户，避免单条命令列解析歧义
    const [metrics, users] = await Promise.all([
      execText('ps', ['-axo', 'pid=,ppid=,%cpu=,%mem=,rss=,state=,etime=,comm='], 12000),
      execText('ps', ['-axo', 'user=,pid='], 12000)
    ]);
    // 关键：命令失败必须向上传递，否则界面会显示「共 0 个进程」，
    // 把「没有权限读取」误报成「系统里没有进程」，这是会误导排查方向的错误。
    if (!metrics.ok && !metrics.text.trim()) {
      return {
        __error: 'unavailable',
        error: '无法读取进程列表：' + (metrics.stderr || metrics.message || '系统调用被拒绝'),
        list: []
      };
    }
    let list = parsePsOutput(metrics.text);
    if (!list.length && metrics.text.trim()) {
      return {
        __error: 'unparsed',
        error: '进程输出无法解析，可能是系统版本差异',
        list: []
      };
    }
    const userMap = parsePsUserOutput(users.text);
    list = list.map((p) => Object.assign(p, { user: userMap.get(p.pid) || null }));
    return finalize(list, sortBy);
  }

  if (isWin) {
    const r = await execText('tasklist', ['/fo', 'csv', '/nh'], 15000);
    if (!r.ok && !r.text.trim()) {
      return {
        __error: 'unavailable',
        error: '无法读取进程列表：' + (r.stderr || r.message || '系统调用被拒绝'),
        list: []
      };
    }
    let list = parseTasklistCsv(r.text);
    // Windows 的 tasklist 不含 CPU%，用 wmic 补一次（失败则留 0）
    const w = await execText('wmic', ['process', 'get', 'ProcessId,KernelModeTime,UserModeTime,WorkingSetSize', '/format:csv'], 15000);
    if (w.ok) {
      const cpuMap = parseWmicCpu(w.text);
      list = list.map((p) => Object.assign(p, { cpu: cpuMap.get(p.pid) || 0 }));
    }
    return finalize(list, sortBy);
  }

  // Linux 兜底
  const r = await execText('ps', ['-eo', 'pid=,ppid=,%cpu=,%mem=,rss=,stat=,etime=,comm=', '--no-headers'], 12000);
  if (!r.ok && !r.text.trim()) {
    return {
      __error: 'unavailable',
      error: '无法读取进程列表：' + (r.stderr || r.message || '系统调用被拒绝'),
      list: []
    };
  }
  return finalize(parsePsOutput(r.text), sortBy);
}

/**
 * Windows CPU 占用换算
 * wmic 给的是累计 CPU 时间（100ns 单位），需要与开机时长做差才能得到占用率，
 * 这里只用它做相对排序，不做绝对百分比展示，因此按累计时间归一化即可。
 */
function parseWmicCpu(text) {
  const map = new Map();
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  let max = 0;
  const raw = [];
  for (const line of lines) {
    if (/^Node,/i.test(line)) continue;
    const cols = line.split(',');
    if (cols.length < 5) continue;
    const kernel = Number(cols[2]) || 0;
    const user = Number(cols[3]) || 0;
    const pid = Number(cols[4]);
    if (!pid) continue;
    const total = kernel + user;
    if (total > max) max = total;
    raw.push([pid, total]);
  }
  if (max <= 0) return map;
  for (const [pid, total] of raw) {
    map.set(pid, Math.round((total / max) * 1000) / 10);
  }
  return map;
}

/** 统一排序、能耗估算与保护标记 */
function finalize(list, sortBy) {
  const cores = os.cpus().length || 1;
  const enriched = list.map((p) => {
    const guard = guardTarget(p.pid, p.name);
    return Object.assign({}, p, {
      energy: estimateEnergy(p, cores),
      protected: !!guard,
      protectedReason: guard
    });
  });
  const cmp = {
    cpu: (a, b) => b.cpu - a.cpu,
    mem: (a, b) => b.mem - a.mem,
    energy: (a, b) => b.energy - a.energy,
    pid: (a, b) => a.pid - b.pid,
    name: (a, b) => a.name.localeCompare(b.name)
  }[sortBy] || ((a, b) => b.cpu - a.cpu);
  return enriched.sort(cmp);
}

/* ---------------- 管理动作 ---------------- */

/**
 * 执行进程管理动作
 * @param {string} action ACTIONS 之一
 * @param {number} pid 目标进程
 * @param {object} extra 附加参数（priority 动作需要 level）
 */
async function runAction(action, pid, extra = {}) {
  const target = Number(pid);
  if (!Number.isFinite(target) || target <= 0) {
    return { ok: false, error: '无效的进程 ID', needRoot: false };
  }

  const procs = await listProcesses();
  const proc = procs.find((p) => p.pid === target);
  if (!proc) {
    return { ok: false, error: '该进程已退出，无需操作', needRoot: false };
  }

  // 保护校验必须在执行前完成
  const guard = guardTarget(target, proc.name);
  if (guard) {
    return { ok: false, error: guard, needRoot: false, guarded: true };
  }

  switch (action) {
    case ACTIONS.TERMINATE:
      return killOne(target, proc.name, false);
    case ACTIONS.TERMINATE_TREE:
      return killOne(target, proc.name, true);
    case ACTIONS.SUSPEND:
      return signalProcess(target, proc.name, 'STOP');
    case ACTIONS.RESUME:
      return signalProcess(target, proc.name, 'CONT');
    case ACTIONS.PRIORITY:
      return setPriority(target, proc.name, extra.level);
    default:
      return { ok: false, error: `不支持的动作：${action}`, needRoot: false };
  }
}

function killOne(pid, name, withTree) {
  if (isWin) {
    // Windows 用 taskkill，/T 连带子进程，/F 强制
    const args = ['/PID', String(pid), withTree ? '/T' : '', '/F'].filter(Boolean);
    return execText('taskkill', args, 8000).then((r) => {
      if (r.ok) {
        return { ok: true, message: `已结束 ${name}（PID ${pid}）${withTree ? '及其子进程' : ''}` };
      }
      const denied = /拒绝访问|Access is denied/i.test(r.text + r.stderr);
      return {
        ok: false,
        needRoot: denied,
        error: denied
          ? `结束 ${name} 需要管理员权限。请以管理员身份重新启动 OpsLens 后重试。`
          : `结束失败：${r.stderr || r.text || '未知错误'}`
      };
    });
  }

  // macOS / Linux：先 SIGTERM 给进程体面退出的机会，失败再升级
  return execText('kill', ['-TERM', String(pid)], 5000).then(async (r) => {
    if (!r.ok) {
      const denied = /not permitted|Operation not permitted/i.test(r.stderr);
      return {
        ok: false,
        needRoot: denied,
        error: denied
          ? `结束 ${name} 需要更高权限。请在终端执行：sudo kill -TERM ${pid}`
          : `结束失败：${r.stderr || '未知错误'}`
      };
    }
    if (!withTree) {
      return { ok: true, message: `已向 ${name}（PID ${pid}）发送终止信号` };
    }
    // 结束进程树：递归收集子孙进程，按深度倒序终止（先叶子后根）
    const all = await listProcesses();
    const descendants = collectDescendants(all, pid);
    let killed = 0;
    for (const d of descendants.reverse()) {
      const gr = await execText('kill', ['-TERM', String(d.pid)], 3000);
      if (gr.ok) killed += 1;
    }
    return {
      ok: true,
      message: `已结束 ${name} 及 ${killed} 个子进程，共 ${killed + 1} 个`
    };
  });
}

/** 收集全部子孙进程（广度优先） */
function collectDescendants(all, rootPid) {
  const out = [];
  const queue = [rootPid];
  const seen = new Set([rootPid]);
  while (queue.length) {
    const cur = queue.shift();
    for (const p of all) {
      if (p.ppid === cur && !seen.has(p.pid)) {
        seen.add(p.pid);
        out.push(p);
        queue.push(p.pid);
      }
    }
  }
  return out;
}

function signalProcess(pid, name, sig) {
  if (isWin) {
    return Promise.resolve({
      ok: false,
      error: 'Windows 不提供进程挂起接口，如需限制资源占用请使用优先级调整'
    });
  }
  return execText('kill', [`-${sig}`, String(pid)], 5000).then((r) => {
    if (r.ok) {
      return {
        ok: true,
        message: sig === 'STOP'
          ? `已挂起 ${name}（PID ${pid}），进程将暂停响应直到恢复`
          : `已恢复 ${name}（PID ${pid}）`
      };
    }
    const denied = /not permitted|Operation not permitted/i.test(r.stderr);
    return {
      ok: false,
      needRoot: denied,
      error: denied
        ? `操作 ${name} 需要更高权限。请在终端执行：sudo kill -${sig} ${pid}`
        : `操作失败：${r.stderr || '未知错误'}`
    };
  });
}

function setPriority(pid, name, level) {
  const conf = PRIORITY_LEVELS[level];
  if (!conf) return Promise.resolve({ ok: false, error: '无效的优先级档位' });

  if (isWin) {
    const map = { high: 'ABOVENORMAL', normal: 'NORMAL', low: 'BELOWNORMAL' };
    return execText('wmic', ['process', 'where', `ProcessId=${pid}`, 'call', 'setpriority', map[level]], 8000)
      .then((r) => (r.ok
        ? { ok: true, message: `已将 ${name} 的优先级调整为${conf.label}` }
        : { ok: false, error: `调整失败：${r.stderr || '系统不支持'}` }));
  }

  // renice 的增量语义：负值提升优先级，需要 root
  const args = conf.delta === 0 ? ['-n', '0', '-p', String(pid)] : ['-n', String(conf.delta), '-p', String(pid)];
  return execText('renice', args, 5000).then((r) => {
    if (r.ok) return { ok: true, message: `已将 ${name} 的优先级调整为${conf.label}` };
    const denied = /not permitted|Operation not permitted|must be root/i.test(r.stderr);
    return {
      ok: false,
      needRoot: denied,
      error: denied
        ? `降低优先级无需权限，提升优先级需要 root。请执行：sudo renice ${conf.delta} -p ${pid}`
        : `调整失败：${r.stderr || '未知错误'}`
    };
  });
}

module.exports = {
  ACTIONS,
  PRIORITY_LEVELS,
  listProcesses,
  inspectProcess,
  runAction,
  guardTarget,
  estimateEnergy,
  parsePsOutput,
  parseTasklistCsv,
  parseWmicCpu,
  collectDescendants
};
