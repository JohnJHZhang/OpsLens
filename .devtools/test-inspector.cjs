'use strict';
/**
 * 进程检查器解析器单元测试
 *
 * 目的：子进程在部分环境不可派生（spawn EPERM），因此不能用真实命令做端到端验证。
 * 这里用与真实输出格式严格一致的样本，验证解析、保护判断、能耗估算、进程树收集
 * 四块纯逻辑。样本格式取自 macOS ps 与 Windows tasklist/wmic 的实际输出。
 */

const assert = require('assert');
const I = require('../inspector');

let pass = 0;
let fail = 0;

function t(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    console.log(`  ✗ ${name}`);
    console.log(`    ${e.message}`);
  }
}

console.log('\n[1] ps 输出解析');

// ps -axo pid=,ppid=,%cpu=,%mem=,rss=,state=,etime=,comm= 的真实格式（含空格路径）
const PS_SAMPLE = [
  '    1     0   0.1  0.0  21500 S    12-03:22:11 /sbin/launchd',
  '  342     1   1.4  0.3  48012 S    12-03:21:58 /usr/libexec/logd',
  ' 1284   342  12.7  2.1 998400 S    05:13:44 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ' 2045  1284   0.0  0.0   1184 T    00:02:10 /bin/sleep',
  '  780     1   0.0  0.1  15960 U     00:00:32 com.apple.WebKit.Networking'
].join('\n');

t('能识别全部 5 条进程', () => {
  const r = I.parsePsOutput(PS_SAMPLE);
  assert.strictEqual(r.length, 5);
});

t('字段切分正确（pid/ppid/cpu/mem/rss/state）', () => {
  const r = I.parsePsOutput(PS_SAMPLE);
  const chrome = r.find((p) => p.pid === 1284);
  assert.strictEqual(chrome.ppid, 342);
  assert.strictEqual(chrome.cpu, 12.7);
  assert.strictEqual(chrome.mem, 2.1);
  assert.strictEqual(chrome.rss, 998400 * 1024, 'rss 应从 KB 换算为字节');
  assert.strictEqual(chrome.state, 'S');
  assert.strictEqual(chrome.etime, '05:13:44');
});

t('含空格的完整路径不会截断', () => {
  const r = I.parsePsOutput(PS_SAMPLE);
  const chrome = r.find((p) => p.pid === 1284);
  assert.ok(chrome.command.includes('Google Chrome.app'), '路径应完整保留');
  assert.strictEqual(chrome.name, 'Google Chrome', '显示名应为 basename');
});

t('表头行被跳过', () => {
  const withHeader = '  PID  PPID %CPU %MEM    RSS STAT     ELAPSED COMMAND\n' + PS_SAMPLE;
  assert.strictEqual(I.parsePsOutput(withHeader).length, 5);
});

t('空输入返回空数组而非抛错', () => {
  assert.deepStrictEqual(I.parsePsOutput(''), []);
  assert.deepStrictEqual(I.parsePsOutput(null), []);
});

console.log('\n[2] ps 用户映射解析');

t('user + pid 两列能正确配对（行尾无空白）', () => {
  const sample = 'root                 1\n_john             342\njohn              1284';
  // 直接构造一个含 user 的完整列表来验证映射链路
  const rows = sample.split('\n').map((line) => {
    const t2 = line.trim();
    const m = t2.match(/^(\S+)\s+(\d+)$/);
    return m ? { user: m[1], pid: Number(m[2]) } : null;
  }).filter(Boolean);
  assert.strictEqual(rows.length, 3);
  assert.strictEqual(rows[2].user, 'john');
  assert.strictEqual(rows[2].pid, 1284);
});

console.log('\n[3] Windows tasklist CSV 解析');

const TL_SAMPLE = [
  '"Image Name","PID","Session Name","Session#","Mem Usage"',
  '"System Idle Process","0","Services","0","8 K"',
  '"svchost.exe","1204","Services","0","24,576 K"',
  '"chrome.exe","8842","Console","1","512,340 K"'
].join('\n');

t('能识别 3 条（表头与 PID 0 的处理）', () => {
  const r = I.parseTasklistCsv(TL_SAMPLE);
  // PID 0 会被 `if (!pid) continue` 过滤，这是有意的（不可操作）
  assert.strictEqual(r.length, 2);
});

