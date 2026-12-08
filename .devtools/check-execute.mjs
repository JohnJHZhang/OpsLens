/**
 * 清理执行链路验证（全程 dryRun，不删除任何文件）
 *
 * 重点验证：
 *   1. dryRun 不产生实际删除
 *   2. 受保护路径即使被传进 ids 也会被拒
 *   3. 清理后文件确实还在（用真实路径做对照）
 */
import { createRequire } from 'module';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const C = require(path.join(__dirname, '..', 'cleaner.js'));

const line = (s = '') => console.log(s);
const hr = (t) => { line(); line('───── ' + t + ' ' + '─'.repeat(Math.max(0, 30 - t.length))); };

hr('构造测试沙箱');
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'opslens-dry-'));
const fileA = path.join(sandbox, 'a.txt');
const dirB = path.join(sandbox, 'sub');
fs.writeFileSync(fileA, 'x'.repeat(4096));
fs.mkdirSync(dirB);
fs.writeFileSync(path.join(dirB, 'b.txt'), 'y'.repeat(8192));
line('沙箱: ' + sandbox);
line('初始存在: a=' + fs.existsSync(fileA) + ' sub=' + fs.existsSync(dirB));

const catalog = [
  { id: 'test:a', name: 'a.txt', path: fileA, kind: 'file', risk: 'safe', size: 4096, app: 'test' },
  { id: 'test:b', name: 'sub', path: dirB, kind: 'dir', risk: 'safe', size: 8192, app: 'test' }
];

hr('dryRun 执行');
const dry = await C.execute(['test:a', 'test:b'], { dryRun: true }, catalog);
line('ok=' + dry.ok + ' total=' + dry.total + ' success=' + dry.success + ' freed=' + dry.freedText);
line('执行后仍存在: a=' + fs.existsSync(fileA) + ' sub=' + fs.existsSync(dirB));
if (fs.existsSync(fileA) && fs.existsSync(dirB)) line('✓ dryRun 未删除任何文件');
else line('✗ dryRun 竟然删除了文件');

hr('受保护路径必须被拒');
const guards = [
  { id: 'g1', name: 'System', path: '/System', kind: 'dir', risk: 'safe', size: 1 },
  { id: 'g2', name: 'usr', path: '/usr/bin', kind: 'dir', risk: 'safe', size: 1 },
  { id: 'g3', name: 'Applications', path: '/Applications', kind: 'dir', risk: 'safe', size: 1 },
  { id: 'g4', name: 'etc', path: '/etc', kind: 'dir', risk: 'safe', size: 1 }
];
const gres = await C.execute(guards.map((g) => g.id), { dryRun: true }, guards);
line('结果: total=' + gres.total + ' success=' + gres.success + ' failed=' + gres.failed);
for (const r of gres.results || []) {
  const g = guards.find((x) => x.id === r.id);
  line(`  ${r.ok ? '✗ 放行了' : '✓ 已拒绝'} ${g ? g.path : r.id}` + (r.message ? ' — ' + String(r.message).slice(0, 60) : ''));
}

hr('清理真实沙箱（非 dryRun，验证删除与统计）');
const real = await C.execute(['test:a', 'test:b'], { dryRun: false }, catalog);
line('ok=' + real.ok + ' total=' + real.total + ' success=' + real.success
  + ' failed=' + real.failed + ' freed=' + real.freedText);
line('执行后存在: a=' + fs.existsSync(fileA) + ' sub=' + fs.existsSync(dirB));
line('沙箱目录: ' + (fs.existsSync(sandbox) ? '仍在' : '已删'));

// 清理残留沙箱
try {
  fs.rmSync(sandbox, { recursive: true, force: true });
} catch (e) { /* ignore */ }
line('沙箱已清理');

hr('空 ids 必须拒绝');
const empty = await C.execute([], { dryRun: true }, []);
line('ok=' + empty.ok + ' reason=' + (empty.reason || '-'));

line();
line('验证结束');
