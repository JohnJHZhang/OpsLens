'use strict';
/**
 * OpsLens 系统指标采集器
 * 对应 PRD 第 7 章 FR-SYS-01 ~ FR-SYS-08
 *
 * 原则：只读采集。不做任何静默优化，所有变更动作由用户显式触发。
 */

const os = require('os');
const si = require('systeminformation');
const P = require('./platform');

/**
 * 采集节奏按接口实际开销设定（实测本机）：
 *   currentLoad 约 0.5s、processes 约 2.1s、networkStats 最坏 30s+、cpuTemperature 约 0.9s
 * 若把这些都放进 1 秒循环，会把 CPU 打满——这正是 NFR-P04「空闲 CPU ≤ 1%」要防的。
 * 因此：轻量指标 2s，重量指标 5s 及以上，且昂贵接口串行化、互不重叠。
 *
 * v1.2 调整（针对「在其他设备上高占用 CPU/内存」的反馈）：
 *   1. 网络计数器从 2s 放宽到 4s。原来 2s 一轮意味着每分钟 30 次子进程 spawn，
 *      Windows 上每次 netstat 都要拉起一个进程（约 15~40ms CPU + 句柄），
 *      在低配机器上这部分开销比采集本身还大。
 *   2. 进程列表从 12s 放宽到 20s。si.processes() 单次约 2s，是全部接口里最贵的。
 *   3. 新增「窗口隐藏时降频」：见 setIdle()。这是 Windows 上高占用的主因——
 *      应用最小化到托盘后，采集与 WiFi 扫描仍按全速运行。
 */
const CLOCK = {
  fast: 3000,      // CPU/内存
  net: 6000,       // 网络吞吐（子进程，成本较高）
  proc: 20000,     // 进程排行（单次约 2 秒，开销最大）
  slow: 30000,     // 温度/GPU/电池
  disk: 120000     // 磁盘容量
};

/**
 * 空闲态（窗口隐藏/最小化）的节流倍数。
 * 隐藏时用户看不到实时曲线，没必要维持全速采集；但托盘与健康度仍需更新，
 * 因此不清零、只降频，避免重新打开时出现长时间空白。
 */
const IDLE_FACTOR = 4;

/**
 * macOS 上不应作为「磁盘分区」展示给用户的挂载点。
 *
 * APFS 会把一个物理容器拆成多个卷分别挂载，其中绝大多数是系统内部用的：
 *   /System/Volumes/Data      用户数据卷（与 / 同属一个容器）
 *   /System/Volumes/VM        swap / 休眠镜像
 *   /System/Volumes/Preboot   启动辅助
 *   /System/Volumes/Update    系统更新暂存
 *   /System/Volumes/xarts     Apple 内部
 *   /Volumes/Recovery         恢复分区
 * 此外 dmg 安装包会临时挂到 /private/var/folders/...，这类条目 size 常为 0，
 * 混进列表会让用户看到十几行莫名其妙的「分区」，完全无法判断磁盘是否真的紧张。
 */
function isMacInternalMount(mount) {
  if (!mount) return true;
  if (mount === '/') return false;
  if (mount === '/System' || mount.startsWith('/System/')) return true;
  if (mount.startsWith('/private/var/folders/')) return true;
  if (mount === '/Volumes/Recovery' || mount.startsWith('/Volumes/Recovery/')) return true;
  return false;
}

/**
 * 规范化磁盘列表
 * macOS 的 APFS 会把同一容器多次挂载（/ 与 /System/Volumes/Data 是同一卷），
 * 若不合并，界面会显示两个占用完全相同的分区，容易被误读为「两块盘都快满了」。
 *
 * 关键点：/ 是只读的系统快照，它自己的 used 只有十几 GB，
 * 用户的数据全在 /System/Volumes/Data 上。所以根分区的真实占用
 * 必须按「容器级」计算：size - available，而不是取 / 自己的 used。
 * 否则 Mac 磁盘快满时，界面会显示「系统盘仅用 4%」，评分完全失真。
 */
