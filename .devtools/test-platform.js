'use strict';
/**
 * 平台解析器验证
 * 用 macOS / Windows 的真实命令输出样本，验证解析函数在两个平台都正确。
 * 这是本次 macOS 适配的主要验证手段：macOS 代码路径在本机（Windows）无法实跑，
 * 只能把「命令输出 → 解析结果」这一段用样本固化下来。
 */

const assert = require('assert');
const P = require('../platform');

let pass = 0;
let fail = 0;
const results = [];

function check(name, fn) {
  try {
    fn();
    pass += 1;
    results.push(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    results.push(`  ✗ ${name}\n      ${e.message}`);
  }
}

/* ================= macOS 样本 ================= */

const MAC_PING_OK = `
PING www.baidu.com (110.242.68.66): 56 data bytes
64 bytes from 110.242.68.66: icmp_seq=0 ttl=52 time=24.531 ms
64 bytes from 110.242.68.66: icmp_seq=1 ttl=52 time=25.102 ms
64 bytes from 110.242.68.66: icmp_seq=2 ttl=52 time=23.887 ms
64 bytes from 110.242.68.66: icmp_seq=3 ttl=52 time=24.004 ms

--- www.baidu.com ping statistics ---
4 packets transmitted, 4 packets received, 0.0% packet loss
round-trip min/avg/max/stddev = 23.887/24.381/25.102/0.464 ms
`;

const MAC_PING_LOSS = `
PING 10.0.0.99 (10.0.0.99): 56 data bytes
Request timeout for icmp_seq 0
Request timeout for icmp_seq 1
64 bytes from 10.0.0.99: icmp_seq=2 ttl=64 time=3.201 ms
Request timeout for icmp_seq 3

--- 10.0.0.99 ping statistics ---
4 packets transmitted, 1 packets received, 75.0% packet loss
round-trip min/avg/max/stddev = 3.201/3.201/3.201/0.000 ms
`;

const MAC_ROUTE = `   route to: default
destination: default
       mask: default
    gateway: 192.168.44.1
  interface: en0
      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING,GLOBAL>
 recvpipe  sendpipe  ssthresh  rtt,msec    rttvar  hopcount      mtu     expire
       0         0         0         0         0         0      1500         0
`;

const MAC_ROUTE_NOGW = `   route to: default
destination: default
       mask: default
  interface: en0
      flags: <UP,GATEWAY,DONE,STATIC>
`;

const MAC_ARP = `? (192.168.44.1) at 70:0b:4f:f8:60:65 on en0 ifscope [ethernet]
? (192.168.44.255) at ff:ff:ff:ff:ff:ff on en0 ifscope [ethernet]
`;

const MAC_ARP_INCOMPLETE = `? (192.168.44.99) at (incomplete) on en0 ifscope [ethernet]
`;

const MAC_DNS = `DNS configuration

resolver #1
  search domain[0] : lan
  nameserver[0] : 192.168.44.1
  nameserver[1] : 223.5.5.5
  if_index : 15 (en0)
  flags    : Request A records, Request AAAA records
  reach    : 0x00020002 (Reachable,Directly Reachable Address)

resolver #2
  domain   : local
  options  : mdns
  timeout  : 5
  order    : 300000
`;

const MAC_TRACE = `traceroute to www.baidu.com (110.242.68.66), 12 hops max, 52 byte packets
 1  192.168.44.1 (192.168.44.1)  1.842 ms  1.663 ms
 2  100.72.16.1 (100.72.16.1)  4.931 ms  5.204 ms
 3  * * 
 4  221.176.24.133 (221.176.24.133)  186.442 ms  190.118 ms
 5  202.97.50.10 (202.97.50.10)  42.331 ms  41.887 ms
 6  110.242.68.66 (110.242.68.66)  39.204 ms  38.991 ms
`;

const MAC_WIFI_OK = `Current Wi-Fi Network: Corp-5G
`;

const MAC_WIFI_NONE = `You are not associated with an AirPort network.
`;

/* ================= Windows 样本（回归验证，确保改动未破坏原有） ================= */

const WIN_PING_OK = `
正在 Ping www.baidu.com [110.242.68.66] 具有 32 字节的数据:
来自 110.242.68.66 的回复: 字节=32 时间=24ms TTL=52
来自 110.242.68.66 的回复: 字节=32 时间=25ms TTL=52

110.242.68.66 的 Ping 统计信息:
    数据包: 已发送 = 2，已接收 = 2，丢失 = 0 (0% 丢失)，
往返行程的估计时间(以毫秒为单位):
    最短 = 24ms，最长 = 25ms，平均 = 24ms
`;

const WIN_ROUTE = `===========================================================================
IPv4 路由表
===========================================================================
活动路由:
网络目标        网络掩码          网关       接口   跃点数
          0.0.0.0          0.0.0.0     192.168.44.1     192.168.44.87     45
        127.0.0.0        255.0.0.0            在链路上         127.0.0.1    331
`;

const WIN_ARP = `
接口: 192.168.44.87 --- 0xb
  Internet 地址         物理地址              类型
  192.168.44.1          70-0b-4f-f8-60-65     动态
  192.168.44.255        ff-ff-ff-ff-ff-ff     静态
`;

const WIN_TRACE = `
通过最多 30 个跃点跟踪到 www.a.shifen.com [110.242.68.66] 的路由:

  1     1 ms     1 ms     1 ms  192.168.44.1
  2     5 ms     4 ms     5 ms  100.72.16.1
  3     *        *        *     请求超时。
  4   186 ms   190 ms   188 ms  221.176.24.133
`;

/* ================= 断言 ================= */

results.push('[macOS 解析]');

check('ping 正常：平均时延与丢包', () => {
  const r = P.parsePing(MAC_PING_OK, 4);
  assert.strictEqual(r.avg, 24, 'avg 应为 24（min/avg/max 取 avg 并四舍五入）');
  assert.strictEqual(r.loss, 0);
  assert.strictEqual(r.reachable, true);
});

check('ping 丢包：从百分比正确换算', () => {
  const r = P.parsePing(MAC_PING_LOSS, 4);
  assert.strictEqual(r.loss, 75, '4 发 1 收应得 75% 丢包');
  assert.strictEqual(r.avg, 3);
});

check('ping 小数时延：macOS 输出 24.531 ms 应被解析', () => {
  // macOS 时延带小数，旧正则 /(\d+)ms/ 会取到整数部分或匹配失败
  const r = P.parsePing('64 bytes from 1.1.1.1: icmp_seq=0 ttl=52 time=24.531 ms', 1);
  assert.strictEqual(r.avg, 25, '24.531 应四舍五入为 25');
});

check('route get default：取网关与接口', () => {
  const r = P.parseRouteDefault(MAC_ROUTE, 'darwin');
  assert.strictEqual(r.gateway, '192.168.44.1');
  assert.strictEqual(r.iface, 'en0');
});

check('route 无网关：正确返回失败', () => {
  const r = P.parseRouteDefault(MAC_ROUTE_NOGW, 'darwin');
  assert.strictEqual(r.ok, false);
});

check('arp：冒号分隔 MAC 可识别', () => {
  const r = P.parseArp(MAC_ARP);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.mac, '70:0b:4f:f8:60:65');
});

