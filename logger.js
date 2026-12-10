'use strict';
/**
 * OpsLens 检测日志
 *
 * 目标：让「刚才到底发生了什么」可回看、可导出。
 * 网络问题是瞬时的，用户报障时现场往往已消失，
 * 因此日志必须持久保存在本地并带时间戳，供事后与 IT / 运营商对齐时间线。
 *
 * 约束：仅记录诊断事件与结论，不记录任何用户内容；上限 500 条，超出后丢弃最旧记录。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const MAX_ENTRIES = 500;

const LEVEL_LABEL = {
  info: '信息',
  warn: '警告',
  error: '异常',
  action: '操作'
};

/**
 * 解析日志文件路径（各平台标准应用数据目录）
 *
 * 为什么不用 os.tmpdir()：
 * 临时目录在重启、系统清理或 macOS 定期清空 /var/folders 后会被删除，
 * 而日志的价值恰恰在于「事后回看」—— 用户报障时往往已重启过机器。
 * 改用各平台惯例位置：
 *   macOS   ~/Library/Application Support/OpsLens/logs/
 *   Windows %APPDATA%\OpsLens\logs\
 *   Linux   ~/.local/share/OpsLens/logs/  （遵循 XDG）
 * 若目录创建失败（权限受限），退回到临时目录并继续工作，不让日志功能拖垮主流程。
 */
function resolveLogPath() {
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  let base;

  if (process.platform === 'darwin') {
    base = path.join(home, 'Library', 'Application Support', 'OpsLens', 'logs');
  } else if (process.platform === 'win32') {
    base = path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'OpsLens', 'logs');
  } else {
    base = path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'OpsLens', 'logs');
  }

  try {
    fs.mkdirSync(base, { recursive: true });
    return path.join(base, 'probe-log.json');
  } catch (e) {
    // 权限受限时退回临时目录，功能降级但不报错
    return path.join(os.tmpdir(), 'opslens-probe-log.json');
  }
}

class ProbeLog {
  constructor(filePath) {
    this.file = filePath || resolveLogPath();
    this.entries = this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.file)) {
        const raw = fs.readFileSync(this.file, 'utf8');
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) return arr.slice(-MAX_ENTRIES);
      }
    } catch (e) {
      /* 文件损坏则从空开始，不影响主流程 */
    }
    return [];
  }

  persist() {
    try {
      fs.writeFileSync(this.file, JSON.stringify(this.entries.slice(-MAX_ENTRIES)), 'utf8');
    } catch (e) {
      /* 写盘失败不阻断诊断 */
    }
  }

  push(level, message, extra) {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      ts: Date.now(),
      level: LEVEL_LABEL[level] ? level : 'info',
      message: String(message || ''),
      extra: extra || null
    };
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) {
      this.entries = this.entries.slice(-MAX_ENTRIES);
    }
    this.persist();
    return entry;
  }

  read() {
    return this.entries.slice().reverse(); // 最新在前
  }

  clear() {
    this.entries = [];
    this.persist();
  }

  toText(entries) {
    const list = entries || this.read();
    const lines = [
      'OpsLens 检测日志',
      `导出时间：${new Date().toLocaleString('zh-CN')}`,
      `记录条数：${list.length}`,
      '─'.repeat(60),
      ''
    ];
    for (const e of list.slice().reverse()) {
      const t = new Date(e.ts);
      const stamp = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ` +
        `${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}`;
      lines.push(`[${stamp}] [${LEVEL_LABEL[e.level] || e.level}] ${e.message}`);
    }
    return lines.join('\n');
  }
}

function pad(n) {
  return String(n).padStart(2, '0');
}

const STATUS_TEXT = {
  ok: '正常',
  suspect: '可疑',
  fail: '异常',
  skipped: '未检测',
  unknown: '未知'
};

module.exports = { ProbeLog, STATUS_TEXT, resolveLogPath };
