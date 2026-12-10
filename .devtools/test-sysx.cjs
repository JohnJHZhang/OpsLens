'use strict';
/**
 * 系统扩展模块解析器单元测试
 * 样本格式取自 launchctl list / Windows 服务查询 / iostat 的真实输出。
 */

const assert = require('assert');
const S = require('../sysx.js');

let pass = 0;
let fail = 0;
function t(n, fn) {
  try {
    fn();
    pass += 1;
    console.log('  ✓ ' + n);
  } catch (e) {
    fail += 1;
    console.log('  ✗ ' + n + '\n    ' + e.message);
  }
}

console.log('\n[1] launchctl list 解析');
const LC = [
  'PID\tStatus\tLabel',
  '-\t0\tcom.apple.SafariBookmarksSyncAgent',
  '584\t0\tcom.apple.logd',
  '-\t78\tcom.apple.xyz.broken',
  '1204\t-\tcom.apple.WindowServer'
].join('\n');

t('识别 4 条服务', () => { assert.strictEqual(S.parseLaunchctlList(LC).length, 4); });
t('PID 为连字符时 running=false', () => {
  const r = S.parseLaunchctlList(LC);
  assert.strictEqual(r[0].running, false);
  assert.strictEqual(r[0].pid, null);
});
t('退出码 78 标记为异常', () => {
  const r = S.parseLaunchctlList(LC);
  const b = r.find((x) => x.label.includes('broken'));
  assert.strictEqual(b.abnormal, true);
  assert.strictEqual(b.lastExitCode, 78);
});
t('退出码 0 不算异常', () => {
  const r = S.parseLaunchctlList(LC);
  const l = r.find((x) => x.label.includes('logd'));
  assert.strictEqual(l.abnormal, false);
});
t('退出码为连字符不误判', () => {
  const r = S.parseLaunchctlList(LC);
  const w = r.find((x) => x.label.includes('WindowServer'));
  assert.strictEqual(w.abnormal, false);
  assert.strictEqual(w.lastExitCode, null);
});
t('空输入安全返回空数组', () => {
  assert.deepStrictEqual(S.parseLaunchctlList(''), []);
});

console.log('\n[2] Windows 服务查询输出解析');
const SC = [
  'SERVICE_NAME: wuauserv',
  'DISPLAY_NAME: Windows Update',
  '        TYPE               : 20  WIN32_SHARE_PROCESS',
  '        STATE              : 4  RUNNING',
  '        WIN32_EXIT_CODE    : 0  (0x0)',
  '',
  'SERVICE_NAME: BITS',
  'DISPLAY_NAME: Background Intelligent Transfer Service',
  '        STATE              : 1  STOPPED',
  '',
  'SERVICE_NAME: spooler',
  'DISPLAY_NAME: Print Spooler',
  '        STATE              : 6  STOP_PENDING'
].join('\n');

t('识别 3 个服务', () => { assert.strictEqual(S.parseScQuery(SC).length, 3); });
t('运行态正确判定', () => {
  const r = S.parseScQuery(SC);
  assert.strictEqual(r.find((x) => x.label === 'wuauserv').running, true);
});
t('已停止不误判为异常', () => {
  const r = S.parseScQuery(SC);
  const b = r.find((x) => x.label === 'BITS');
  assert.strictEqual(b.abnormal, false);
  assert.strictEqual(b.running, false);
});
t('停止中标记为异常', () => {
  const r = S.parseScQuery(SC);
  assert.strictEqual(r.find((x) => x.label === 'spooler').abnormal, true);
});
t('显示名正确提取', () => {
  const r = S.parseScQuery(SC);
  assert.strictEqual(r.find((x) => x.label === 'BITS').displayName, 'Background Intelligent Transfer Service');
});

console.log('\n[3] iostat 输出解析');
const IO = [
  '              disk0               disk3',
  '    KB/t  tps  MB/s     KB/t  tps  MB/s',
  '   18.42   12  0.21    32.10   45  1.41',
  '   22.10   31  0.67    28.55   88  2.45'
].join('\n');

t('取最后一个数据行', () => {
  const r = S.parseIostat(IO);
  assert.strictEqual(r.mbPerSec, 2.45);
  assert.strictEqual(r.tps, 88);
});
t('设备名正确', () => { assert.strictEqual(S.parseIostat(IO).device, 'disk3'); });
t('空输入返回 null', () => { assert.strictEqual(S.parseIostat(''), null); });

console.log('\n[4] 模块结构与降级行为');
(async () => {
  const st = await S.listStartup();
  console.log('  启动项 total=' + st.total + ' byKind=' + JSON.stringify(st.byKind));
  assert.ok(Array.isArray(st.items), '必须返回数组，即使为空');

  const sv = await S.listServices();
  console.log('  服务 total=' + sv.total + ' running=' + sv.running + ' abnormal=' + sv.abnormalCount + ' available=' + sv.available);
  assert.ok(Array.isArray(sv.services));
  assert.strictEqual(typeof sv.abnormalCount, 'number');

  const us = await S.listUsers();
  console.log('  用户=' + us.users.length + ' currentUser=' + us.currentUser + ' sessions=' + us.sessions.length);
  assert.ok(Array.isArray(us.users));

  const sd = await S.inspectStorage();
  console.log('  宗卷=' + sd.volumes.length + ' 物理盘=' + sd.physical.length);
  assert.ok(Array.isArray(sd.volumes));
  assert.ok(Array.isArray(sd.physical));

  console.log('\n' + '─'.repeat(46));
  console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  if (fail > 0) process.exit(1);
})();