check('arp：广播地址不算有效解析', () => {
  const r = P.parseArp('? (192.168.44.255) at ff:ff:ff:ff:ff:ff on en0');
  assert.strictEqual(r.ok, false);
});

check('arp：incomplete 不算有效解析', () => {
  const r = P.parseArp(MAC_ARP_INCOMPLETE);
  assert.strictEqual(r.ok, false);
});

check('scutil --dns：提取全部 nameserver 并去重', () => {
  const ips = P.parseSystemDns(MAC_DNS, 'darwin');
  assert.deepStrictEqual(ips, ['192.168.44.1', '223.5.5.5']);
});

check('traceroute：解析跳点、时延与超时', () => {
  const hops = P.parseTraceroute(MAC_TRACE);
  assert.strictEqual(hops.length, 6, '应有 6 跳');
  assert.strictEqual(hops[0].ip, '192.168.44.1');
  assert.strictEqual(hops[0].avg, 2, '1.842/1.663 均值应约 2');
  assert.strictEqual(hops[2].hop, 3);
  assert.strictEqual(hops[2].avg, null, '第 3 跳应为超时');
  assert.strictEqual(hops[2].timeout, true);
  assert.strictEqual(hops[3].avg, 188, '186.442/190.118 均值应约 188');
});

check('traceroute：不对表头误判为跳点', () => {
  const hops = P.parseTraceroute(MAC_TRACE);
  assert.ok(hops.every((h) => h.hop <= 12), '不应出现异常跳号');
  assert.ok(!hops.some((h) => /hops max/.test(String(h.ip))));
});

