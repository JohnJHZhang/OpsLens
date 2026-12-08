'use strict';
/**
 * OpsLens 清理引擎
 *
 * 覆盖需求第 3~11 项：
 *   3. 运行库安装/卸载助手
 *   4. AI 工具缓存 + AI 模型空间
 *   5. 大文件扫描与清理
 *   6. 残留与缓存文件清理（已卸载程序留下的目录 / 注册表）
 *   7. 垃圾清理（快速 / 深度）
 *   8. 系统瘦身（可选组件 / 系统设置 / 搜索索引重建）
 *   9. 旧驱动清理
 *  10. 注册表管理
 *  11. 社交软件清理
 *
 * ─────────────────────────────────────────────────────────────
 * 设计原则（这个文件最重要的部分，改代码前先读）
 * ─────────────────────────────────────────────────────────────
 *
 * 1) 扫描永远不删除。扫描只产出「候选清单 + 预估体积 + 评估依据」，
 *    删除必须由用户显式勾选后走 execute 通道。任何自动清理都不允许存在。
 *
 * 2) 每个候选都带 risk 等级（safe / caution / risky）与 reason。
 *    界面据此决定默认是否勾选、用什么颜色的提示。没有 reason 的条目不允许出现在结果里 ——
 *    用户必须能看懂「为什么建议删这个」。
 *
 * 3) 白名单优先。清理类工具最容易造成事故的地方是「认为某个目录没用」。
 *    这里对系统目录、正在使用的文件、当前进程路径做硬性排除，排除逻辑写在
 *    isProtectedPath() 里，所有模块共用，不允许各模块自己写一套判断。
 *
 * 4) 所有写操作先 dryRun。execute() 支持 dryRun=true，只返回将要做的事，
 *    用于界面二次确认与自动化测试。真实删除走 removePath()，内部再做一次白名单校验
 *    （防止渲染层伪造路径绕过扫描阶段的过滤）。
 *
 * 5) 回收站优先。能从回收站走的不直接 unlink；确实要删的，先尝试 backup（旧驱动、注册表）。
 *
 * 6) 统计体积用 lstat + 不跟随符号链接。跟随链接会把整个外接盘算进一个 2KB 的快捷方式里，
 *    也会让 hardlink 被重复计数。
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function home() {
  return os.homedir();
}

/** 执行命令，统一 {ok, text, err} */
function run(file, args, timeout) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeout || 20000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, text: String(stdout || ''), errText: String(stderr || ''), err });
    });
  });
}

/** 目录体积（不跟随符号链接；失败条目跳过不中断） */
async function dirSize(dir, limits) {
  const cap = (limits && limits.maxEntries) || 200000;
  const depthCap = (limits && limits.maxDepth) || 12;
  let total = 0;
  let files = 0;
  let entries = 0;
  let truncated = false;

  async function walk(p, depth) {
    if (entries >= cap || depth > depthCap) {
      truncated = true;
      return;
    }
    let list;
    try {
      list = await fsp.readdir(p, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const d of list) {
      entries += 1;
      if (entries >= cap) {
        truncated = true;
        return;
      }
      const full = path.join(p, d.name);
      if (d.isSymbolicLink()) continue; // 不跟随，避免把外接盘算进来
      if (d.isDirectory()) {
        await walk(full, depth + 1);
      } else if (d.isFile()) {
        try {
          const st = await fsp.lstat(full);
          total += st.size;
          files += 1;
        } catch (e) {
          /* 单条失败忽略 */
        }
      }
    }
  }

  await walk(dir, 0);
  return { size: total, files, truncated };
}

/** 路径是否存在 */
function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * 可作为「扫描根」的目录判定。
 *
 * 与 isProtectedPath 的区别很重要：
 *   isProtectedPath 回答「能不能删」（家目录、系统根都不能删）
 *   本函数回答「能不能作为扫描起点」（家目录可以扫，但扫完的每个文件仍要过 isProtectedPath）
 *
 * 把两者混在一起会导致「家目录既不能删也不能扫」——大文件扫描直接空结果。
 */
function isValidScanRoot(p) {
  if (!p) return false;
  let resolved;
  try {
    resolved = path.resolve(p);
  } catch (e) {
    return false;
  }
  if (!exists(resolved)) return false;
  const low = resolved.toLowerCase();

  // 系统目录不作为扫描根：既扫不出有意义的用户文件，又极慢
  const denyRoots = isWin
    ? [(process.env.SystemRoot || 'c:\\windows').toLowerCase(), 'c:\\program files', 'c:\\program files (x86)']
    : ['/system', '/usr', '/bin', '/sbin', '/private/var', '/library', '/applications', '/dev', '/cores'];
  for (const d of denyRoots) {
    if (low === d) return false;
  }
  return true;
}

/**
 * 受保护路径判定 —— 所有清理动作的最后一道闸。
 *
 * 这里的目的不是「尽量允许」，而是「宁可少删」。凡是命中以下任一条的，一律拒绝：
 *   - 系统根目录与其一级目录
 *   - Windows / System32 / WinSxS / Program Files 等系统目录本体（不含其下的可回收子目录）
 *   - macOS 的 /System /usr /bin /sbin /private/var/db 等
 *   - 用户主目录本身（不能把整个家目录当缓存删）
 *   - 应用自身所在目录（把自己删了会导致下次启动失败）
 */
function isProtectedPath(target) {
  if (!target) return true;
  const resolved = path.resolve(target);
  /**
   * 统一转小写再比对。
   * macOS 的 APFS 默认不区分大小写，/SYSTEM 与 /System 指向同一个位置；
   * 若只在 Windows 分支转小写，macOS 上输入 "/SYSTEM" 就能绕过保护。
   * 因此两个平台都按小写比较。
   */
  const low = resolved.toLowerCase();

  // 根目录
  if (resolved === path.parse(resolved).root) return true;

  // 家目录本身不允许整体删除
  const h = path.resolve(home());
  if (low === h.toLowerCase()) return true;

  // 应用自身目录
  const appRoot = path.resolve(__dirname);
  if (low.startsWith(appRoot.toLowerCase())) return true;

  /**
   * 用户临时目录必须放行，且要放在 /var 前缀判断之前。
   *
   * macOS 的 os.tmpdir() 是 /var/folders/xx/yyy/T/...，落在 /var 之下。
   * 若不做例外，「垃圾清理 → 临时文件」永远删不掉（全被判 protected），
   * 这是实际使用中会立刻暴露的功能失效。该目录是系统为当前用户
   * 单独分配的私有临时区，清空是安全的。
   */
  const tmpRoots = ['/tmp', '/private/tmp'];
  const sysTmp = (() => {
    try { return path.resolve(os.tmpdir()).toLowerCase(); } catch (e) { return ''; }
  })();
  if (sysTmp) tmpRoots.push(sysTmp);
  for (const tp of tmpRoots) {
    if (low === tp || low.startsWith(tp + '/')) return false;
  }

  if (isWin) {
    const winDir = (process.env.SystemRoot || 'C:\\Windows').toLowerCase();
    const forbid = [
      winDir,
      path.join(winDir, 'system32'),
      path.join(winDir, 'syswow64'),
      path.join(winDir, 'winsxs'),
      path.join(winDir, 'assembly'),
      path.join(winDir, 'servicing'),
      path.join(winDir, 'system32', 'config'),
      path.join(winDir, 'system32', 'drivers'),
      'c:\\program files',
      'c:\\program files (x86)',
      'c:\\programdata\\microsoft'
    ];
    for (const f of forbid) {
      if (low === f) return true;
    }
    // 盘符根
    if (/^[a-z]:\\?$/.test(low)) return true;
  } else {
    /**
     * macOS / Linux 的受保护前缀。
     *
     * 这里必须用「前缀命中」而不只是「完全相等」：
     * /System、/System/Volumes/Data、/usr/local/... 这些一旦被误删，
     * 系统会直接起不来，而且不可恢复。宁可把整个子树都锁死，
     * 也不能留一个「只比对了字符串相等」的缺口。
     *
     * 例外：/tmp 与用户缓存目录要放行（它们分别是临时目录与清理目标）。
     */
    const protectedPrefixes = [
      '/system',
      '/usr',
      '/bin',
      '/sbin',
      '/etc',
      '/var',
      '/private/var',
      '/private/etc',
      '/library',
      '/applications',
      '/cores',
      '/dev'
    ];
    for (const f of protectedPrefixes) {
      if (low === f || low.startsWith(f + '/')) return true;
    }
  }
  return false;
}

/**
 * 安全删除。默认进回收站，不可用时才直接删除。
 *
 * 注意：这里刻意不提供递归强制删除的快捷开关。
 * 递归删除只在确认过白名单、且用户勾选了具体候选之后发生。
 */
async function removePath(target, opts) {
  const options = opts || {};
  if (isProtectedPath(target)) {
    return { ok: false, path: target, reason: 'protected' };
  }
  const stat = await fsp.lstat(target).catch(() => null);
  if (!stat) return { ok: false, path: target, reason: 'missing' };

  // 先量体积再删：删完就拿不到大小了，而界面需要「实际释放了多少」
  const measure = async () => {
    if (!stat.isDirectory()) return stat.size || 0;
    const info = await dirSize(target, { maxDepth: 6, maxEntries: 50000 });
    return info.size || 0;
  };

  if (options.dryRun) {
    // 目录不能返回 0：调用方（界面）用这个数字预估可释放空间，
    // 一律给 0 会让「预计释放」显示成 0 B，用户会以为没有收益。
    // 这里按需计算一次体积，dryRun 本身不修改文件系统。
    return { ok: true, path: target, dryRun: true, bytes: await measure() };
  }

  const sizeBefore = await measure();

  // 回收站优先：能回退的操作永远优于不可回退的
  if (!options.permanent && options.trash !== false) {
    const moved = await moveToTrash(target);
    if (moved.ok) {
      return { ok: true, path: target, trashed: true, bytes: sizeBefore };
    }
  }

  try {
    await fsp.rm(target, { recursive: true, force: false, maxRetries: 2 });
    return { ok: true, path: target, permanent: true, bytes: sizeBefore };
  } catch (e) {
    return { ok: false, path: target, reason: e.code || e.message };
  }
}

/**
 * 移动到系统回收站。
 * Windows 用 PowerShell 的 Shell.Application（不依赖额外模块）；
 * macOS 用 osascript 的 Finder delete（同样走系统回收站）。
 */
async function moveToTrash(target) {
  if (isWin) {
    const esc = String(target).replace(/'/g, "''");
    const ps = [
      'Add-Type -AssemblyName Microsoft.VisualBasic;',
      `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('${esc}','OnlyErrorDialogs','SendToRecycleBin')`
    ].join(' ');
    const psDir = [
      'Add-Type -AssemblyName Microsoft.VisualBasic;',
      `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory('${esc}','OnlyErrorDialogs','SendToRecycleBin')`
    ].join(' ');
    const stat = await fsp.lstat(target).catch(() => null);
    if (!stat) return { ok: false };
    const script = stat.isDirectory() ? psDir : ps;
    const r = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], 30000);
    return { ok: r.ok };
  }
  if (isMac) {
    const esc = String(target).replace(/"/g, '\\"');
    const script = `tell application "Finder" to delete POSIX file "${esc}"`;
    const r = await run('osascript', ['-e', script], 30000);
    return { ok: r.ok };
  }
  return { ok: false };
}

/** 人类可读体积 */
function fmtBytes(n) {
  if (!n || n < 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}

/* ------------------------------------------------------------------ */
/* 候选构造与去重                                                      */
/* ------------------------------------------------------------------ */

/**
 * 生成一个清理候选。
 * @param {object} o
 *   id       稳定唯一标识，界面勾选状态与执行请求都靠它
 *   name     展示名
 *   path     实际路径
 *   kind     'dir' | 'file' | 'registry' | 'cmd'
 *   risk     'safe' | 'caution' | 'risky'
 *   reason   为什么建议清理（必填，界面直接展示）
 *   size     预估可释放字节
 *   app      归属分类
 *   extra    附加信息（如命令参数）
 */
function candidate(o) {
  return {
    id: o.id,
    name: o.name || path.basename(o.path || o.id),
    path: o.path || null,
    kind: o.kind || 'dir',
    risk: o.risk || 'caution',
    reason: o.reason || '',
    size: o.size || 0,
    sizeText: fmtBytes(o.size || 0),
    app: o.app || 'other',
    extra: o.extra || null,
    // 默认勾选策略：只有 safe 才默认勾上，caution 让用户自己决定，risky 一律不勾
    defaultChecked: o.risk === 'safe'
  };
}

/** 去重：同一路径只保留风险最高、体积最大的那条 */
function dedupe(list) {
  const rank = { safe: 0, caution: 1, risky: 2 };
  const map = new Map();
  for (const c of list) {
    const key = c.path ? path.resolve(c.path) : c.id;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, c);
      continue;
    }
    if (rank[c.risk] > rank[prev.risk]) {
      c.size = Math.max(c.size, prev.size);
      map.set(key, c);
    } else if (c.size > prev.size) {
      prev.size = c.size;
      prev.sizeText = fmtBytes(prev.size);
    }
  }
  return [...map.values()];
}

