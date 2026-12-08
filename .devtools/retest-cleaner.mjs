/**
 * 清理引擎修复复测
 *
 * 验证四件事：
 *   1. 残留识别误报是否消除（Code / electron / JetBrains 等在用软件不应出现在列表）
 *   2. 大文件扫描是否已能正常返回（此前 invalid_root）
 *   3. 白名单 isProtectedPath 是否仍然正确
 *   4. 一键加速 scanBoost 是否能跑通
 */
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const C = require(path.join(__dirname, '..', 'cleaner.js'));

const fmt = (n) => {
  if (!Number.isFinite(n)) return 'n/a';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return v.toFixed(i === 0 ? 0 : 1) + ' ' + u[i];
};
const line = (s = '') => console.log(s);
const hr = (t) => { line(); line('='.repeat(12) + ' ' + t + ' ' + '='.repeat(Math.max(0, 40 - t.length))); };

/* ---------- 1. 白名单 ---------- */
hr('白名单 isProtectedPath');
const mustProtect = [
  '/System', '/System/Volumes/Data', '/System/Library/Fonts',
  '/usr/bin', '/usr/local/bin', '/bin', '/sbin', '/etc', '/var/db',
  '/Library/Fonts', '/Applications/Safari.app', '/Applications',
  '/private/etc', '/dev', '/cores',
];
const mustAllow = [
  '/tmp', '/tmp/opslens-test', '/Users/x/Library/Caches/foo',
  '/Users/x/Downloads', '/private/tmp/abc',
];
let bad = 0;
for (const p of mustProtect) {
  const r = C.isProtectedPath(p);
  if (!r) { bad++; line(`  ✗ 未保护: ${p}`); }
}
for (const p of mustAllow) {
  const r = C.isProtectedPath(p);
  if (r) { bad++; line(`  ✗ 误保护: ${p}`); }
}
line(`  受保护用例 ${mustProtect.length} 个，放行用例 ${mustAllow.length} 个，失败 ${bad} 个`);

const roots = ['/System', '/', '/Users/' + require('os').userInfo().username, '/tmp'];
for (const r of roots) line(`  isValidScanRoot("${r}") = ${C.isValidScanRoot(r)}`);

/* ---------- 2. 残留识别 ---------- */
hr('残留识别 scanLeftovers');
const t0 = Date.now();
const lo = await C.scanLeftovers();
line(`  耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
line(`  条目 ${lo.items.length} 合计 ${lo.totalText}`);
line(`  置信度 ${JSON.stringify(lo.byConfidence)}`);
line(`  扫描位置: ${lo.scannedRoots.join(' , ')}`);
const WATCH = ['code', 'electron', 'jetbrains', 'wondershare',
  'tdappdesktop', 'cursor', 'trae', 'windsurf'];
line('  --- 前 15 条 ---');
for (const it of lo.items.slice(0, 15)) {
  line(`  ${String(it.extra.confidence).padEnd(7)} ${fmt(it.size).padStart(9)}  ${it.name}`);
}
line('  --- 重点监视项（应全部缺席）---');
for (const w of WATCH) {
  const hit = lo.items.find((i) => String(i.name).toLowerCase().includes(w));
  line(`  ${hit ? '✗ 仍误报' : '✓ 已排除'} ${w}` + (hit ? ` -> ${hit.path}` : ''));
}

/* ---------- 3. 大文件扫描 ---------- */
hr('大文件扫描 scanBigFiles');
const t1 = Date.now();
const bf = await C.scanBigFiles({ minSize: 200 * 1024 * 1024, limit: 20 });
line(`  耗时 ${((Date.now() - t1) / 1000).toFixed(1)}s`);
if (bf.ok === false) {
  line(`  ✗ 失败: ${bf.reason}`);
} else {
  line(`  根目录 ${bf.root}`);
  line(`  条目 ${bf.items.length} 合计 ${bf.totalText}`);
  for (const it of bf.items.slice(0, 12)) {
    line(`  ${String(it.risk).padEnd(8)} ${fmt(it.size).padStart(9)}  ${it.path}`);
  }
}

/* ---------- 4. 其他扫描器 ---------- */
hr('其他扫描器');
for (const [label, fn, arg] of [
  ['垃圾清理', () => C.scanJunk({ deep: false }), null],
  ['系统瘦身', () => C.scanSlimming(), null],
  ['旧驱动', () => C.scanOldDrivers(), null],
  ['注册表', () => C.scanRegistryOrphans(), null],
  ['社交软件', () => C.scanSocial(), null],
  ['AI 工具', () => C.scanAiTools(), null],
  ['AI 模型', () => C.scanAiModels(), null],
  ['运行库', () => C.scanRuntimeTools(), null],
  ['一键加速', () => C.scanBoost(), null],
]) {
  try {
    const r = await fn();
    const n = Array.isArray(r) ? r.length : (r.items ? r.items.length : (r.groups ? r.groups.length : '?'));
    const total = (r && r.totalText) ? r.totalText : '';
    line(`  ${label.padEnd(6)} 条目 ${String(n).padStart(4)}  ${total}`);
  } catch (e) {
    line(`  ${label.padEnd(6)} ✗ 抛错: ${e.message}`);
  }
}

/* ---------- 5. dryRun ---------- */
hr('execute dryRun');
try {
  const sample = lo.items.slice(0, 3).map((i) => i.id);
  if (sample.length) {
    const r = await C.execute(sample, { dryRun: true }, lo.items);
    line(`  dryRun 返回: ${JSON.stringify(r).slice(0, 400)}`);
  } else {
    line('  无样本可测');
  }
} catch (e) {
  line(`  ✗ 抛错: ${e.message}`);
}

line();
line('复测结束');