check('wifi：提取 SSID', () => {
  assert.strictEqual(P.parseWifiSsid(MAC_WIFI_OK), 'Corp-5G');
});

check('wifi：未关联时返回 null', () => {
  assert.strictEqual(P.parseWifiSsid(MAC_WIFI_NONE), null);
});

results.push('\n[Windows 回归]');

check('ping 中文输出仍可解析', () => {
  const r = P.parsePing(WIN_PING_OK, 2);
  assert.strictEqual(r.avg, 24);
  assert.strictEqual(r.loss, 0);
});

check('route print 中文表仍可解析', () => {
  const r = P.parseRouteDefault(WIN_ROUTE, 'win32');
  assert.strictEqual(r.gateway, '192.168.44.1');
  assert.strictEqual(r.ifaceIp, '192.168.44.87');
});

check('arp 短横线 MAC 仍可识别', () => {
  const r = P.parseArp(WIN_ARP);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.mac.toLowerCase(), '70-0b-4f-f8-60-65');
});

check('tracert 输出仍可解析（含超时跳）', () => {
  const hops = P.parseTraceroute(WIN_TRACE);
  assert.strictEqual(hops.length, 4);
  assert.strictEqual(hops[0].ip, '192.168.44.1');
  assert.strictEqual(hops[2].avg, null);
});

results.push('\n[平台常量]');

check('平台判定一致', () => {
  assert.strictEqual(typeof P.isMac, 'boolean');
  assert.strictEqual(P.isWin, process.platform === 'win32');
  assert.strictEqual(P.isMac, process.platform === 'darwin');
});

check('系统名 macOS 分支映射为版本代号', () => {
  assert.strictEqual(P.osDisplayName({ distro: 'Mac OS X', release: '14.5.0' }, 'darwin'), 'macOS 14 Sonoma');
  assert.strictEqual(P.osDisplayName({ release: '15.0.0' }, 'darwin'), 'macOS 15 Sequoia');
  assert.strictEqual(P.osDisplayName({ release: '10.0.0' }, 'darwin'), 'macOS 10.0.0', '未知版本应回退原值');
});

check('系统名 Windows 分支保持原样', () => {
  assert.strictEqual(
    P.osDisplayName({ distro: 'Microsoft Windows 11 企业版', release: '10.0.26300' }, 'win32'),
    'Microsoft Windows 11 企业版 10.0.26300'
  );
});


results.push('\n[磁盘识别]');

const { normalizeDisks } = require('../collector');
const { findSystemDisk } = require('../engine');

check('macOS APFS 重复挂载应折叠', () => {
  const input = [
    { mount: '/System/Volumes/Data', size: 994662584320, used: 905226993664, available: 89435590656, use: 91 },
    { mount: '/', size: 994662584320, used: 905226993664, available: 89435590656, use: 91 },
    { mount: '/Volumes/Ext', size: 500107862016, used: 100000000000, available: 400107862016, use: 20 }
  ];
  const out = normalizeDisks(input, 'darwin');
  assert.strictEqual(out.length, 2, '同容器应折叠为一个');
  assert.strictEqual(out[0].mount, '/', '根分区应排首位');
});

check('macOS 根分区按容器级计算真实占用', () => {
  // 真实场景：/ 是只读系统快照（12.8G），数据卷才是 597.5G，
  // 若取 / 的 used 会得出「仅用 4%」，磁盘快满也发现不了。
  const input = [
    { mount: '/', size: 994662584320, used: 13743895347, available: 297000000000, use: 4 },
    { mount: '/System/Volumes/Data', size: 994662584320, used: 641500000000, available: 297000000000, use: 67 }
  ];
  const out = normalizeDisks(input, 'darwin');
  assert.strictEqual(out.length, 1, '系统子卷应被过滤，只留根分区');
  assert.strictEqual(out[0].mount, '/');
  const expectUsed = 994662584320 - 297000000000;
  assert.strictEqual(out[0].used, expectUsed, '根分区占用应为 容量-可用');
  assert.strictEqual(out[0].usePercent, Math.round((expectUsed / 994662584320) * 100));
  assert.ok(out[0].usePercent > 60, '真实占用率不应被低估');
});