/* ------------------------------------------------------------------ */
/* 常见位置                                                            */
/* ------------------------------------------------------------------ */

/** 各平台的缓存根目录 */
function caches() {
  const h = home();
  if (isWin) {
    const local = process.env.LOCALAPPDATA || path.join(h, 'AppData', 'Local');
    const roaming = process.env.APPDATA || path.join(h, 'AppData', 'Roaming');
    return {
      local,
      roaming,
      temp: process.env.TEMP || path.join(local, 'Temp'),
      winTemp: path.join(process.env.SystemRoot || 'C:\\Windows', 'Temp')
    };
  }
  if (isMac) {
    const lib = path.join(h, 'Library');
    return {
      local: lib,
      roaming: lib,
      caches: path.join(lib, 'Caches'),
      appSupport: path.join(lib, 'Application Support'),
      logs: path.join(lib, 'Logs'),
      temp: os.tmpdir()
    };
  }
  const cfg = process.env.XDG_CONFIG_HOME || path.join(h, '.config');
  const cacheHome = process.env.XDG_CACHE_HOME || path.join(h, '.cache');
  return { local: cfg, roaming: cfg, caches: cacheHome, temp: '/tmp' };
}

/**
 * 探测一组候选目录：存在才返回，并带真实体积。
 * 不存在返回 null 而不是 0 字节条目 —— 界面上「0 B 的待清理项」毫无意义。
 */