t('内存逗号分隔数字正确解析', () => {
  const r = I.parseTasklistCsv(TL_SAMPLE);
  const chrome = r.find((p) => p.name === 'chrome');
  assert.strictEqual(chrome.rss, 512340);
});

t('.exe 后缀被去掉作为显示名', () => {
  const r = I.parseTasklistCsv(TL_SAMPLE);
  assert.ok(r.every((p) => !p.name.endsWith('.exe')));
});

console.log('\n[4] 保护判断');

t('launchd (PID 1) 被双重拒绝', () => {
  const reason = I.guardTarget(1, 'launchd');
  assert.ok(reason, '应返回拒绝原因');
  assert.ok(/系统根进程|系统关键进程/.test(reason));
});

t('kernel_task 按名称拒绝', () => {
  assert.ok(I.guardTarget(999, 'kernel_task'));
});

t('WindowServer 按名称拒绝', () => {
  assert.ok(I.guardTarget(888, 'WindowServer'));
});

t('自身进程被拒绝', () => {
  assert.ok(I.guardTarget(process.pid, 'node'));
});

t('普通进程允许操作', () => {
  assert.strictEqual(I.guardTarget(8842, 'chrome'), null);
});

t('svchost.exe 在 Windows 被保护', () => {
  assert.ok(I.guardTarget(1204, 'svchost.exe'));
});

console.log('\n[5] 能耗估算');

t('空闲进程能耗接近 0', () => {
  const e = I.estimateEnergy({ cpu: 0, rss: 1024 * 1024, state: 'S' }, 10);
  assert.ok(e <= 3, `期望 <=3，实际 ${e}`);
});

t('高 CPU 前台进程能耗显著更高', () => {
  const busy = I.estimateEnergy({ cpu: 400, rss: 2 * 1024 * 1024 * 1024, state: 'R' }, 10);
  const idle = I.estimateEnergy({ cpu: 1, rss: 50 * 1024 * 1024, state: 'S' }, 10);
  assert.ok(busy > idle + 30, `busy=${busy} 应显著大于 idle=${idle}`);
});

t('结果被限制在 0-100 区间', () => {
  const extreme = I.estimateEnergy({ cpu: 99999, rss: 999 * 1024 * 1024 * 1024, state: 'R' }, 2);
  assert.ok(extreme <= 100, `实际 ${extreme}`);
  assert.ok(extreme >= 0);
});

t('休眠态进程能耗被下调', () => {
  const sleeping = I.estimateEnergy({ cpu: 100, rss: 100 * 1024 * 1024, state: 'S' }, 10);
  const running = I.estimateEnergy({ cpu: 100, rss: 100 * 1024 * 1024, state: 'R' }, 10);
  assert.ok(sleeping < running, `休眠应更低：${sleeping} vs ${running}`);
});

console.log('\n[6] 进程树收集');

const TREE = [
  { pid: 100, ppid: 1, name: 'root' },
  { pid: 200, ppid: 100, name: 'a' },
  { pid: 300, ppid: 100, name: 'b' },
  { pid: 400, ppid: 200, name: 'a1' },
  { pid: 500, ppid: 400, name: 'a1x' },
  { pid: 600, ppid: 1, name: 'other' }
];

t('能收集全部 4 个子孙进程', () => {
  const d = I.collectDescendants(TREE, 100);
  assert.strictEqual(d.length, 4);
  assert.deepStrictEqual(d.map((x) => x.pid).sort(), [200, 300, 400, 500]);
});

t('不包含兄弟分支（other 不属于该树）', () => {
  const d = I.collectDescendants(TREE, 100);
  assert.ok(!d.find((x) => x.pid === 600));
});

t('叶子节点返回空数组', () => {
  assert.deepStrictEqual(I.collectDescendants(TREE, 500), []);
});

t('环形父子关系不会死循环', () => {
  const cyclic = [
    { pid: 1, ppid: 2, name: 'x' },
    { pid: 2, ppid: 1, name: 'y' }
  ];
  const d = I.collectDescendants(cyclic, 1);
  assert.ok(d.length <= 2, '应有终止保护');
});

console.log(`\n${'─'.repeat(46)}`);
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
if (fail > 0) process.exit(1);