check('macOS 过滤系统内部卷与临时挂载', () => {
  const input = [
    { mount: '/', size: 926e9, used: 12e9, available: 297e9, use: 4 },
    { mount: '/System/Volumes/VM', size: 926e9, used: 8e9, available: 297e9, use: 2 },
    { mount: '/System/Volumes/Preboot', size: 926e9, used: 9e9, available: 297e9, use: 2 },
    { mount: '/System/Volumes/xarts', size: 0.5e9, used: 0, available: 0.5e9, use: 1 },
    { mount: '/private/var/folders/g8/X/ABC', size: 926e9, used: 515e9, available: 380e9, use: 57 },
    { mount: '/Volumes/Recovery', size: 926e9, used: 1.4e9, available: 297e9, use: 0 },
    { mount: '/Volumes/外置盘', size: 1863e9, used: 1801e9, available: 61e9, use: 97 }
  ];
  const out = normalizeDisks(input, 'darwin');
  assert.strictEqual(out.length, 2, '只保留根分区与真实外置卷');
  assert.deepStrictEqual(out.map((d) => d.mount), ['/', '/Volumes/外置盘']);
});

check('macOS 无可用空间字段时不误算为 0 占用', () => {
  const out = normalizeDisks([{ mount: '/', size: 100e9, used: 40e9, use: 40 }], 'darwin');
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].usePercent, 40, '缺 available 时沿用原始占用率');
});

check('Windows 磁盘列表不受折叠影响', () => {
  const input = [
    { mount: 'C:', size: 512e9, used: 450e9, available: 62e9, use: 88 },
    { mount: 'D:', size: 1e12, used: 5e11, available: 5e11, use: 50 }
  ];
  const out = normalizeDisks(input, 'win32');
  assert.strictEqual(out.length, 2);
});

check('findSystemDisk 在 macOS 取根分区', () => {
  const disks = normalizeDisks([
    { mount: '/System/Volumes/Data', size: 100, used: 90, available: 10, use: 90 },
    { mount: '/', size: 100, used: 90, available: 10, use: 90 }
  ], 'darwin');
  assert.strictEqual(findSystemDisk(disks).mount, '/');
});

check('findSystemDisk 在 Windows 优先 C 盘', () => {
  const disks = [
    { mount: 'D:', size: 100, used: 50, available: 50, use: 50 },
    { mount: 'C:', size: 100, used: 88, available: 12, use: 88 }
  ];
  assert.strictEqual(findSystemDisk(disks).mount, 'C:');
});

check('findSystemDisk 空列表安全返回 null', () => {
  assert.strictEqual(findSystemDisk([]), null);
  assert.strictEqual(findSystemDisk(null), null);
});


results.push('\n[网络流量计数器]');

check('Windows netstat -e 中文输出可解析', () => {
  const sample = `接口统计\r\n\r\n                           接收的            发送的\r\n\r\n字节                    2296301104       933642554\r\n单播数据包            69526074        51607122\r\n`;
  const r = P.parseNetCounters(sample, 'win32');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.rx, 2296301104);
  assert.strictEqual(r.tx, 933642554);
});

check('Windows netstat -e 英文输出可解析', () => {
  const sample = `Interface Statistics\n\n                           Received            Sent\n\nBytes                    2296301104       933642554\n`;
  const r = P.parseNetCounters(sample, 'win32');
  assert.strictEqual(r.rx, 2296301104);
});

check('macOS netstat -ib 按列名定位并汇总', () => {
  const sample = [
    'Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll',
    'lo0       16384 <Link#1>                        1234     0     999999     1234     0     999999     0',
    'en0       1500  <Link#4>   6c:f6:da:f6:84:e3  5000000    0 3000000000  3000000    0  500000000     0',
    'en0       1500  192.168.1    192.168.1.5       5000000    0 3000000000  3000000    0  500000000     0'
  ].join('\n');
  const r = P.parseNetCounters(sample, 'darwin');
  assert.strictEqual(r.ok, true);
  // en0 出现两次应只计一次（同一接口的 Link 行与 IP 行）
  assert.strictEqual(r.rx, 3000000000, '应去重且排除 lo0');
  assert.strictEqual(r.tx, 500000000);
});

check('计数器归零时解析不抛错', () => {
  const r = P.parseNetCounters('garbage', 'win32');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.rx, 0);
});

/* ================= 输出 ================= */

console.log(results.join('\n'));
console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail > 0 ? 1 : 0);
