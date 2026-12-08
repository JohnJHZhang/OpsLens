/**
 * 打包完整性守门。
 *
 * 背景：`build.files` 是白名单，没列进去的模块不会被打包。
 * v1.2.0 就漏过 `cleaner.js` —— 开发模式一切正常，
 * 安装后清理功能全废，且不会有任何报错提示，极难排查。
 *
 * 这个脚本做两件事：
 *   1. 扫描所有源码里的 require('./xxx')，核对是否都在 build.files 里
 *   2. 扫 renderer 里引用的脚本文件，核对是否都存在于磁盘
 *
 * 用法：node .devtools/check-package-files.mjs
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const files = pkg.build?.files || [];

const errors = [];
const warns = [];

/* ---------- 1. 主进程模块是否都在 files 里 ---------- */
const mainFiles = readdirSync(root).filter((f) => f.endsWith('.js'));
const required = new Set();

for (const f of mainFiles) {
  const src = readFileSync(join(root, f), 'utf8');
  for (const m of src.matchAll(/require\(\s*['"]\.\/([A-Za-z0-9_-]+)['"]\s*\)/g)) {
    required.add(m[1] + '.js');
  }
}

for (const need of required) {
  if (!files.includes(need)) {
    errors.push(`主进程模块未打入包：${need}（缺失会导致安装后功能失效）`);
  }
}

/* ---------- 2. renderer 引用的脚本是否存在 ---------- */
const htmlPath = join(root, 'renderer', 'index.html');
const html = readFileSync(htmlPath, 'utf8');
const scripts = [...html.matchAll(/<script\s+src=["']([^"']+)["']/g)].map((m) => m[1]);

for (const s of scripts) {
  if (/^https?:/.test(s)) continue;
  const p = join(root, 'renderer', s);
  if (!existsSync(p)) errors.push(`index.html 引用了不存在的脚本：${s}`);
}

// 反向检查：renderer 目录里的 js 有没有被 html 引用（漏引用 = 功能不生效）
const rendererJs = readdirSync(join(root, 'renderer'))
  .filter((f) => f.endsWith('.js'))
  .filter((f) => !scripts.includes(f));

for (const f of rendererJs) {
  warns.push(`renderer/${f} 存在但未被 index.html 引用`);
}

/* ---------- 3. 关键资源 ---------- */
for (const asset of ['build/icon.icns', 'build/icon.ico']) {
  if (!existsSync(join(root, asset))) warns.push(`图标缺失：${asset}`);
}

/* ---------- 输出 ---------- */
console.log(`主进程模块依赖：${required.size} 个`);
console.log(`renderer 脚本引用：${scripts.length} 个\n`);

if (warns.length) {
  console.log('警告：');
  warns.forEach((w) => console.log('  · ' + w));
  console.log();
}

if (errors.length) {
  console.log('错误：');
  errors.forEach((e) => console.log('  ✗ ' + e));
  console.log(`\n打包完整性检查失败：${errors.length} 项`);
  process.exit(1);
}

console.log('打包完整性检查通过');