async function probeDirs(defs) {
  const out = [];
  for (const d of defs) {
    if (!d.path || !exists(d.path)) continue;
    const info = await dirSize(d.path, d.limits);
    if (info.size <= 0 && info.files === 0) continue;
    out.push(candidate(Object.assign({}, d, {
      size: info.size,
      extra: Object.assign({ files: info.files, truncated: info.truncated }, d.extra || {})
    })));
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 4a. AI 工具缓存                                                     */
/* ------------------------------------------------------------------ */

/**
 * AI 编程助手与客户端的缓存定位。
 *
 * 这里的路径是按各工具公开的约定整理的。原则：
 *   - 只碰缓存/日志/索引/临时文件，绝不碰配置、会话历史、凭据
 *   - 每个工具单独分组，用户可以只清某一个
 *   - 找不到就不列，不虚构路径
 */
const AI_TOOLS = [
  {
    key: 'claude',
    name: 'Claude Code',
    win: ['AppData/Roaming/Claude', 'AppData/Local/AnthropicClaude/Cache', '.claude/cache', '.claude/todos'],
    mac: ['Library/Application Support/Claude/Cache', 'Library/Caches/com.anthropic.claudefordesktop', '.claude/cache', '.claude/todos'],
    note: '仅清理缓存与临时记录，保留配置与登录状态'
  },
  {
    key: 'codex',
    name: 'Codex CLI',
    win: ['AppData/Roaming/Codex/cache', '.codex/cache', '.codex/log'],
    mac: ['Library/Application Support/Codex/cache', '.codex/cache', '.codex/log'],
    note: '仅清理缓存与日志，保留会话历史'
  },
  {
    key: 'cursor',
    name: 'Cursor',
    win: [
      'AppData/Roaming/Cursor/Cache',
      'AppData/Roaming/Cursor/CachedData',
      'AppData/Roaming/Cursor/Code Cache',
      'AppData/Roaming/Cursor/logs',
      'AppData/Local/Cursor/User/workspaceStorage'
    ],
    mac: [
      'Library/Application Support/Cursor/Cache',
      'Library/Application Support/Cursor/CachedData',
      'Library/Application Support/Cursor/Code Cache',
      'Library/Application Support/Cursor/logs',
      'Library/Application Support/Cursor/User/workspaceStorage'
    ],
    note: '清理编辑器缓存与工作区索引，重新打开会重建'
  },
  {
    key: 'trae',
    name: 'Trae',
    win: ['AppData/Roaming/Trae/Cache', 'AppData/Roaming/Trae/CachedData', 'AppData/Roaming/Trae/Code Cache', 'AppData/Roaming/Trae/logs'],
    mac: ['Library/Application Support/Trae/Cache', 'Library/Application Support/Trae/CachedData', 'Library/Application Support/Trae/Code Cache', 'Library/Application Support/Trae/logs'],
    note: '清理编辑器缓存与日志'
  },
  {
    key: 'windsurf',
    name: 'Windsurf',
    win: ['AppData/Roaming/Windsurf/Cache', 'AppData/Roaming/Windsurf/CachedData', 'AppData/Roaming/Windsurf/Code Cache', 'AppData/Roaming/Windsurf/logs'],
    mac: ['Library/Application Support/Windsurf/Cache', 'Library/Application Support/Windsurf/CachedData', 'Library/Application Support/Windsurf/Code Cache', 'Library/Application Support/Windsurf/logs'],
    note: '清理编辑器缓存与日志'
  },
  {
    key: 'doubao',
    name: '豆包',
    win: ['AppData/Roaming/Doubao/Cache', 'AppData/Roaming/Doubao/Code Cache', 'AppData/Roaming/Doubao/logs', 'AppData/Local/Doubao/User Data/Default/Cache'],
    mac: ['Library/Application Support/Doubao/Cache', 'Library/Application Support/Doubao/logs', 'Library/Caches/com.larus.doubao'],
    note: '清理客户端缓存与日志，保留聊天记录'
  },
  {
    key: 'vscode-copilot',
    name: 'GitHub Copilot',
    win: ['AppData/Roaming/Code/CachedExtensionVSIXs', 'AppData/Local/Temp/copilot'],
    mac: ['Library/Application Support/Code/CachedExtensionVSIXs'],
    note: '清理扩展安装包缓存'
  }
];

async function scanAiTools() {
  const groups = [];
  const key = isWin ? 'win' : 'mac';

  for (const tool of AI_TOOLS) {
    const rels = tool[key] || [];
    const defs = rels.map((rel) => {
      // 以 . 开头的是用户主目录下的隐藏目录，其余拼到对应 AppData / Library 根
      const p = rel.startsWith('.')
        ? path.join(home(), rel.replace(/\//g, path.sep))
        : isWin
          ? path.join(home(), rel.replace(/\//g, path.sep))
          : path.join(home(), rel.replace(/\//g, path.sep));
      return {
        id: `ai:${tool.key}:${rel}`,
        name: rel.split('/').pop(),
        path: p,
        kind: 'dir',
        risk: tool.key === 'cursor' || tool.key === 'trae' || tool.key === 'windsurf' ? 'caution' : 'safe',
        reason: tool.note,
        app: tool.key,
        extra: { tool: tool.name }
      };
    });

    const found = await probeDirs(defs);
    if (found.length === 0) continue;
    const total = found.reduce((s, c) => s + c.size, 0);
    groups.push({
      key: tool.key,
      name: tool.name,
      note: tool.note,
      total,
      totalText: fmtBytes(total),
      items: found.map((c) => Object.assign(c, { group: tool.key, groupName: tool.name }))
    });
  }

  return {
    groups,
    total: groups.reduce((s, g) => s + g.total, 0),
    totalText: fmtBytes(groups.reduce((s, g) => s + g.total, 0))
  };
}

/* ------------------------------------------------------------------ */
/* 4b. AI 模型空间                                                     */
/* ------------------------------------------------------------------ */

/**
 * 模型 / LoRA / Embedding 目录定位。
 *
 * 这些目录的特点是「单个体积巨大且不可再生」——删掉要重新下载几十 GB。
 * 因此全部标为 risky，默认不勾选，并在 reason 里写清楚后果。
 */
function modelRoots() {
  const h = home();
  const roots = [];
  const push = (p, label, kind) => {
    if (exists(p)) roots.push({ path: p, label, kind });
  };

  // Ollama
  push(isWin ? path.join(h, '.ollama', 'models') : path.join(h, '.ollama', 'models'), 'Ollama 模型', 'ollama');
  // LM Studio
  push(isWin ? path.join(h, '.lmstudio', 'models') : path.join(h, '.lmstudio', 'models'), 'LM Studio 模型', 'lmstudio');
  // HuggingFace 缓存（transformers / diffusers / sentence-transformers 共用）
  push(path.join(h, '.cache', 'huggingface', 'hub'), 'HuggingFace 模型缓存', 'hf');
  // llama.cpp / gguf 常见位置
  push(path.join(h, '.cache', 'llama.cpp'), 'llama.cpp 缓存', 'llamacpp');
  // ComfyUI 模型（含 LoRA / VAE / Embedding）
  push(path.join(h, 'ComfyUI', 'models'), 'ComfyUI 模型目录', 'comfyui');
  // Automatic1111
  push(path.join(h, 'stable-diffusion-webui', 'models'), 'Stable Diffusion 模型', 'a1111');
  // torch hub
  push(path.join(h, '.cache', 'torch'), 'PyTorch 缓存', 'torch');

  return roots;
}

/** 按子目录细分模型类型（LoRA / Embedding / 主模型） */
function classifyModelDir(name) {
  const n = String(name).toLowerCase();
  if (/lora/.test(n)) return { type: 'lora', label: 'LoRA' };
  if (/embed/.test(n)) return { type: 'embedding', label: 'Embedding' };
  if (/vae/.test(n)) return { type: 'vae', label: 'VAE' };
  if (/controlnet/.test(n)) return { type: 'controlnet', label: 'ControlNet' };
  if (/checkpoint|ckpt|unet|diffusion/.test(n)) return { type: 'checkpoint', label: '主模型' };
  return { type: 'other', label: '其他' };
}

async function scanAiModels() {
  const groups = [];
  for (const root of modelRoots()) {
    const items = [];
    let list = [];
    try {
      list = await fsp.readdir(root.path, { withFileTypes: true });
    } catch (e) {
      continue;
    }

    // 一级子目录：可能是模型名，也可能是分类目录（loras / embeddings）
    for (const d of list) {
      if (!d.isDirectory() && !d.isFile()) continue;
      const full = path.join(root.path, d.name);
      if (d.isFile()) {
        // 目录根下的单文件模型（如 gguf）
        const st = await fsp.lstat(full).catch(() => null);
        if (!st || st.size < 50 * 1024 * 1024) continue; // 小于 50MB 不算模型
        items.push(candidate({
          id: `model:${root.kind}:${d.name}`,
          name: d.name,
          path: full,
          kind: 'file',
          risk: 'risky',
          reason: `模型文件，删除后需重新下载（${fmtBytes(st.size)}）`,
          size: st.size,
          app: 'model',
          extra: { type: 'other', label: '模型文件', root: root.label }
        }));
        continue;
      }

      const cls = classifyModelDir(d.name);
      // 分类目录下再列一层，拿到具体模型
      let subList = [];
      try {
        subList = await fsp.readdir(full, { withFileTypes: true });
      } catch (e) {
        subList = [];
      }
      const entries = subList.filter((x) => x.isDirectory() || x.isFile());
      if (entries.length > 0 && (cls.type !== 'other' || subList.length < 50)) {
        const info = await dirSize(full, { maxDepth: 4, maxEntries: 20000 });
        if (info.size > 10 * 1024 * 1024) {
          items.push(candidate({
            id: `model:${root.kind}:${d.name}`,
            name: d.name,
            path: full,
            kind: 'dir',
            risk: 'risky',
            reason: `${cls.label}，删除后需重新下载（${info.files} 个文件）`,
            size: info.size,
            app: 'model',
            extra: { type: cls.type, label: cls.label, root: root.label, files: info.files }
          }));
        }
      } else {
        const info = await dirSize(full, { maxDepth: 3, maxEntries: 20000 });
        if (info.size > 10 * 1024 * 1024) {
          items.push(candidate({
            id: `model:${root.kind}:${d.name}`,
            name: d.name,
            path: full,
            kind: 'dir',
            risk: 'risky',
            reason: `模型目录，删除后需重新下载`,
            size: info.size,
            app: 'model',
            extra: { type: 'other', label: '模型目录', root: root.label, files: info.files }
          }));
        }
      }
    }

    if (items.length === 0) continue;
    items.sort((a, b) => b.size - a.size);
    const total = items.reduce((s, c) => s + c.size, 0);
    groups.push({
      key: root.kind,
      name: root.label,
      path: root.path,
      total,
      totalText: fmtBytes(total),
      items: items.map((c) => Object.assign(c, { group: 'model', groupName: root.label }))
    });
  }

  // 按类型再汇总一层，方便界面做「只看 LoRA」这种筛选
  const byType = {};
  for (const g of groups) {
    for (const it of g.items) {
      const t = (it.extra && it.extra.type) || 'other';
      byType[t] = byType[t] || { type: t, label: it.extra.label || '其他', size: 0, count: 0 };
      byType[t].size += it.size;
      byType[t].count += 1;
    }
  }

  return {
    groups,
    byType: Object.values(byType).map((x) => Object.assign(x, { sizeText: fmtBytes(x.size) })),
    total: groups.reduce((s, g) => s + g.total, 0),
    totalText: fmtBytes(groups.reduce((s, g) => s + g.total, 0))
  };
}

/* ------------------------------------------------------------------ */
/* 5. 大文件扫描                                                       */
/* ------------------------------------------------------------------ */

/**
 * 按磁盘扫描大文件。
 *
 * 与「垃圾清理」的区别：这里不做价值判断，只把「占空间最多的文件」摆出来，
 * 由用户决定。因此每一条都必须带风险提示（系统文件 / 视频 / 磁盘映像等）。
 */
const BIG_RISK_RULES = [
  { re: /\.(iso|dmg|vhd|vhdx|vmdk|qcow2)$/i, risk: 'caution', tip: '磁盘映像，确认是否还需要安装' },
  { re: /\.(mp4|mkv|mov|avi|wmv|flv)$/i, risk: 'safe', tip: '视频文件，建议确认后再删' },
  { re: /\.(zip|7z|rar|tar|gz)$/i, risk: 'safe', tip: '压缩包，解压后可考虑删除' },
  { re: /\.(exe|msi|pkg)$/i, risk: 'safe', tip: '安装包，安装完成后通常可删除' },
  { re: /\.(log|dmp|etl)$/i, risk: 'safe', tip: '日志/转储文件，通常可安全删除' },
  { re: /pagefile\.sys|hiberfil\.sys|swapfile\.sys/i, risk: 'risky', tip: '系统分页/休眠文件，不要手动删除' },
  { re: /\.(sys|dll|drv)$/i, risk: 'risky', tip: '系统或驱动文件，请勿删除' }
];

function bigFileRisk(filePath, size) {
  for (const r of BIG_RISK_RULES) {
    if (r.re.test(filePath)) return r;
  }
  if (size > 4 * 1024 * 1024 * 1024) return { risk: 'caution', tip: '超过 4 GB，删除前请确认用途' };
  return { risk: 'caution', tip: '请确认文件用途后再删除' };
}

/**
 * @param {object} opts
 *   root       扫描根目录（默认用户主目录）
 *   minSize    最小体积阈值（默认 200MB）
 *   maxResults 最多返回条数
 */
async function scanBigFiles(opts) {
  const o = opts || {};
  const root = o.root || home();
  const minSize = o.minSize || 200 * 1024 * 1024;
  const maxResults = o.maxResults || 80;
  const maxEntries = o.maxEntries || 150000;
  const maxDepth = o.maxDepth || 8;

  if (!isValidScanRoot(root)) {
    return { ok: false, reason: 'invalid_root', items: [], total: 0, totalText: '0 B' };
  }

  const found = [];
  let scanned = 0;
  let truncated = false;

  async function walk(dir, depth) {
    if (scanned >= maxEntries) {
      truncated = true;
      return;
    }
    let list;
    try {
      list = await fsp.readdir(dir, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const d of list) {
      scanned += 1;
      if (scanned >= maxEntries) {
        truncated = true;
        return;
      }
      const full = path.join(dir, d.name);
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        // 跳过明显不值得扫的目录
        if (/^(\$RECYCLE\.BIN|System Volume Information|node_modules|\.git|AppData\\Local\\Packages)$/i.test(d.name)) continue;
        if (depth < maxDepth) await walk(full, depth + 1);
      } else if (d.isFile()) {
        try {
          const st = await fsp.lstat(full);
          if (st.size >= minSize) {
            found.push({ path: full, size: st.size, mtime: st.mtimeMs });
          }
        } catch (e) {
          /* ignore */
        }
      }
    }
  }

  await walk(root, 0);

  found.sort((a, b) => b.size - a.size);
  const top = found.slice(0, maxResults);

  const items = top.map((f, i) => {
    const r = bigFileRisk(f.path, f.size);
    return candidate({
      id: `big:${i}:${f.path}`,
      name: path.basename(f.path),
      path: f.path,
      kind: 'file',
      risk: r.risk,
      reason: r.tip,
      size: f.size,
      app: 'bigfile',
      extra: { mtime: f.mtime, dir: path.dirname(f.path) }
    });
  });

  return {
    ok: true,
    root,
    minSize,
    minSizeText: fmtBytes(minSize),
    scanned,
    truncated,
    items,
    count: items.length,
    total: items.reduce((s, c) => s + c.size, 0),
    totalText: fmtBytes(items.reduce((s, c) => s + c.size, 0))
  };
}

/* ------------------------------------------------------------------ */
/* 6. 残留与缓存文件                                                   */
/* ------------------------------------------------------------------ */

/**
 * 已卸载程序的残留识别。
 *
 * 判定思路（置信度从高到低）：
 *   high   目录名与「已安装程序列表」完全对不上，但带有典型缓存子目录结构（Cache/logs/CachedData）
 *   medium 目录名对不上已安装列表，但最近 90 天有访问
 *   low    仅目录名对不上，无法进一步佐证
 *
 * 低置信度条目默认不勾选，并在界面上单独折叠，避免用户误删还在用的软件数据。
 */
async function installedProgramNames() {
  const names = new Set();
  const bundleIds = new Set();

  if (isWin) {
    const roots = [
      process.env.ProgramFiles || 'C:\\Program Files',
      process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
      path.join(process.env.LOCALAPPDATA || '', 'Programs')
    ];
    for (const r of roots) {
      try {
        const list = await fsp.readdir(r, { withFileTypes: true });
        for (const d of list) if (d.isDirectory()) names.add(d.name.toLowerCase());
      } catch (e) { /* ignore */ }
    }
    // 已安装程序注册表项名称
    const r = await run('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall', '/s', '/v', 'DisplayName'], 15000);
    if (r.ok) {
      for (const line of r.text.split('\n')) {
        const m = line.match(/DisplayName\s+REG_\w+\s+(.+)$/);
        if (m) names.add(m[1].trim().toLowerCase());
      }
    }
  } else if (isMac) {
    /**
     * macOS 的 .app 名称与数据目录名经常不一致：
     *   "Visual Studio Code.app" → 数据目录 "Code"
     *   "IntelliJ IDEA.app"      → 数据目录 "JetBrains"
     * 因此除了原名，还要把「去掉空格后的末词」也加进候选，
     * 让 matchesInstalled 有更多机会命中，降低误报。
     */
    const addApp = (fileName) => {
      const base = fileName.replace(/\.app$/i, '').toLowerCase();
      names.add(base);
      const words = base.split(/\s+/);
      if (words.length > 1) {
        names.add(words[words.length - 1]); // "visual studio code" → "code"
        names.add(words[0]);                // "visual studio code" → "visual"
      }
      names.add(base.replace(/\s+/g, ''));
    };

    // 应用可能装在三个位置，漏掉任何一个都会把对应软件判成「已卸载」
    const appDirs = [
      '/Applications',
      '/Applications/Utilities',
      path.join(home(), 'Applications'),
      '/Library/Input Methods' // 输入法装在这里（如 WeType.app、Chatterfly.app）
    ];
    const appPaths = [];
    for (const dir of appDirs) {
      let list;
      try {
        list = await fsp.readdir(dir, { withFileTypes: true });
      } catch (e) {
        continue;
      }
      for (const d of list) {
        if (!d.isDirectory() || !/\.app$/i.test(d.name)) continue;
        addApp(d.name);
        appPaths.push(path.join(dir, d.name));
      }
    }

    // 并发读 bundle id，约 100 个应用在 1 秒内完成
    let cursor = 0;
    const worker = async () => {
      while (cursor < appPaths.length) {
        const p = appPaths[cursor++];
        const id = await readBundleId(p);
        if (id) bundleIds.add(id.toLowerCase());
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));

    /**
     * 包管理器与应用商店装的软件没有 .app，光靠 bundle id 会全部漏掉，
     * 典型后果是 Homebrew（/opt/homebrew，几 GB）被当成残留推荐删除。
     * 这里补上它们的根目录名作为「在用」信号。
     */
    for (const p of ['/opt/homebrew', '/usr/local/Homebrew', '/usr/local/Cellar']) {
      if (exists(p)) { names.add('homebrew'); names.add('brew'); }
    }
  }

  return { names, bundleIds };
}

/**
 * 这些不是「某个已卸载程序」留下的，而是 macOS 自身生成的系统缓存。
 * 它们永远找不到对应的已安装应用，若按「对不上就是残留」处理必然误报，
 * 因此按名字前缀直接排除。
 */
const MAC_SYSTEM_CACHE = [
  'geoservices', 'libcachedimagedata', 'cloudkit', 'com.apple', 'icloud',
  'mds', 'spotlight', 'metadata', 'nsurlsessiond', 'familycircled',
  'com.apple.appstore', 'diagnosticmessages', 'passd', 'shazam',
  'networkserviceproxy', 'locationd', 'weather', 'maps', 'sirikit',
  'passkit', 'animoji', 'memojis', 'siriactions', 'assistant',
  'csxs', 'coresymbolication', 'dyld', 'savedstate'
];

function isMacSystemCache(name) {
  const n = String(name).toLowerCase().replace(/\s+/g, '');
  return MAC_SYSTEM_CACHE.some((k) => n === k || n.startsWith(k));
}

/**
 * 前缀命中：目录名以某个已装应用 bundle id 的厂商段开头。
 *
 * 长尾的辅助进程目录（如 com.tencent.ChatterflyTaskManager、com.tencent.ChatterflyInstaller）
 * 很难逐条维护。但它们的厂商段与主应用一致，而已装 Input Method 的 bundle id 是
 * com.tencent.inputmethod.chatterfly —— 两侧都指向 tencent，说明属于同一厂商的在用软件。
 * 只取「厂商段」而非任意子串，避免 com.foo.bar 误命中 com.barista.baz 这类巧合。
 */
function sharesVendorPrefix(dirName, bundleIds) {
  const n = String(dirName).toLowerCase().replace(/\s+/g, '');
  const seg = n.split('.');
  if (seg.length < 2) return false;
  const vendor = seg.length >= 3 ? seg.slice(0, 2).join('.') : seg[0];
  if (vendor.length < 4) return false;
  for (const rawId of bundleIds) {
    const id = String(rawId).toLowerCase();
    if (id === vendor) return true;
    if (id.startsWith(vendor + '.')) return true;
    if (vendor.startsWith(id + '.')) return true;
  }
  return false;
}

/** 读单个 .app 的 bundle identifier，失败返回 null */
async function readBundleId(appPath) {
  const plist = path.join(appPath, 'Contents', 'Info.plist');
  if (!exists(plist)) return null;
  const r = await run('plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist], 5000);
  if (!r.ok) return null;
  const v = r.text.trim();
  return v && v !== 'null' ? v : null;
}

/**
 * 用 bundle id 判断「这个缓存目录属于某个已安装应用吗」。
 *
 * 为什么必须这么做：macOS 缓存目录名绝大多数就是 bundle id，且与产品显示名毫无字面关联。
 *   IINA.app     → ~/Library/Caches/com.colliderli.iina
 *   Thunder.app  → ~/Library/Caches/com.xunlei.Thunder
 *   Chatbox.app  → ~/Library/Caches/xyz.chatboxapp.app-updater
 *   Lark.app     → ~/Library/Application Support/com.electron.lark.font_workaround
 * 靠名字子串匹配对这四例全部失效，会把正在用的软件判成残留。
 */
function matchesBundleId(dirName, bundleIds) {
  // 去掉空白：目录名常带空格（"G HUB"），bundle id 不含空格（com.logi.ghub）
  const n = String(dirName).toLowerCase().replace(/\s+/g, '');
  if (!n) return false;
  for (const rawId of bundleIds) {
    if (!rawId || rawId.length < 4) continue;
    const id = rawId.toLowerCase().replace(/\s+/g, '');
    if (n === id) return true;                              // 完全一致
    if (n.startsWith(id + '.') || n.startsWith(id + '-')) return true; // 尾部后缀：xxx.ShipIt / xxx-updater
    if (id.startsWith(n + '.') || id.startsWith(n + '-')) return true; // 目录名是 bundle id 的前缀
    if (n.includes('.' + id + '.')) return true;            // 中间包含：com.tencent.workbuddy.mac.BundleMigration
    const tail = id.split('.').pop();                       // 末段：MapForge → com.atlasforge.mapforge
    if (tail && tail.length >= 4 && tail === n) return true;
  }
  return false;
}

/**
 * 容器目录检查。
 *
 * 有些厂商把所有产品塞进同一个容器目录：
 *   com.wondershare.Installer/com.edrawsoft.edrawmax      ← 万兴图示（在用）
 *   com.wondershare.Installer/com.edrawsoft.mindmaster    ← 万兴脑图（在用）
 * 外层目录名既不是 bundle id 也不像任何应用，但里面全是活数据。
 * 只要有一个子目录命中已安装 bundle id，就认定整目录属于在用软件。
 */
async function containerHasInstalled(dir, bundleIds) {
  if (bundleIds.size === 0) return false;
  let list;
  try {
    list = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    return false;
  }
  for (const d of list) {
    if (!d.isDirectory()) continue;
    if (matchesBundleId(d.name, bundleIds)) return true;
  }
  return false;
}

/** 目录名是否"像"某个已安装程序（子串匹配，容忍版本号后缀） */
function matchesInstalled(dirName, installed) {
  // 兼容两种入参：Set（旧）与 {names, bundleIds}（新）
  const pool = installed instanceof Set ? installed : (installed && installed.names) || new Set();
  const n = dirName.toLowerCase().replace(/\s+/g, '');
  for (const inst of pool) {
    const i = inst.replace(/\s+/g, '');
    if (!i) continue;
    if (n === i) return true;
    if (n.startsWith(i) || i.startsWith(n)) return true;
    // 去掉版本/架构后缀再比
    const stripped = n.replace(/[-_ ]?(\d+(\.\d+)*)$/, '').replace(/[-_ ]?(x64|x86|arm64)$/, '');
    if (stripped === i || i.startsWith(stripped)) return true;
  }
  return false;
}

/** 目录内是否有典型缓存结构 */
function hasCacheShape(dirName) {
  return /\b(cache|caches|cacheddata|logs?|temp|tmp|crashpad|gpucache|code cache|blob_storage)\b/i.test(dirName);
}

/**
 * 已知的「活跃软件」目录名白名单。
 *
 * 仅靠「已安装程序列表」做匹配会大量误报，因为：
 *   - macOS 的 /Applications 里是 "Visual Studio Code.app"，而数据目录叫 "Code"
 *   - 很多工具的数据目录名与产品名完全不同（JetBrains → "JetBrains"，但 IDE 本身叫 IntelliJ IDEA）
 *   - Electron 应用的数据目录常以内部代号命名
 *
 * 误报的代价很高：用户可能删掉仍在使用的编辑器配置。
 * 因此这里维护一份「宁可漏判也不错判」的名单，命中即视为在用、不列为残留。
 */
const KNOWN_ACTIVE_DIRS = [
  // 开发工具
  'code', 'cursor', 'windsurf', 'trae', 'jetbrains', 'intellijidea', 'pycharm', 'webstorm', 'goland', 'clion', 'rider', 'datagrip',
  'sublimetext', 'atom', 'vim', 'nvim', 'neovim', 'emacs', 'zed', 'fleet', 'android studio', 'xcode',
  'electron', 'nodejs', 'npm', 'yarn', 'pnpm', 'git', 'github desktop', 'sourcetree', 'postman', 'insomnia', 'docker', 'orbstack',
  'iterm2', 'alacritty', 'kitty', 'warp', 'hyper', 'tabby', 'tmux',
  // 浏览器
  'chrome', 'google', 'firefox', 'safari', 'edge', 'brave', 'arc', 'opera', 'vivaldi', 'chromium',
  // 办公与通讯
  'microsoft', 'office', 'onedrive', 'teams', 'slack', 'zoom', 'dingtalk', 'lark', 'feishu', 'wechat', 'qq', 'telegram', 'discord', 'notion', 'obsidian', 'typora',
  // 创意与媒体
  'adobe', 'figma', 'sketch', 'affinity', 'blender', 'obs', 'spotify', 'vlc', 'iina', 'handbrake', 'davinci',
  // 系统与厂商
  'apple', 'icloud', 'nvidia', 'intel', 'amd', 'realtek', 'logitech', 'razer', 'corsair', 'synology', 'dropbox', 'google drive', 'baidu', 'tencent', 'alibaba', 'aliyun', 'wondershare', 'tdappdesktop',
  // 运行与容器
  'python', 'pip', 'conda', 'anaconda', 'miniconda', 'java', 'maven', 'gradle', 'rust', 'cargo', 'go', 'golang',
  // 本软件自身
  'opslens'
];

function isKnownActive(name) {
  const n = String(name).toLowerCase().replace(/\s+/g, '');
  return KNOWN_ACTIVE_DIRS.some((k) => {
    const kk = k.replace(/\s+/g, '');
    return n === kk || n.startsWith(kk) || kk.startsWith(n);
  });
}

async function scanLeftovers() {
  const installed = await installedProgramNames();
  const bundleIds = installed.bundleIds || new Set();
  const items = [];
  const c = caches();

  // 扫描位置：用户级应用数据目录
  const scanRoots = isWin
    ? [c.local, c.roaming]
    : isMac
      ? [path.join(home(), 'Library', 'Caches'), path.join(home(), 'Library', 'Application Support'), path.join(home(), 'Library', 'Logs')]
      : [c.local, c.caches];

  const seen = new Set();
  for (const root of scanRoots) {
    if (!root || !exists(root)) continue;
    let list;
    try {
      list = await fsp.readdir(root, { withFileTypes: true });
    } catch (e) {
      continue;
    }
    for (const d of list) {
      if (!d.isDirectory()) continue;
      const name = d.name;
      // 跳过明显的系统/厂商目录，减少误报
      if (/^(microsoft|windows|packages|temp|tmp|programs|google|apple|mozilla|nvidia|intel|amd|realtek|adobe|com\.apple)/i.test(name)) continue;
      // 已知活跃软件的目录一律跳过 —— 只靠「已安装列表」匹配误报率太高
      if (isKnownActive(name)) continue;
      // macOS 自身生成的系统缓存，不属于「已卸载程序残留」
      if (isMac && isMacSystemCache(name)) continue;
      // 目录名 == 某个已安装应用的 bundle id（含 ShipIt/updater 后缀）→ 在用
      if (matchesBundleId(name, bundleIds)) continue;
      // 与某个在用应用同厂商的辅助进程目录 → 视为在用
      if (sharesVendorPrefix(name, bundleIds)) continue;
      if (matchesInstalled(name, installed)) continue;

      const full = path.join(root, name);
      if (seen.has(path.resolve(full))) continue;
      seen.add(path.resolve(full));
      if (isProtectedPath(full)) continue;

      const info = await dirSize(full, { maxDepth: 5, maxEntries: 30000 });
      if (info.size < 1 * 1024 * 1024) continue; // 小目录没有清理价值，也降低误报影响

      // 容器目录：外层是厂商名/安装器名，里面的子目录才是真 bundle id
      // 命中即说明整目录属于在用软件，不能判为残留
      if (await containerHasInstalled(full, bundleIds)) continue;

      // 置信度：目录名像缓存 + 体积可观 → high；否则 medium
      const looksCache = hasCacheShape(name);
      let confidence = 'low';
      let reason = '目录名与本机已安装程序不匹配，可能是已卸载程序的残留';
      if (looksCache) {
        confidence = 'high';
        reason = '目录名与本机已安装程序不匹配，且符合缓存目录特征';
      } else if (info.size > 100 * 1024 * 1024) {
        confidence = 'medium';
        reason = '目录名与本机已安装程序不匹配，体积较大，建议确认';
      }

      items.push(candidate({
        id: `leftover:${path.resolve(full)}`,
        name,
        path: full,
        kind: 'dir',
        risk: confidence === 'high' ? 'caution' : confidence === 'medium' ? 'caution' : 'risky',
        reason,
        size: info.size,
        app: 'leftover',
        extra: { confidence, files: info.files, parent: root }
      }));
    }
  }

  // 注册表残留（仅 Windows）
  let registry = [];
  if (isWin) {
    registry = await scanRegistryOrphans();
  }

  items.sort((a, b) => b.size - a.size);
  const dirTotal = items.reduce((s, c) => s + c.size, 0);

  return {
    items,
    registry,
    byConfidence: {
      high: items.filter((i) => i.extra.confidence === 'high').length,
      medium: items.filter((i) => i.extra.confidence === 'medium').length,
      low: items.filter((i) => i.extra.confidence === 'low').length
    },
    total: dirTotal,
    totalText: fmtBytes(dirTotal),
    scannedRoots: scanRoots
  };
}

/* ------------------------------------------------------------------ */
/* 7. 垃圾清理                                                         */
/* ------------------------------------------------------------------ */

/**
 * 快速扫描：只碰确定安全的位置（临时目录、缩略图缓存、着色器缓存）。
 * 深度扫描：额外包含传递优化、日志、崩溃转储、Windows 更新缓存。
 */
async function scanJunk(opts) {
  const deep = !!(opts && opts.deep);
  const items = [];
  const h = home();

  if (isWin) {
    const win = process.env.SystemRoot || 'C:\\Windows';
    const local = process.env.LOCALAPPDATA || path.join(h, 'AppData', 'Local');

    // 临时文件
    items.push(...await probeDirs([
      { id: 'junk:user-temp', name: '用户临时文件', path: process.env.TEMP || path.join(local, 'Temp'), kind: 'dir', risk: 'caution', reason: '应用运行时产生的临时文件，重启后通常可删', app: 'junk', limits: { maxDepth: 6 } },
      { id: 'junk:win-temp', name: '系统临时文件', path: path.join(win, 'Temp'), kind: 'dir', risk: 'caution', reason: '系统级临时文件，部分文件被占用时会跳过', app: 'junk', limits: { maxDepth: 6 } }
    ]));

    // 缩略图缓存
    items.push(...await probeDirs([
      { id: 'junk:thumbnails', name: '缩略图缓存', path: path.join(local, 'Microsoft', 'Windows', 'Explorer'), kind: 'dir', risk: 'safe', reason: '资源管理器缩略图缓存，删除后会自动重建', app: 'junk', limits: { maxDepth: 3 } }
    ]));

    // DirectX 着色器缓存
    items.push(...await probeDirs([
      { id: 'junk:dxcache', name: 'DirectX 着色器缓存', path: path.join(local, 'D3DSCache'), kind: 'dir', risk: 'safe', reason: '显卡着色器编译缓存，删除后游戏首次启动会重新编译', app: 'junk', limits: { maxDepth: 4 } },
      { id: 'junk:gpucache', name: 'GPU 着色器缓存', path: path.join(local, 'NVIDIA', 'DXCache'), kind: 'dir', risk: 'safe', reason: 'NVIDIA 着色器缓存，可安全删除', app: 'junk', limits: { maxDepth: 4 } }
    ]));

    if (deep) {
      // 传递优化文件（Windows Update 的分发缓存）
      items.push(...await probeDirs([
        { id: 'junk:delivery', name: '传递优化文件', path: path.join(win, 'SoftwareDistribution', 'DeliveryOptimization'), kind: 'dir', risk: 'caution', reason: 'Windows 更新分发缓存，删除不影响已安装更新', app: 'junk', limits: { maxDepth: 4 } },
        { id: 'junk:wupdates', name: 'Windows 更新缓存', path: path.join(win, 'SoftwareDistribution', 'Download'), kind: 'dir', risk: 'caution', reason: '已下载的更新包，安装后即可删除', app: 'junk', limits: { maxDepth: 4 } },
        { id: 'junk:crashdumps', name: '崩溃转储文件', path: path.join(local, 'CrashDumps'), kind: 'dir', risk: 'safe', reason: '程序崩溃时生成的转储文件，仅在排查时需要', app: 'junk', limits: { maxDepth: 3 } },
        { id: 'junk:wer', name: '错误报告缓存', path: path.join(local, 'Microsoft', 'Windows', 'WER'), kind: 'dir', risk: 'safe', reason: 'Windows 错误报告缓存', app: 'junk', limits: { maxDepth: 4 } }
      ]));

      // Defender 可重建缓存（必须在 reason 里说明会重建）
      items.push(...await probeDirs([
        { id: 'junk:defender', name: 'Defender 扫描缓存', path: path.join(process.env.PROGRAMDATA || 'C:\\ProgramData', 'Microsoft', 'Windows Defender', 'Scans'), kind: 'dir', risk: 'caution', reason: '杀毒扫描历史缓存，删除后下次扫描会重建；不影响防护能力', app: 'junk', limits: { maxDepth: 3 } }
      ]));
    }
  } else if (isMac) {
    const lib = path.join(h, 'Library');
    items.push(...await probeDirs([
      { id: 'junk:user-caches', name: '用户缓存', path: path.join(lib, 'Caches'), kind: 'dir', risk: 'caution', reason: '应用缓存目录，删除后应用会重建（部分应用首次启动变慢）', app: 'junk', limits: { maxDepth: 5, maxEntries: 60000 } },
      { id: 'junk:user-logs', name: '用户日志', path: path.join(lib, 'Logs'), kind: 'dir', risk: 'safe', reason: '应用日志，通常可安全删除', app: 'junk', limits: { maxDepth: 5 } },
      { id: 'junk:tmp', name: '临时文件', path: os.tmpdir(), kind: 'dir', risk: 'caution', reason: '系统临时目录，正在使用的文件会自动跳过', app: 'junk', limits: { maxDepth: 4 } }
    ]));
    if (deep) {
      items.push(...await probeDirs([
        { id: 'junk:diagnostics', name: '诊断报告', path: path.join(lib, 'Logs', 'DiagnosticReports'), kind: 'dir', risk: 'safe', reason: '崩溃诊断报告，可安全删除', app: 'junk', limits: { maxDepth: 3 } }
      ]));
    }
  } else {
    items.push(...await probeDirs([
      { id: 'junk:tmp', name: '临时文件', path: '/tmp', kind: 'dir', risk: 'caution', reason: '系统临时目录', app: 'junk', limits: { maxDepth: 4 } }
    ]));
  }

  const total = items.reduce((s, c) => s + c.size, 0);
  return {
    deep,
    items,
    total,
    totalText: fmtBytes(total)
  };
}

/* ------------------------------------------------------------------ */
/* 8. 系统瘦身                                                         */
/* ------------------------------------------------------------------ */

/**
 * 可选系统组件与设置。
 *
 * 这一块只「列出」和「给建议」，真正的卸载/关闭动作通过 DISM、PowerShell
 * 需要管理员权限，因此统一返回 needsAdmin，并把命令原样展示给用户 ——
 * 让用户能看到到底执行了什么，而不是一个黑盒按钮。
 */
async function scanSlimming() {
  const items = [];

  if (isWin) {
    // 休眠文件
    const hiber = path.join(process.env.SystemRoot || 'C:\\Windows', 'hiberfil.sys');
    let hiberSize = 0;
    try {
      hiberSize = (await fsp.lstat(hiber)).size;
    } catch (e) { hiberSize = 0; }

    if (hiberSize > 0) {
      items.push(candidate({
        id: 'slim:hibernate',
        name: '休眠文件 (hiberfil.sys)',
        path: hiber,
        kind: 'cmd',
        risk: 'caution',
        reason: '关闭休眠可释放与内存等量的空间；关闭后将无法使用「休眠」与「快速启动」',
        size: hiberSize,
        app: 'slim',
        extra: {
          needsAdmin: true,
          command: 'powercfg /hibernate off',
          commandUndo: 'powercfg /hibernate on'
        }
      }));
    }

    // 页面文件信息（只展示，不建议删）
    const pagefile = path.join(process.env.SystemRoot || 'C:\\Windows', 'pagefile.sys');
    try {
      const st = await fsp.lstat(pagefile);
      items.push(candidate({
        id: 'slim:pagefile',
        name: '虚拟内存文件 (pagefile.sys)',
        path: pagefile,
        kind: 'info',
        risk: 'risky',
        reason: '不建议删除。可改为「由系统管理大小」来限制体积，但不要直接删除',
        size: st.size,
        app: 'slim',
        extra: { needsAdmin: true, command: null, adviceOnly: true }
      }));
    } catch (e) { /* 无页面文件 */ }

    // 可选功能（DISM 列出已启用但可移除的）
    const dism = await run('dism', ['/Online', '/Get-Features', '/Format:Table'], 30000);
    if (dism.ok) {
      const removable = parseDismFeatures(dism.text);
      for (const f of removable.slice(0, 12)) {
        items.push(candidate({
          id: `slim:feature:${f.name}`,
          name: `系统组件：${f.name}`,
          path: null,
          kind: 'cmd',
          risk: 'caution',
          reason: '已启用的可选系统组件。移除可节省空间，但依赖它的功能会失效',
          size: 0,
          app: 'slim',
          extra: {
            needsAdmin: true,
            command: `dism /Online /Disable-Feature /FeatureName:${f.name} /NoRestart`,
            commandUndo: `dism /Online /Enable-Feature /FeatureName:${f.name} /NoRestart`
          }
        }));
      }
    }

    // Windows 搜索索引（Windows.db）异常膨胀检测
    const searchDb = await findWindowsSearchDb();
    if (searchDb) {
      items.push(candidate({
        id: 'slim:searchindex',
        name: 'Windows 搜索索引 (Windows.db)',
        path: searchDb.path,
        kind: 'cmd',
        risk: 'caution',
        reason: searchDb.oversized
          ? `索引数据库异常膨胀（${fmtBytes(searchDb.size)}），建议重建。重建期间搜索会暂时变慢`
          : `索引数据库当前 ${fmtBytes(searchDb.size)}，体积正常`,
        size: searchDb.size,
        app: 'slim',
        extra: {
          needsAdmin: true,
          oversized: searchDb.oversized,
          command: 'net stop wsearch && del /f /q "%ProgramData%\\Microsoft\\Search\\Data\\Applications\\Windows\\Windows.db" && net start wsearch',
          commandUndo: null,
          adviceOnly: !searchDb.oversized
        }
      }));
    }
  } else if (isMac) {
    // macOS 的时间机器本地快照、系统日志等
    const tm = await run('tmutil', ['listlocalsnapshots', '/'], 15000);
    if (tm.ok && /com\.apple\.TimeMachine/.test(tm.text)) {
      const count = (tm.text.match(/com\.apple\.TimeMachine/g) || []).length;
      items.push(candidate({
        id: 'slim:tm-snapshots',
        name: `时间机器本地快照（${count} 个）`,
        path: null,
        kind: 'cmd',
        risk: 'caution',
        reason: '本地快照占用大量空间。删除后仍可从时间机器备份恢复，但会失去本地即时回滚能力',
        size: 0,
        app: 'slim',
        extra: { needsAdmin: true, command: 'tmutil deletelocalsnapshots /', commandUndo: null, count }
      }));
    }
  }

  return {
    items,
    total: items.reduce((s, c) => s + c.size, 0),
    totalText: fmtBytes(items.reduce((s, c) => s + c.size, 0))
  };
}

/** 解析 DISM 的已启用功能表，挑出可移除的 */
function parseDismFeatures(text) {
  const out = [];
  const lines = String(text).split('\n');
  for (const line of lines) {
    // 格式： Feature Name : Xps-Foundation-Xps-Viewer | State : Enabled
    const m = line.match(/^(.+?)\s*\|\s*(Enabled|已启用)\s*$/i);
    if (m) {
      out.push({ name: m[1].trim(), state: 'Enabled' });
    }
  }
  return out;
}

/** 定位 Windows 搜索索引数据库，并判断是否异常膨胀 */
async function findWindowsSearchDb() {
  const base = path.join(process.env.PROGRAMDATA || 'C:\\ProgramData', 'Microsoft', 'Search', 'Data', 'Applications', 'Windows');
  const db = path.join(base, 'Windows.db');
  try {
    const st = await fsp.lstat(db);
    return {
      path: db,
      size: st.size,
      // 800MB 以上视为膨胀：正常规模通常在 100~400MB
      oversized: st.size > 800 * 1024 * 1024
    };
  } catch (e) {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 9. 旧驱动清理                                                       */
/* ------------------------------------------------------------------ */

/**
 * 识别未被使用的第三方驱动包。
 *
 * 判定依据：pnputil 枚举出的 OEM 驱动中，没有设备正在使用的那些。
 * 保护措施：
 *   - 只处理 oem*.inf（第三方驱动），不碰系统内置驱动
 *   - 备份：先用 pnputil /export-driver 导出到备份目录
 *   - 每个条目都标注设备名与厂商，便于用户判断
 */
async function scanOldDrivers() {
  if (!isWin) {
    return { ok: true, supported: false, items: [], total: 0, totalText: '0 B', note: '此功能仅支持 Windows' };
  }

  const r = await run('pnputil', ['/enum-drivers'], 30000);
  if (!r.ok) {
    return { ok: false, supported: true, items: [], total: 0, totalText: '0 B', reason: '无法枚举驱动，可能需要管理员权限' };
  }

  const drivers = parsePnpDrivers(r.text);

  // 正在使用的驱动：通过已安装设备反查 inf 名
  const inUse = new Set();
  const devs = await run('pnputil', ['/enum-devices', '/drivers'], 40000);
  if (devs.ok) {
    // 输出中含 "Driver Name: oem12.inf" 的段落即为在用
    const re = /oem\d+\.inf/gi;
    let m;
    while ((m = re.exec(devs.text)) !== null) {
      inUse.add(m[0].toLowerCase());
    }
  }

  const items = [];
  for (const d of drivers) {
    if (!/^oem\d+\.inf$/i.test(d.inf)) continue; // 只处理第三方驱动
    const used = inUse.has(d.inf.toLowerCase());
    if (used) continue; // 正在使用的驱动完全不列出，从源头保护

    items.push(candidate({
      id: `driver:${d.inf}`,
      name: `${d.provider || '未知厂商'} — ${d.className || '未分类'}`,
      path: d.inf,
      kind: 'driver',
      risk: 'caution',
      reason: `未被任何设备使用的驱动包（版本 ${d.version || '未知'}）。删除前会自动备份`,
      size: 0,
      app: 'driver',
      extra: {
        inf: d.inf,
        provider: d.provider,
        className: d.className,
        version: d.version,
        date: d.date,
        needsAdmin: true,
        backupCommand: `pnputil /export-driver ${d.inf} <备份目录>`,
        removeCommand: `pnputil /delete-driver ${d.inf} /uninstall`
      }
    }));
  }

  return {
    ok: true,
    supported: true,
    items,
    inUseCount: inUse.size,
    totalDrivers: drivers.length,
    total: 0,
    totalText: `${items.length} 个待清理驱动包`
  };
}

/** 解析 pnputil /enum-drivers 的输出 */
function parsePnpDrivers(text) {
  const out = [];
  // 段落以 "发布名称:" / "Published Name:" 开头
  const blocks = String(text).split(/\n\s*\n/);
  for (const b of blocks) {
    const inf = (b.match(/(?:发布名称|Published Name)\s*:\s*(\S+\.inf)/i) || [])[1];
    if (!inf) continue;
    out.push({
      inf,
      provider: (b.match(/(?:提供程序名称|Provider Name)\s*:\s*(.+)/i) || [])[1]?.trim() || null,
      className: (b.match(/(?:类名称|Class Name)\s*:\s*(.+)/i) || [])[1]?.trim() || null,
      version: (b.match(/(?:驱动程序版本|Driver Version)\s*:\s*(.+)/i) || [])[1]?.trim() || null,
      date: null
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 10. 注册表管理                                                      */
/* ------------------------------------------------------------------ */

/**
 * 孤立注册表引用检测。
 *
 * 只检查「高置信度」的三类位置，避免误删：
 *   1. Uninstall 项指向的安装目录已不存在
 *   2. App Paths 指向的 exe 已不存在
 *   3. 启动项指向的文件已不存在
 * 每一条都带证据（缺失的具体路径），并支持备份后删除。
 */
async function scanRegistryOrphans() {
  if (!isWin) return [];

  const items = [];

  // 1) 卸载项：InstallLocation 指向的目录不存在
  const uninstallRoots = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
  ];
  for (const root of uninstallRoots) {
    const r = await run('reg', ['query', root, '/s'], 30000);
    if (!r.ok) continue;
    for (const block of parseRegBlocks(r.text)) {
      const loc = block.values.InstallLocation;
      if (!loc || loc.length < 4) continue;
      if (exists(loc)) continue;
      // 目录不存在 → 孤立项
      items.push(candidate({
        id: `reg:uninstall:${block.key}`,
        name: block.values.DisplayName || block.key.split('\\').pop(),
        path: block.key,
        kind: 'registry',
        risk: 'caution',
        reason: `安装目录已不存在：${loc}`,
        size: 0,
        app: 'registry',
        extra: { hkey: block.key, evidence: loc, type: 'uninstall' }
      }));
    }
  }

  // 2) App Paths：指向的 exe 不存在
  for (const root of ['HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths', 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths']) {
    const r = await run('reg', ['query', root, '/s'], 20000);
    if (!r.ok) continue;
    for (const block of parseRegBlocks(r.text)) {
      const def = block.values[''];
      if (!def) continue;
      const exe = String(def).replace(/^"|"$/g, '').split('"')[0];
      if (!exe || exe.length < 4) continue;
      if (exists(exe)) continue;
      items.push(candidate({
        id: `reg:apppath:${block.key}`,
        name: block.key.split('\\').pop(),
        path: block.key,
        kind: 'registry',
        risk: 'caution',
        reason: `可执行文件已不存在：${exe}`,
        size: 0,
        app: 'registry',
        extra: { hkey: block.key, evidence: exe, type: 'apppath' }
      }));
    }
  }

  // 3) 启动项：指向的文件不存在
  const runKeys = [
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run',
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run'
  ];
  for (const key of runKeys) {
    const r = await run('reg', ['query', key], 15000);
    if (!r.ok) continue;
    const block = parseRegBlocks(r.text)[0];
    if (!block) continue;
    for (const [name, val] of Object.entries(block.values)) {
      if (!name || !val) continue;
      const exe = String(val).replace(/^"|"$/g, '').split('"')[0].split(' ')[0];
      if (!exe || !/^[A-Za-z]:\\/.test(exe)) continue;
      if (exists(exe)) continue;
      items.push(candidate({
        id: `reg:run:${key}:${name}`,
        name: `启动项：${name}`,
        path: `${key}\\${name}`,
        kind: 'registry',
        risk: 'caution',
        reason: `启动项指向的程序已不存在：${exe}`,
        size: 0,
        app: 'registry',
        extra: { hkey: key, valueName: name, evidence: exe, type: 'run' }
      }));
    }
  }

  return dedupe(items);
}

/** 解析 reg query 输出为 [{key, values}] */
function parseRegBlocks(text) {
  const blocks = [];
  let cur = null;
  for (const line of String(text).split('\n')) {
    const t = line.trimEnd();
    if (/^HKEY_|^HKLM\\|^HKCU\\|^HKCR\\|^HKU\\/i.test(t.trim())) {
      cur = { key: t.trim(), values: {} };
      blocks.push(cur);
      continue;
    }
    if (!cur) continue;
    const m = t.match(/^\s{2,}(.+?)\s{2,}REG_\w+\s{2,}(.*)$/);
    if (m) {
      cur.values[m[1].trim()] = m[2].trim();
    }
  }
  return blocks;
}

/* ------------------------------------------------------------------ */
/* 11. 社交软件清理                                                    */
/* ------------------------------------------------------------------ */

/**
 * 微信 / QQ / 钉钉 / 飞书 等客户端的缓存目录。
 *
 * 关键点：这些软件的「缓存」和「聊天记录」经常混在同一个大目录下，
 * 因此这里只列明确的缓存/图片/视频/日志子目录，绝不整目录删除。
 * 每个候选的 reason 都会写清楚「不影响聊天记录」或「会重新下载」。
 */
const SOCIAL_APPS = [
  {
    key: 'wechat',
    name: '微信',
    win: [
      { rel: 'Documents/WeChat Files', sub: ['FileStorage/Cache', 'FileStorage/Video', 'FileStorage/File'], note: '聊天中收发过的文件与视频缓存' },
      { rel: 'AppData/Roaming/Tencent/WeChat/All Users/config', note: '微信客户端配置缓存' }
    ],
    mac: [
      { rel: 'Library/Containers/com.tencent.xinWeChat/Data/Library/Application Support/com.tencent.xinWeChat', sub: ['Cache', 'Video'], note: '微信缓存与视频' }
    ]
  },
  {
    key: 'qq',
    name: 'QQ',
    win: [
      { rel: 'Documents/Tencent Files', sub: ['FileRecv', 'Video'], note: 'QQ 接收的文件与视频' },
      { rel: 'AppData/Roaming/Tencent/QQ', sub: ['Temp'], note: 'QQ 临时文件' }
    ],
    mac: [
      { rel: 'Library/Containers/com.tencent.qq/Data/Library/Application Support/QQ', sub: ['Cache'], note: 'QQ 缓存' }
    ]
  },
  {
    key: 'dingtalk',
    name: '钉钉',
    win: [
      { rel: 'AppData/Roaming/DingTalk', sub: ['media_cache', 'ImageCache', 'logs'], note: '钉钉媒体缓存与日志' }
    ],
    mac: [
      { rel: 'Library/Application Support/DingTalkMac', sub: ['Cache', 'logs'], note: '钉钉缓存与日志' }
    ]
  },
  {
    key: 'feishu',
    name: '飞书',
    win: [
      { rel: 'AppData/Roaming/LarkShell', sub: ['sdk_storage', 'cache', 'logs'], note: '飞书缓存与日志' },
      { rel: 'AppData/Local/Lark', sub: ['cache'], note: '飞书本地缓存' }
    ],
    mac: [
      { rel: 'Library/Application Support/LarkShell', sub: ['sdk_storage', 'cache', 'logs'], note: '飞书缓存与日志' }
    ]
  },
  {
    key: 'telegram',
    name: 'Telegram',
    win: [{ rel: 'AppData/Roaming/Telegram Desktop/tdata', sub: ['user_data/cache'], note: 'Telegram 媒体缓存' }],
    mac: [{ rel: 'Library/Application Support/Telegram Desktop/tdata', sub: ['user_data/cache'], note: 'Telegram 媒体缓存' }]
  },
  {
    key: 'discord',
    name: 'Discord',
    win: [{ rel: 'AppData/Roaming/discord/Cache', note: 'Discord 缓存' }, { rel: 'AppData/Roaming/discord/Code Cache', note: 'Discord 代码缓存' }],
    mac: [{ rel: 'Library/Application Support/discord/Cache', note: 'Discord 缓存' }, { rel: 'Library/Application Support/discord/Code Cache', note: 'Discord 代码缓存' }]
  }
];

async function scanSocial() {
  const key = isWin ? 'win' : 'mac';
  const groups = [];

  for (const app of SOCIAL_APPS) {
    const defs = [];
    for (const entry of app[key] || []) {
      const base = path.join(home(), entry.rel.replace(/\//g, path.sep));
      if (!exists(base)) continue;

      if (entry.sub && entry.sub.length > 0) {
        for (const s of entry.sub) {
          const p = path.join(base, s.replace(/\//g, path.sep));
          defs.push({
            id: `social:${app.key}:${entry.rel}:${s}`,
            name: `${app.name} · ${s.split('/').pop()}`,
            path: p,
            kind: 'dir',
            risk: 'caution',
            reason: `${entry.note}。删除后需要的文件会重新下载，聊天记录不受影响`,
            app: app.key,
            limits: { maxDepth: 5, maxEntries: 40000 }
          });
        }
      } else {
        defs.push({
          id: `social:${app.key}:${entry.rel}`,
          name: `${app.name} · 缓存`,
          path: base,
          kind: 'dir',
          risk: 'caution',
          reason: `${entry.note}。删除后会自动重建`,
          app: app.key,
          limits: { maxDepth: 4, maxEntries: 40000 }
        });
      }
    }

    const found = await probeDirs(defs);
    if (found.length === 0) continue;
    const total = found.reduce((s, c) => s + c.size, 0);
    groups.push({
      key: app.key,
      name: app.name,
      total,
      totalText: fmtBytes(total),
      items: found.map((c) => Object.assign(c, { group: app.key, groupName: app.name }))
    });
  }

  const total = groups.reduce((s, g) => s + g.total, 0);
  return { groups, total, totalText: fmtBytes(total) };
}

/* ------------------------------------------------------------------ */
/* 3. 运行库安装/卸载助手                                              */
/* ------------------------------------------------------------------ */

/**
 * 运行库的「可安装包」指引与已装版本核对。
 * 卸载这里只做「列出可卸载项」，实际卸载走系统卸载程序 —— 直接静默卸载 VC++ 运行库
 * 会让依赖它的软件崩掉，风险远高于收益。
 */
async function scanRuntimeTools() {
  const { detectRuntimes } = require('./runtime');
  let detail = null;
  try {
    detail = await detectRuntimes(true);
  } catch (e) {
    detail = null;
  }

  const installable = isWin
    ? [
        { name: 'Visual C++ 2015-2022 Redistributable (x64)', url: 'https://aka.ms/vs/17/release/vc_redist.x64.exe', note: '绝大多数软件依赖此运行库' },
        { name: 'Visual C++ 2015-2022 Redistributable (x86)', url: 'https://aka.ms/vs/17/release/vc_redist.x86.exe', note: '32 位程序需要' },
        { name: '.NET Desktop Runtime 8', url: 'https://dotnet.microsoft.com/download/dotnet/8.0', note: '新版 .NET 桌面程序需要' },
        { name: 'DirectX 最终用户运行时', url: 'https://www.microsoft.com/download/details.aspx?id=35', note: '补全 DirectX 9.0c 等旧组件' }
      ]
    : [];

  return {
    detail,
    installable,
    /** 卸载仅提供「打开系统卸载面板」的入口，不提供静默卸载 */
    canUninstall: false,
    uninstallHint: isWin
      ? '运行库卸载请使用「设置 → 应用 → 已安装的应用」或「程序和功能」，避免静默卸载导致其他软件不可用'
      : 'macOS 无独立运行库概念，依赖随应用打包'
  };
}

/* ------------------------------------------------------------------ */
/* 一键加速                                                            */
/* ------------------------------------------------------------------ */

/**
 * 汇总「可以立刻做的事」，用于首页一键加速。
 *
 * 只统计安全项（safe/caution 的缓存类），不包含：
 *   - 模型文件（删了要重下几十 GB）
 *   - 注册表（需要逐条判断）
 *   - 驱动（需要管理员 + 备份流程）
 * 这样「一键加速」才是可以无条件点的按钮。
 */
async function scanBoost() {
  const [junk, ai, social] = await Promise.all([
    scanJunk({ deep: false }),
    scanAiTools(),
    scanSocial()
  ]);

  const parts = [];
  for (const it of junk.items) parts.push(it);
  for (const g of ai.groups) parts.push(...g.items);
  for (const g of social.groups) parts.push(...g.items);

  // 一键加速只取 safe 级别的，caution 交给用户逐项确认
  const safe = parts.filter((p) => p.risk === 'safe');
  const caution = parts.filter((p) => p.risk === 'caution');

  const totalSafe = safe.reduce((s, c) => s + c.size, 0);
  const totalCaution = caution.reduce((s, c) => s + c.size, 0);

  return {
    safeItems: safe,
    cautionItems: caution,
    safeTotal: totalSafe,
    safeTotalText: fmtBytes(totalSafe),
    cautionTotal: totalCaution,
    cautionTotalText: fmtBytes(totalCaution),
    // 预估收益：把可释放空间换算成「相当于多少张照片/多少分钟视频」更直观
    estimate: {
      photos: Math.round(totalSafe / (4 * 1024 * 1024)),
      videos: Math.round(totalSafe / (200 * 1024 * 1024)),
      music: Math.round(totalSafe / (5 * 1024 * 1024))
    }
  };
}

/* ------------------------------------------------------------------ */
/* 统一执行入口                                                        */
/* ------------------------------------------------------------------ */

/**
 * 执行清理。
 * @param {Array<string>} ids  要处理的候选 id
 * @param {object} opts  { dryRun, permanent, backupDir }
 *
 * 安全措施：
 *   1. 每条路径重新过 isProtectedPath（不信任调用方）
 *   2. driver / registry / cmd 类走各自的安全流程，不直接删文件
 *   3. 任何一步失败都单独记录，不因一条失败中断全部
 *   4. 返回逐条结果，供界面显示「成功 n 条 / 失败 m 条」与失败原因
 */
async function execute(ids, opts, catalog) {
  const o = opts || {};
  const results = [];
  const list = catalog || [];

  // 空请求视为无效调用：界面上「清理所选」在无勾选时本就该是禁用的，
  // 这里再挡一层，避免上层误传空数组时无声成功、让用户以为已经清理过。
  if (!Array.isArray(ids) || ids.length === 0) {
    return {
      ok: false,
      reason: 'no_items',
      total: 0, success: 0, failed: 0,
      freedBytes: 0, freedText: fmtBytes(0),
      results: []
    };
  }

  for (const id of ids || []) {
    const item = list.find((c) => c.id === id);
    if (!item) {
      results.push({ id, ok: false, reason: 'not_found' });
      continue;
    }

    if (item.kind === 'registry') {
      results.push(await handleRegistryItem(item, o));
      continue;
    }
    if (item.kind === 'driver') {
      results.push(await handleDriverItem(item, o));
      continue;
    }
    if (item.kind === 'cmd') {
      results.push({
        id,
        ok: false,
        reason: 'needs_manual',
        command: item.extra && item.extra.command,
        message: '该操作需在管理员终端中执行，已给出命令'
      });
      continue;
    }
    if (item.kind === 'info') {
      results.push({ id, ok: false, reason: 'info_only', message: '仅提示，不执行删除' });
      continue;
    }

    if (!item.path) {
      results.push({ id, ok: false, reason: 'no_path' });
      continue;
    }

    const r = await removePath(item.path, {
      dryRun: o.dryRun,
      permanent: o.permanent,
      trash: o.trash
    });
    results.push(Object.assign({ id, name: item.name, size: item.size }, r));
  }

  const okCount = results.filter((r) => r.ok).length;
  const bytes = results.filter((r) => r.ok).reduce((s, r) => s + (r.bytes || 0), 0);

  return {
    ok: true,
    dryRun: !!o.dryRun,
    total: results.length,
    success: okCount,
    failed: results.length - okCount,
    freedBytes: bytes,
    freedText: fmtBytes(bytes),
    results
  };
}

/** 注册表项：先导出备份，再删除 */
async function handleRegistryItem(item, o) {
  const extra = item.extra || {};
  if (!extra.hkey) return { id: item.id, ok: false, reason: 'no_hkey' };

  if (o.dryRun) {
    return { id: item.id, ok: true, dryRun: true, name: item.name, command: `reg delete "${extra.hkey}" /f` };
  }

  // 备份
  let backupPath = null;
  if (o.backupDir) {
    try {
      await fsp.mkdir(o.backupDir, { recursive: true });
      const safeName = String(item.name || 'entry').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);
      backupPath = path.join(o.backupDir, `reg-${safeName}-${Date.now()}.reg`);
      const r = await run('reg', ['export', extra.hkey, backupPath, '/y'], 20000);
      if (!r.ok) {
        return { id: item.id, ok: false, reason: 'backup_failed', message: '备份失败，出于安全已中止删除' };
      }
    } catch (e) {
      return { id: item.id, ok: false, reason: 'backup_failed', message: '备份失败，已中止' };
    }
  } else if (!o.allowNoBackup) {
    return { id: item.id, ok: false, reason: 'need_backup_dir', message: '注册表操作必须指定备份目录' };
  }

  const r = await run('reg', ['delete', extra.hkey, '/f'], 20000);
  return {
    id: item.id,
    ok: r.ok,
    name: item.name,
    backupPath,
    message: r.ok ? '已删除（可导入备份恢复）' : r.errText.slice(0, 200)
  };
}

/** 驱动：先导出备份，再删除 */
async function handleDriverItem(item, o) {
  const extra = item.extra || {};
  if (o.dryRun) {
    return { id: item.id, ok: true, dryRun: true, name: item.name, command: extra.removeCommand };
  }
  if (!o.backupDir) {
    return { id: item.id, ok: false, reason: 'need_backup_dir', message: '驱动删除必须先备份' };
  }
  await fsp.mkdir(o.backupDir, { recursive: true }).catch(() => {});
  const exp = await run('pnputil', ['/export-driver', extra.inf, o.backupDir], 40000);
  if (!exp.ok) {
    return { id: item.id, ok: false, reason: 'backup_failed', message: '驱动备份失败，已中止删除' };
  }
  const del = await run('pnputil', ['/delete-driver', extra.inf, '/uninstall'], 40000);
  return {
    id: item.id,
    ok: del.ok,
    name: item.name,
    backupPath: o.backupDir,
    message: del.ok ? '已删除，备份在 ' + o.backupDir : del.errText.slice(0, 200)
  };
}

module.exports = {
  // 扫描
  scanAiTools,
  scanAiModels,
  scanBigFiles,
  scanLeftovers,
  scanJunk,
  scanSlimming,
  scanOldDrivers,
  scanRegistryOrphans,
  scanSocial,
  scanRuntimeTools,
  scanBoost,
  // 执行
  execute,
  removePath,
  // 工具（供测试与主进程复用）
  isProtectedPath,
  isValidScanRoot,
  isKnownActive,
  fmtBytes,
  dirSize,
  parsePnpDrivers,
  parseRegBlocks,
  parseDismFeatures,
  AI_TOOLS,
  SOCIAL_APPS
};