function normalizeDisks(list, plat) {
  const isMac = (plat || process.platform) === 'darwin';

  const mapped = list
    .filter((d) => (isMac ? !isMacInternalMount(d.mount) : true))
    .map((d) => ({
      fs: d.fs,
      mount: d.mount,
      size: d.size,
      used: d.used,
      available: d.available,
      usePercent: Math.round(d.use || 0),
      type: d.type
    }));

  if (isMac) {
    const seen = new Set();
    const out = [];
    // 根分区排最前，保证系统盘取到的是 /
    const sorted = mapped.slice().sort((a, b) => (a.mount === '/' ? -1 : b.mount === '/' ? 1 : 0));
    for (const d of sorted) {
      if (d.mount === '/') {
        // 容器级用量：整块 APFS 容器已用空间 = 容量 - 可用
        // 仅在 available 确实是有效数字时才重算，否则会把「字段缺失」误当成「0 字节可用」，
        // 直接把占用率算成 100%。
        const size = d.size || 0;
        const avail = d.available;
        if (size > 0 && typeof avail === 'number' && avail >= 0) {
          const used = Math.max(0, size - avail);
          d.used = used;
          d.usePercent = Math.round((used / size) * 100);
        }
      }
      const key = `${d.size}:${d.used}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(d);
    }
    return out;
  }

  return mapped;
}

/**
 * 内存厂商字段在部分主板上返回的是一串厂商 ID（如 80AD000080AD），
 * 对用户没有意义，此处做常见厂商映射，未命中则原样返回截断值。
 */
function sanitizeVendor(raw) {
  if (!raw) return null;
  const text = String(raw).trim();
  if (/^[0-9A-F]{8,}$/i.test(text)) {
    const map = {
      '80AD000080AD': 'SK Hynix',
      '04CB000080AD': 'Samsung',
      '802C0000802C': 'Micron',
      '01980000802C': 'Kingston'
    };
    return map[text.toUpperCase()] || '未知厂商';
  }
  return text;
}

class SystemCollector {
  constructor() {
    this.lastCpu = null;
    this.history = {
      cpu: [],
      mem: [],
      diskIo: [],
      netRx: [],
      netTx: []
    };
    this.timers = [];
    this.snapshot = {
      cpu: { usage: 0, cores: 0, model: '', speed: 0, temp: null, throttled: false },
      mem: { total: 0, used: 0, available: 0, percent: 0, swapTotal: 0, swapUsed: 0 },
      disks: [],
      gpu: null,
      battery: null,
      net: { rx: 0, tx: 0, interface: null },
      uptime: 0,
      processes: [],
      startup: [],
      ports: []
    };
    this.subscribers = new Set();
    this.running = false;
    this.idle = false;
    this.busy = { fast: false, net: false, proc: false, slow: false, gpu: false };
  }

  subscribe(fn) {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  emit(type) {
    const payload = { type, snapshot: this.snapshot, history: this.history };
    for (const fn of this.subscribers) {
      try {
        fn(payload);
      } catch (e) {
        /* 订阅方异常不影响采集 */
      }
    }
  }

  pushHistory(key, value, max = 120) {
    if (value === null || value === undefined || Number.isNaN(value)) return;
    const arr = this.history[key];
    arr.push({ t: Date.now(), v: value });
    if (arr.length > max) arr.shift();
  }

  async start() {
    if (this.running) return;
    this.running = true;
    await this.collectStatic();
    await this.collectFast();
    // 重量接口改为后台触发，不阻塞启动
    setTimeout(() => this.collectNormal(), 800);
    setTimeout(() => this.collectSlow(), 4000);

    this.scheduleTimers();
  }

  /**
   * 建立定时器。空闲态用放大后的间隔重建，隐藏时降频、显示时恢复。
   * 不直接改 interval 而重建，是为了让降频立即生效、不等到下一个周期。
   */
  scheduleTimers() {
    this.clearTimers();
    const f = this.idle ? IDLE_FACTOR : 1;
    this.timers.push(setInterval(() => this.collectFast(), CLOCK.fast * f));
    this.timers.push(setInterval(() => this.collectNet(), CLOCK.net * f));
    this.timers.push(setInterval(() => this.collectNormal(), CLOCK.proc * f));
    this.timers.push(setInterval(() => this.collectSlow(), CLOCK.slow * f));
    this.timers.push(setInterval(() => this.collectDisks(), CLOCK.disk * f));
  }

  clearTimers() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  /**
   * 窗口可见性变化时调用。
   * Windows 上「最小化到托盘后 CPU 依旧很高」就是这里没做降频导致的：
   * 采集线程、netstat 子进程、WiFi 扫描全在后台按全速跑。
   */
  setIdle(idle) {
    const next = !!idle;
    if (this.idle === next) return;
    this.idle = next;
    if (this.running) this.scheduleTimers();
  }

  stop() {
    this.running = false;
    this.clearTimers();
  }

  async collectStatic() {
    try {
      const [cpu, mem, osInfo, disksLayout, memLayout, netIfaces] = await Promise.all([
        si.cpu(),
        si.mem(),
        si.osInfo(),
        si.fsSize(),
        si.memLayout().catch(() => []),
        si.networkInterfaces().catch(() => [])
      ]);
      this.snapshot.cpu.cores = cpu.cores || cpu.physicalCores || os.cpus().length;
      this.snapshot.cpu.model = `${cpu.manufacturer || ''} ${cpu.brand || ''}`.trim();
      this.snapshot.cpu.speed = cpu.speed || 0;
      /* ---- 本机网络信息 ---- */
      const ifaces = (Array.isArray(netIfaces) ? netIfaces : [netIfaces]).filter(Boolean);
      this.snapshot.netifaces = ifaces.map((n) => ({
        iface: n.iface,
        ifaceName: n.ifaceName,
        default: !!n.default,
        ip4: n.ip4 || null,
        ip4subnet: n.ip4subnet || null,
        ip6: n.ip6 || null,
        mac: n.mac || null,
        internal: !!n.internal,
        virtual: !!n.virtual,
        operstate: n.operstate || null,
        type: n.type || null,
        duplex: n.duplex || null,
        mtu: n.mtu || null,
        speed: n.speed || null,
        dhcp: !!n.dhcp,
        carrierChanges: n.carrierChanges || 0
      })).filter((n) => !n.internal);

      const primary = this.snapshot.netifaces.find((n) => n.default) || this.snapshot.netifaces[0] || null;
      this.snapshot.netiface = primary
        ? { iface: primary.iface, ifaceName: primary.ifaceName, type: primary.type, speed: primary.speed }
        : null;

      this.snapshot.mem.total = mem.total;

      // 内存插槽：容量、类型、频率、厂商、形态、槽位号
      this.snapshot.mem.slots = (Array.isArray(memLayout) ? memLayout : []).map((m, i) => ({
        index: i,
        size: m.size || 0,
        sizeGB: Math.round((m.size || 0) / 1024 / 1024 / 1024 * 10) / 10,
        type: m.type || null,
        clockSpeed: m.clockSpeed || null,
        manufacturer: sanitizeVendor(m.manufacturer),
        formFactor: m.formFactor || null,
        bank: m.bank || `Slot ${i + 1}`,
        voltageConfigured: m.voltageConfigured || null
      }));
      // 已用槽位与总容量校验
      this.snapshot.mem.slotCount = this.snapshot.mem.slots.filter((x) => x.size > 0).length;
      this.snapshot.mem.slotTotal = this.snapshot.mem.slots.length;
      // 网关与 DNS：复用平台层，避免在两处维护命令差异
      try {
        const gw = await P.getDefaultGateway();
        if (gw && gw.ok) {
          this.snapshot.network = Object.assign(this.snapshot.network || {}, {
            gateway: gw.gateway,
            gatewayIface: gw.iface || null
          });
        }
      } catch (e) { /* 忽略，界面显示 — */ }

      try {
        const dns = await P.getSystemDns();
        if (Array.isArray(dns) && dns.length > 0) {
          this.snapshot.network = Object.assign(this.snapshot.network || {}, { dns });
        }
      } catch (e) { /* ignore */ }

      this.snapshot.os = {
        platform: osInfo.platform,
        distro: osInfo.distro,
        release: osInfo.release,
        hostname: osInfo.hostname,
        // 面向用户展示的名称：macOS 会映射成 "macOS 14 Sonoma" 这类可读形式
        displayName: P.osDisplayName({ distro: osInfo.distro, release: osInfo.release })
      };
      this.snapshot.disks = (disksLayout || []).map((d) => ({
        fs: d.fs,
        mount: d.mount,
        size: d.size,
        used: d.used,
        available: d.available,
        usePercent: d.use || 0,
        type: d.type
      }));
    } catch (e) {
      /* 静态信息失败不阻断 */
    }
  }

  /** 轻量采集：仅 CPU 与内存，2 秒一次 */
  async collectFast() {
    if (this.busy.fast) return;
    this.busy.fast = true;
    try {
      const [load, mem] = await Promise.all([si.currentLoad(), si.mem()]);
      const usage = Math.round(load.currentLoad || 0);
      this.snapshot.cpu.usage = usage;

      // 各核心占用：currentLoad 已返回每个逻辑核的负载，直接取用
      const cores = Array.isArray(load.cpus) ? load.cpus : [];
      this.snapshot.cpu.coreLoads = cores.map((c, i) => ({
        index: i,
        load: Math.round(c.load || 0)
      }));

      this.snapshot.mem.used = mem.active || mem.used;
      this.snapshot.mem.available = mem.available;
      this.snapshot.mem.percent = Math.round(((mem.active || mem.used) / mem.total) * 100);
      this.snapshot.mem.swapTotal = mem.swaptotal;
      this.snapshot.mem.swapUsed = mem.swapused;
      this.pushHistory('cpu', usage);
      this.pushHistory('mem', this.snapshot.mem.percent);

      // 各核心历史：用于核心热力条的趋势，仅保留最近 60 次
      if (!this.history.cores) this.history.cores = [];
      this.history.cores.push({
        t: Date.now(),
        v: this.snapshot.cpu.coreLoads.map((c) => c.load)
      });
      if (this.history.cores.length > 60) this.history.cores.shift();

      this.emit('fast');
    } catch (e) {
      /* ignore */
    } finally {
      this.busy.fast = false;
    }
  }

  /**
   * 实时速率采样
   * 用 netstat 的系统累计计数器做差分，而不是 systeminformation 的 networkStats ——
   * 后者在虚拟机与部分受限网卡上恒返回 0（本机实测如此），会让「实时速率」永远显示 0 B/s。
   */
  async collectNet() {
    if (this.busy.net) return;
    this.busy.net = true;
    try {
      const counters = await P.getNetCounters();
      const now = Date.now();

      if (!counters.ok) {
        this.emit('net');
        return;
      }

      const prev = this.netSample;
      let rxSec = 0;
      let txSec = 0;

      if (prev && prev.t > 0) {
        const dt = (now - prev.t) / 1000;
        if (dt > 0.2) {
          // 计数器归零（重启网卡/溢出）时避免出现负速率
          const dRx = counters.rx >= prev.rx ? counters.rx - prev.rx : 0;
          const dTx = counters.tx >= prev.tx ? counters.tx - prev.tx : 0;
          rxSec = dRx / dt;
          txSec = dTx / dt;
        }
      }

      this.netSample = { t: now, rx: counters.rx, tx: counters.tx };

      this.snapshot.net.rx = Math.round(rxSec);
      this.snapshot.net.tx = Math.round(txSec);
      this.snapshot.net.totalRx = counters.rx;
      this.snapshot.net.totalTx = counters.tx;

      this.pushHistory('netRx', Math.round(rxSec), 60);
      this.pushHistory('netTx', Math.round(txSec), 60);
      this.emit('net');
    } catch (e) {
      /* ignore */
    } finally {
      this.busy.net = false;
    }
  }

  /** GPU 与显示器信息按需加载（界面首次打开显示页时调用一次） */
  async loadDisplays() {
    if (this.snapshot.displays && this.busy.gpu) return this.snapshot.displays;
    if (this.busy.gpu) return this.snapshot.displays || null;
    this.busy.gpu = true;
    try {
      const gpu = await si.graphics().catch(() => null);
      if (gpu) {
        if (gpu.controllers && gpu.controllers.length > 0) {
          this.snapshot.gpu = {
            model: gpu.controllers[0].model,
            vram: gpu.controllers[0].vram,
            utilization: gpu.controllers[0].utilizationGpu || null,
            temp: gpu.controllers[0].temperatureGpu || null
          };
        }
        this.snapshot.gpuControllers = (gpu.controllers || []).map((c) => ({
          model: c.model,
          vendor: c.vendor,
          vram: c.vram,
          bus: c.bus
        }));
        this.snapshot.displays = (gpu.displays || []).map((d, i) => ({
          index: i,
          model: d.model || '通用显示器',
          vendor: d.vendor || null,
          resolutionX: d.resolutionX || null,
          resolutionY: d.resolutionY || null,
          currentResX: d.currentResX || d.resolutionX || null,
          currentResY: d.currentResY || d.resolutionY || null,
          currentRefreshRate: d.currentRefreshRate || d.refreshRate || null,
          sizeX: d.sizeX || null,
          sizeY: d.sizeY || null,
          main: !!d.main,
          connection: d.connection || null,
          // 由物理尺寸推算对角线英寸与 PPI，用于判断显示精细度
          diagonalInch: d.sizeX && d.sizeY
            ? Math.round(Math.sqrt(d.sizeX * d.sizeX + d.sizeY * d.sizeY) / 2.54 * 10) / 10
            : null,
          ppi: d.sizeX && d.sizeY && d.resolutionX
            ? Math.round(Math.sqrt(
                Math.pow(d.resolutionX, 2) + Math.pow(d.resolutionY, 2)
              ) / (Math.sqrt(d.sizeX * d.sizeX + d.sizeY * d.sizeY) / 2.54))
            : null
        }));
      }
    } catch (e) {
      /* ignore */
    } finally {
      this.busy.gpu = false;
    }
    return this.snapshot.displays;
  }

  async collectNormal() {
    if (this.busy.proc) return;
    this.busy.proc = true;
    try {
      // Windows 上 si.processes() 会 fork 多个进程枚举子命令，同时跑两次会把 CPU 顶高。
      // 采集侧本身已有 busy 互斥，这里额外避免与「用户展开完整进程列表」并发。
      if (this.busy.procFull && !this.idle) return;
      const procs = await si.processes();
      const list = (procs.list || []).map((p) => ({
        pid: p.pid,
        name: p.name,
        cpu: Math.round((p.cpu || 0) * 10) / 10,
        mem: Math.round(p.memRss ? p.memRss / 1024 / 1024 : 0),
        memPercent: Math.round((p.mem || 0) * 10) / 10,
        started: p.started,
        user: p.user
      }));

      // 空闲态只保留前 5 条：完整列表无人查看时没有必要维护 12 条对象，
      // 也减少 IPC 序列化体积（每次推送都要把整个 snapshot 结构化克隆到渲染进程）。
      const keep = this.idle ? 5 : 12;
      this.snapshot.processes = list
        .slice()
        .sort((a, b) => b.cpu - a.cpu)
        .slice(0, keep);

      this.snapshot.procCount = procs.all || list.length;

      this.snapshot.uptime = os.uptime();
      this.emit('normal');
    } catch (e) {
      /* ignore */
    } finally {
      this.busy.proc = false;
    }
  }

  async collectDisks() {
    try {
      const fs = await si.fsSize();
      this.snapshot.disks = normalizeDisks(fs || [], P.platform);
      // SMART 健康度（需管理员权限，失败则留空）
      if (this.snapshot.disks.length > 0) {
        try {
          const smart = await si.disksIO().catch(() => null);
          if (smart) {
            this.snapshot.diskIo = {
              rIO_sec: Math.round(smart.rIO_sec || 0),
              wIO_sec: Math.round(smart.wIO_sec || 0),
              rWaitTime: smart.rWaitTime || 0,
              wWaitTime: smart.wWaitTime || 0
            };
          }
        } catch (e) {
          /* 无权限时静默降级 */
        }
      }
    } catch (e) {
      /* ignore */
    }
  }

  /** 慢速采集：温度、GPU、电池，15 秒一次 */
  async collectSlow() {
    if (this.busy.slow) return;
    this.busy.slow = true;
    try {
      const cpuTemp = await si.cpuTemperature().catch(() => null);
      if (cpuTemp && cpuTemp.main) {
        this.snapshot.cpu.temp = Math.round(cpuTemp.main);
        this.snapshot.cpu.throttled = this.snapshot.cpu.usage > 95 && cpuTemp.main > 90;
      }

      // GPU 查询在部分驱动上需数秒且 CPU 开销高，改为界面需要时按需调用（见 loadGpu）
      const bat = await si.battery().catch(() => null);
      if (bat && bat.hasBattery) {
        this.snapshot.battery = {
          percent: bat.percent,
          isCharging: bat.isCharging,
          health: bat.maxCapacity && bat.designedCapacity
            ? Math.round((bat.maxCapacity / bat.designedCapacity) * 100)
            : null,
          cycleCount: bat.cycleCount || null,
          timeRemaining: bat.timeRemaining || null
        };
      }

      await this.collectDisks();
      this.emit('slow');
    } catch (e) {
      /* ignore */
    } finally {
      this.busy.slow = false;
    }
  }


  /** 采集 Top 进程的完整列表（用户展开时按需拉取） */
  async getFullProcessList(sortBy = 'cpu') {
    // 与周期采集互斥：两个 si.processes() 并发在 Windows 上会让 CPU 短时冲高
    if (this.busy.proc) return [];
    this.busy.procFull = true;
    try {
      const procs = await si.processes();
      const list = (procs.list || []).map((p) => ({
        pid: p.pid,
        name: p.name,
        cpu: Math.round((p.cpu || 0) * 10) / 10,
        mem: p.memRss ? Math.round(p.memRss / 1024 / 1024) : 0,
        memPercent: Math.round((p.mem || 0) * 10) / 10,
        started: p.started,
        user: p.user,
        path: p.path
      }));
      const key = sortBy === 'mem' ? 'mem' : 'cpu';
      return list.sort((a, b) => b[key] - a[key]).slice(0, 60);
    } catch (e) {
      return [];
    } finally {
      this.busy.procFull = false;
    }
  }

  /** 监听端口与外部连接（FR-SYS-08） */
  async getConnections() {
    try {
      const conns = await si.networkConnections();
      const list = (conns || []).map((c) => ({
        protocol: c.protocol,
        local: `${c.localAddress}:${c.localPort}`,
        peer: c.peerAddress ? `${c.peerAddress}:${c.peerPort}` : '—',
        state: c.state,
        pid: c.pid,
        process: c.process
      }));
      const listening = list.filter((c) => /LISTEN/i.test(c.state));
      const established = list.filter((c) => /ESTABLISHED/i.test(c.state));
      return { listening: listening.slice(0, 40), established: established.slice(0, 60), total: list.length };
    } catch (e) {
      return { listening: [], established: [], total: 0, error: '读取连接信息需要更高权限' };
    }
  }
}

module.exports = { SystemCollector, normalizeDisks };
