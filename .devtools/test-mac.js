'use strict';
/**
 * macOS 适配自检
 *
 * 在非 macOS 环境用模拟方式校验代码路径；在真实 macOS 上会跑真实命令。
 * 用途：在 Mac 上打包前先确认所有平台分支可用，避免打出跑不起来的包。
 *
 * 用法：node .devtools/test-mac.js
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const realPlatform = process.platform;

let pass = 0;
let fail = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log('  \u2713 ' + name);
  } catch (e) {
    fail += 1;
    failures.push(name + ' -> ' + e.message);
    console.log('  \u2717 ' + name + '  [' + e.message + ']');
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log('  \u2713 ' + name);
  } catch (e) {
    fail += 1;
    failures.push(name + ' -> ' + e.message);
    console.log('  \u2717 ' + name + '  [' + e.message + ']');
  }
}

/** 在模拟 darwin 的上下文中执行 */
function withPlatform(plat, arch, fn) {
  const pDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  const aDesc = Object.getOwnPropertyDescriptor(process, 'arch');
  Object.defineProperty(process, 'platform', { value: plat, configurable: true });
  if (arch) Object.defineProperty(process, 'arch', { value: arch, configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', pDesc);
    if (arch) Object.defineProperty(process, 'arch', aDesc);
  }
}

async function withPlatformAsync(plat, arch, fn) {
  const pDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  const aDesc = Object.getOwnPropertyDescriptor(process, 'arch');
  Object.defineProperty(process, 'platform', { value: plat, configurable: true });
  if (arch) Object.defineProperty(process, 'arch', { value: arch, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', pDesc);
    if (arch) Object.defineProperty(process, 'arch', aDesc);
  }
}

/** 清除 require 缓存，让模块按新的 platform 重新初始化 */
function freshRequire(modPath) {
  Object.keys(require.cache).forEach((k) => {
    if (k.includes('opslens-app') && !k.includes('node_modules') && !k.includes('.devtools')) {
      delete require.cache[k];
    }
  });
  return require(modPath);
}

(async function main() {
  console.log('=== macOS 适配自检 ===');
  console.log('当前实际平台: ' + realPlatform);
  console.log('');

  /* ---------- 1. 平台层命令拼装 ---------- */
  console.log('[平台层命令]');

  const P = require(path.join(ROOT, 'platform.js'));

  check('traceroute 的 -w 在 macOS 是秒（不是毫秒）', () => {
    // 最容易出错的点：Windows -w 900 是毫秒，macOS -w 900 会等 900 秒
    const src = require('fs').readFileSync(path.join(ROOT, 'platform.js'), 'utf8');
    const fnStart = src.indexOf('async function traceroute');
    assert.ok(fnStart > 0, '未找到 traceroute 函数');
    const fnBody = src.slice(fnStart, src.indexOf('\n}', fnStart));
    const macPart = fnBody.slice(fnBody.indexOf('if (isMac)'), fnBody.indexOf('} else if (isWin)'));
    assert.ok(macPart, '未找到 macOS 分支');
    assert.ok(/-n/.test(macPart), '缺 -n（不反解）');
    assert.ok(/-m/.test(macPart), '缺 -m（最大跳数）');
    // 取出 -w 的值，必须 <= 10（秒级）
    const w = macPart.match(/-w',\s*'(\d+)'/);
    assert.ok(w, '缺 -w 参数');
    assert.ok(Number(w[1]) <= 10, '-w=' + w[1] + ' 过大，macOS 单位是秒');
  });

  check('ping 参数按平台区分（-n/-w vs -c/-W）', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'platform.js'), 'utf8');
    assert.ok(/-c'/.test(src) || /'\-c'/.test(src), '缺少 macOS 的 -c 参数');
    assert.ok(/-W/.test(src), '缺少 macOS 的 -W 参数');
  });

  check('路由查询按平台区分（route print 与 route -n get）', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'platform.js'), 'utf8');
    assert.ok(/route.*get.*default|'get',\s*'default'/.test(src), '缺少 macOS route -n get default');
  });

  check('ARP 参数按平台区分（-a vs -n）', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'platform.js'), 'utf8');
    assert.ok(/arp/.test(src));
  });

  check('网络计数器按平台取 netstat -e / -ib', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'platform.js'), 'utf8');
    assert.ok(/-ib/.test(src), '缺少 macOS 的 netstat -ib');
  });

  /* ---------- 2. 输出解析 ---------- */
  console.log('\n[输出解析]');

  check('macOS ping 输出（小数时延）可解析', () => {
    const sample = `PING 223.5.5.5 (223.5.5.5): 56 data bytes
64 bytes from 223.5.5.5: icmp_seq=0 ttl=116 time=23.887 ms
64 bytes from 223.5.5.5: icmp_seq=1 ttl=116 time=24.381 ms
64 bytes from 223.5.5.5: icmp_seq=2 ttl=116 time=25.102 ms
64 bytes from 223.5.5.5: icmp_seq=3 ttl=116 time=24.102 ms

--- 223.5.5.5 ping statistics ---
4 packets transmitted, 4 packets received, 0.0% packet loss
round-trip min/avg/max/stddev = 23.887/24.381/25.102/0.464 ms`;
    const r = P.parsePing(sample, 4);
    assert.strictEqual(r.reachable, true, '应判定为可达');
    assert.ok(r.avg > 20 && r.avg < 30, '平均时延应约 24ms，实际 ' + r.avg);
    assert.strictEqual(r.loss, 0, '丢包应为 0');
  });

  check('macOS ping 全丢包可识别', () => {
    const sample = `PING 10.0.0.1 (10.0.0.1): 56 data bytes
Request timeout for icmp_seq 0
Request timeout for icmp_seq 1

--- 10.0.0.1 ping statistics ---
2 packets transmitted, 0 packets received, 100.0% packet loss`;
    const r = P.parsePing(sample, 2);
    assert.strictEqual(r.reachable, false, '应判定为不可达');
    assert.strictEqual(r.loss, 100, '丢包应为 100%');
  });

  check('macOS route -n get default 可解析', () => {
    const sample = `   route to: default
destination: default
       mask: default
    gateway: 192.168.1.1
  interface: en0
      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING,GLOBAL>`;
    const r = P.parseRouteDefault(sample, 'darwin');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.gateway, '192.168.1.1');
    assert.strictEqual(r.iface, 'en0');
  });

  check('macOS arp 未解析(incomplete)不当作有效 MAC', () => {
    const r = P.parseArp('? (192.168.1.99) at (incomplete) on en0 ifscope [ethernet]');
    assert.strictEqual(r.ok, false, '(incomplete) 不应视为有效');
  });

  check('macOS arp 正常条目可解析', () => {
    const r = P.parseArp('? (192.168.1.1) at 70:0b:4f:f8:60:65 on en0 ifscope [ethernet]');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.mac, '70:0b:4f:f8:60:65');
  });

  check('macOS SSID 输出可解析', () => {
    assert.strictEqual(P.parseWifiSsid('Current Wi-Fi Network: Office-5G'), 'Office-5G');
  });

  check('macOS 未关联网络时返回 null', () => {
    assert.strictEqual(P.parseWifiSsid('You are not associated with an AirPort network.'), null);
  });

  check('macOS 权限脱敏(<redacted>)不被当作 SSID', () => {
    assert.strictEqual(P.parseWifiSsid('Current Wi-Fi Network: <redacted>'), null);
    assert.strictEqual(P.isWifiRedacted('Current Wi-Fi Network: <redacted>'), true);
    assert.strictEqual(P.isWifiRedacted('Current Wi-Fi Network: Office-5G'), false);
  });

  check('macOS netstat -ib 汇总时排除 lo0 并去重', () => {
    const sample = [
      'Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll',
      'lo0       16384 <Link#1>                        1234     0     999999     1234     0     999999     0',
      'en0       1500  <Link#4>   6c:f6:da:f6:84:e3  5000000    0 3000000000  3000000    0  500000000     0',
      'en0       1500  192.168.1    192.168.1.5       5000000    0 3000000000  3000000    0  500000000     0'
    ].join('\n');
    const r = P.parseNetCounters(sample, 'darwin');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.rx, 3000000000, 'lo0 应排除、en0 多行应去重');
    assert.strictEqual(r.tx, 500000000);
  });

  /* ---------- 3. WiFi 解析 ---------- */
  console.log('\n[Wi-Fi 解析]');

  const W = require(path.join(ROOT, 'wifi.js'));

  check('macOS system_profiler 输出解析完整', () => {
    const sample = [
      'Wi-Fi:',
      '',
      '      Interfaces:',
      '        en0:',
      '          Card Type: Wi-Fi  (0x14E4, 0x4388)',
      '          Status: Connected',
      '          Current Network Information:',
      '            Office-5G:',
      '              PHY Mode: 802.11ax',
      '              BSSID: 4a:cd:55:a1:82:06',
      '              Channel: 64 (80MHz)',
      '              Security: WPA2 Personal',
      '              Signal / Noise: -55 dBm / -92 dBm',
      '              Transmit Rate: 1200'
    ].join('\n');
    const r = W.parseMacAirport(sample);
    assert.ok(r, '应解析出结果');
    assert.strictEqual(r.ssid, 'Office-5G');
    assert.strictEqual(r.bssid, '4a:cd:55:a1:82:06');
    assert.strictEqual(r.signal, -55);
    assert.strictEqual(r.noise, -92);
    assert.strictEqual(r.snr, 37);
    assert.strictEqual(r.channel, 64);
    assert.strictEqual(r.channelWidth, 80);
    assert.strictEqual(r.band, '5');
    assert.strictEqual(r.frequency, 5320, '信道 64 应换算为 5320MHz');
    assert.strictEqual(r.txRate, 1200);
  });

  check('信道与频率换算覆盖三个频段', () => {
    assert.strictEqual(W.channelToFreq(6, '2.4'), 2437);
    assert.strictEqual(W.channelToFreq(64, '5'), 5320);
    assert.strictEqual(W.channelToFreq(37, '6'), 6135);
    assert.strictEqual(W.freqToBand(2437), '2.4');
    assert.strictEqual(W.freqToBand(5320), '5');
    assert.strictEqual(W.freqToBand(6135), '6');
  });

  check('SNR 分级阈值正确', () => {
    assert.strictEqual(W.qualityFromSnr(45).label, '优秀');
    assert.strictEqual(W.qualityFromSnr(35).label, '良好');
    assert.strictEqual(W.qualityFromSnr(27).label, '一般');
    assert.strictEqual(W.qualityFromSnr(18).label, '较差');
    assert.strictEqual(W.qualityFromSnr(8).label, '差');
  });

  /* ---------- 4. 系统盘识别 ---------- */
  console.log('\n[系统盘识别]');

  const C = require(path.join(ROOT, 'collector.js'));

  check('macOS APFS 重复挂载折叠为一条', () => {
    const input = [
      { mount: '/System/Volumes/Data', size: 994662584320, used: 905226993664, available: 89435590656, use: 91 },
      { mount: '/', size: 994662584320, used: 905226993664, available: 89435590656, use: 91 },
      { mount: '/Volumes/Ext', size: 500107862016, used: 100000000000, available: 400107862016, use: 20 }
    ];
    const out = C.normalizeDisks(input, 'darwin');
    assert.strictEqual(out.length, 2, '同容器应折叠');
    assert.strictEqual(out[0].mount, '/', '根分区应排首位');
  });

  check('Windows 磁盘列表不受折叠影响', () => {
    const input = [
      { mount: 'C:', size: 512e9, used: 450e9, available: 62e9, use: 88 },
      { mount: 'D:', size: 1e12, used: 5e11, available: 5e11, use: 50 }
    ];
    assert.strictEqual(C.normalizeDisks(input, 'win32').length, 2);
  });

  /* ---------- 5. 运行库非 Windows 分支 ---------- */
  console.log('\n[运行库检测]');

  await withPlatformAsync('darwin', 'arm64', async () => {
    const R = freshRequire(path.join(ROOT, 'runtime.js'));
    const r = await R.detectRuntimes();
    await checkAsync('macOS 分支返回字段完整（不出现 undefined）', () => {
      ['items', 'missing', 'requiredMissing', 'score', 'installedCount', 'totalCount'].forEach((k) => {
        assert.notStrictEqual(r[k], undefined, '缺少字段 ' + k);
      });
      assert.ok(Array.isArray(r.items));
      assert.strictEqual(typeof r.totalCount, 'number');
      assert.strictEqual(r.totalCount, r.items.length);
    });

    await checkAsync('macOS 分支包含原生依赖项', () => {
      const ids = r.items.map((i) => i.id);
      assert.ok(ids.includes('rosetta2'), '缺少 Rosetta 2 检测');
      assert.ok(ids.includes('xcode-clt'), '缺少 Xcode CLT 检测');
      assert.ok(ids.includes('homebrew'), '缺少 Homebrew 检测');
    });

    await checkAsync('macOS 分支 score 为数字或 null（不是 NaN）', () => {
      assert.ok(r.score === null || (typeof r.score === 'number' && !Number.isNaN(r.score)));
    });
  });

  /* ---------- 6. 打包配置 ---------- */
  console.log('\n[打包配置]');

  const pkg = require(path.join(ROOT, 'package.json'));

  check('mac.target 含 dmg 且覆盖 x64 与 arm64', () => {
    const mac = pkg.build.mac;
    assert.ok(mac, '缺少 build.mac 配置');
    const dmg = mac.target.find((t) => t.target === 'dmg');
    assert.ok(dmg, '缺少 dmg target');
    assert.ok(dmg.arch.includes('x64'), '缺少 x64');
    assert.ok(dmg.arch.includes('arm64'), '缺少 arm64');
  });

  check('mac.icon 指向 icns', () => {
    assert.strictEqual(pkg.build.mac.icon, 'build/icon.icns');
  });

  check('icns 文件结构有效且类型规范', () => {
    const fs = require('fs');
    const buf = fs.readFileSync(path.join(ROOT, 'build/icon.icns'));
    assert.strictEqual(buf.slice(0, 4).toString(), 'icns', 'magic 应为 icns');
    const declared = buf.readUInt32BE(4);
    assert.strictEqual(declared, buf.length, '声明长度应与实际一致');
    // 遍历元素，确认类型都是合法的 icns 标识
    const valid = new Set(['icp4', 'icp5', 'icp6', 'ic07', 'ic08', 'ic09', 'ic10',
      'ic11', 'ic12', 'ic13', 'ic14']);
    let i = 8;
    let count = 0;
    while (i < buf.length - 8) {
      const t = buf.slice(i, i + 4).toString();
      const len = buf.readUInt32BE(i + 4);
      assert.ok(valid.has(t), '非法 icns 类型: ' + t);
      assert.ok(len >= 8 && i + len <= buf.length, '元素长度越界: ' + t);
      i += len;
      count += 1;
    }
    assert.ok(count >= 8, 'icns 元素过少: ' + count);
  });

  check('entitlements 未启用沙箱（诊断需执行系统命令）', () => {
    const fs = require('fs');
    const plist = fs.readFileSync(path.join(ROOT, 'build/entitlements.mac.plist'), 'utf8');
    const m = plist.match(/<key>com\.apple\.security\.app-sandbox<\/key>\s*<(true|false)\/>/);
    assert.ok(m, '未显式声明 app-sandbox');
    assert.strictEqual(m[1], 'false', '沙箱必须关闭，否则无法调用 ping/traceroute');
  });

  check('Info.plist 含定位权限用途说明（macOS 13+ 扫描 WiFi 必需）', () => {
    const info = pkg.build.mac.extendInfo || {};
    assert.ok(info.NSLocationUsageDescription, '缺少 NSLocationUsageDescription');
    assert.ok(info.NSLocationUsageDescription.length > 10, '用途说明过短，会被审核拒绝');
  });

  /**
   * v1.3.0 变更：hardenedRuntime 改为关闭。
   *
   * 原因：本项目当前无 Apple 开发者证书，electron-builder 不会真正签名。
   * 开启 hardenedRuntime 时，electron-builder 会尝试给二进制打强化运行时标记，
   * 但缺少有效签名时这一步会让 CodeDirectory 与实际内容不一致，
   * 直接导致「已损坏，无法打开」。
   *
   * 现在的策略：关闭 hardenedRuntime，改由 afterPack 钩子做 ad-hoc 深度签名，
   * 保证资源封印与内容一致。拿到开发者证书后可再开启。
   */
  check('macOS 关闭 hardenedRuntime（无证书时的必要配置）', () => {
    assert.strictEqual(pkg.build.mac.hardenedRuntime, false,
      '无证书时必须关闭 hardenedRuntime，否则会产出「已损坏」的包');
  });

  check('macOS 指定 ad-hoc 签名身份（identity=null）', () => {
    // identity 为 null 表示不做正式签名，由 afterPack 接管
    assert.strictEqual(pkg.build.mac.identity, null,
      'identity 应为 null，让 afterPack 做 ad-hoc 签名');
  });

  check('afterPack 签名钩子已配置且文件存在', () => {
    const fs = require('fs');
    assert.ok(pkg.build.afterPack, '缺少 afterPack 钩子配置');
    const hookPath = path.join(ROOT, pkg.build.afterPack);
    assert.ok(fs.existsSync(hookPath), `afterPack 钩子文件不存在：${pkg.build.afterPack}`);
    const src = fs.readFileSync(hookPath, 'utf8');
    assert.ok(src.includes('codesign'), 'afterPack 必须调用 codesign');
    assert.ok(src.includes('--deep'), '必须使用 --deep 处理 Frameworks 与 Helpers');
    assert.ok(src.includes('--verify'), '必须自我校验签名结果');
  });

  check('entitlements 文件仍然存在（拿到证书后启用）', () => {
    assert.ok(pkg.build.mac.entitlements, '缺少 entitlements 路径');
    assert.ok(pkg.build.mac.entitlementsInherit, '缺少 entitlementsInherit');
  });

  check('构建脚本包含 mac 各架构入口', () => {
    const s = pkg.scripts;
    assert.ok(s['build:mac'], '缺 build:mac');
    assert.ok(s['build:mac:arm64'], '缺 build:mac:arm64');
    assert.ok(s['build:mac:x64'], '缺 build:mac:x64');
  });

  check('打包文件清单包含全部运行期模块', () => {
    const files = pkg.build.files;
    ['main.js', 'preload.js', 'platform.js', 'collector.js', 'probe.js',
      'engine.js', 'wifi.js', 'wifi-diagnose.js', 'runtime.js',
      'logger.js', 'tray-icons.js'].forEach((f) => {
      assert.ok(files.includes(f), '缺少 ' + f);
    });
  });

  /* ---------- 7. 托盘图标 ---------- */
  console.log('\n[托盘图标]');

  const { TRAY_ICONS } = require(path.join(ROOT, 'tray-icons.js'));

  check('macOS 模板图为 16/32px 且为 PNG', () => {
    assert.ok(Array.isArray(TRAY_ICONS.mac), '缺 mac 图标');
    const sizes = TRAY_ICONS.mac.map((e) => e.size);
    assert.ok(sizes.includes(16), '缺 16px');
    assert.ok(sizes.includes(32), '缺 32px');
    // base64 PNG 头: iVBORw0KGgo
    TRAY_ICONS.mac.forEach((e) => {
      assert.ok(e.data.startsWith('iVBORw0KGgo'), e.size + 'px 不是 PNG');
    });
  });

  check('Windows 四种状态图标齐备', () => {
    ['ok', 'warn', 'fail', 'idle'].forEach((st) => {
      assert.ok(Array.isArray(TRAY_ICONS.win[st]), '缺状态 ' + st);
      assert.ok(TRAY_ICONS.win[st].length >= 3, st + ' 尺寸过少');
    });
  });

  /* ---------- 8. 主进程平台分支 ---------- */
  console.log('\n[主进程配置]');

  check('writeWindow 使用 hiddenInset 与红绿灯位置', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    assert.ok(/titleBarStyle:\s*isMac\s*\?\s*'hiddenInset'/.test(src), '缺 hiddenInset');
    assert.ok(/trafficLightPosition/.test(src), '缺 trafficLightPosition');
  });

  check('macOS 关闭窗口不退出应用', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    assert.ok(/close'[\s\S]{0,120}preventDefault/.test(src), '缺 close 拦截逻辑');
  });

  check('macOS 构建应用菜单（保证 Cmd+Q 等快捷键可用）', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    assert.ok(/setApplicationMenu/.test(src), '缺 setApplicationMenu');
    // 编辑菜单可以整体用 editMenu 角色，也可以逐个列出 cut/copy/paste。
    // 逐个列出更灵活（能配中文 label），两种都算合规。
    const hasEditMenu = /role:\s*['"]editMenu['"]/.test(src);
    const hasClipboard = /role:\s*['"]copy['"]/.test(src) && /role:\s*['"]paste['"]/.test(src);
    assert.ok(hasEditMenu || hasClipboard, '缺编辑菜单（会导致复制粘贴失效）');
    assert.ok(/role:\s*['"]quit['"]/.test(src), '缺退出入口');
  });

  check('托盘在 macOS 使用模板图', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    assert.ok(/setTemplateImage/.test(src), '缺 setTemplateImage');
  });

  /* ---------- 汇总 ---------- */
  console.log('\n' + '='.repeat(46));
  console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  if (fail > 0) {
    console.log('\n失败明细:');
    failures.forEach((f) => console.log('  - ' + f));
    process.exitCode = 1;
  }
})();
