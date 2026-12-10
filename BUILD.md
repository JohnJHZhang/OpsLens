# OpsLens 跨平台构建说明

## 在 macOS 上打包（最短路径）

```bash
# 1. 安装依赖（纯 JS，无需编译原生模块）
npm install

# 2. 先自检：确认所有平台分支在 macOS 上可用
npm run test:mac

# 3. 打包
npm run build:mac:arm64    # Apple Silicon（M1~M4）
npm run build:mac:x64      # Intel Mac
npm run build:mac          # 两个架构都出
npm run build:mac:universal # 通用二进制（体积翻倍，但一份兼容两种芯片）
```

产物在 `dist/`：
- `OpsLens-<version>-arm64.dmg`
- `OpsLens-<version>-x64.dmg`

**依赖无原生模块**：唯一的生产依赖 `systeminformation` 是纯 JavaScript，
不含 `.node` 二进制，因此 macOS 上 `npm install` 不需要 Xcode 编译工具链，
也不存在跨平台 ABI 不匹配问题。

## 架构：平台差异集中在 `platform.js`

`platform.js` 是所有 Windows / macOS 命令差异、输出格式差异、编码差异的唯一收敛点。
业务层（`probe.js` / `engine.js` / `main.js` / `wifi.js` / `runtime.js`）不出现裸平台判断。

### 关键差异对照

| 能力 | Windows | macOS | 注意点 |
|---|---|---|---|
| ping | `ping -n 4 -w 1200` | `ping -c 4 -W 4000` | `-w`/`-W` 语义不同；macOS 时延带小数 |
| 默认网关 | `route print 0.0.0.0` | `route -n get default` | 输出结构完全不同，需分别解析 |
| ARP | `arp -a <ip>`，MAC 用短横线 | `arp -n <ip>`，MAC 用冒号 | 未解析时 macOS 输出 `(incomplete)` |
| 系统 DNS | PowerShell `Get-DnsClientServerAddress` | `scutil --dns` 的 `nameserver[n]` | macOS 会列出多个 resolver |
| 路由追踪 | `tracert -d -h 12 -w 900` | `traceroute -n -m 12 -w 2` | **`-w` 单位：Windows 毫秒，macOS 秒**。传错会让命令挂死 |
| 刷新 DNS | `ipconfig /flushdns` | `dscacheutil -flushcache` + `killall -HUP mDNSResponder` | 两步，第二步需 root |
| 无线 SSID | systeminformation | `networksetup -getairportnetwork en0` | macOS 14.4 起 `airport` 命令已移除 |
| WiFi 详情 | `netsh wlan show interfaces` | `system_profiler SPAirPortDataType` | macOS 需定位权限，否则 SSID 为 `<redacted>` |
| 周边 AP 扫描 | `netsh wlan show networks mode=bssid` | 同 `system_profiler`，但**需权限** | 无权限时列表为空，界面需给出授权指引 |
| 网络计数器 | `netstat -e` | `netstat -ib` | macOS 同一接口多行，需按接口名去重并排除 `lo0` |
| 输出编码 | **GBK**（`ping`/`arp`）但 **netsh 是 UTF-8** | UTF-8 | 需 UTF-8 严格解码失败再回退 GBK |
| 系统盘 | `C:` | `/` | APFS 会把同一容器挂载多次，需折叠 |
| 托盘图标 | 彩色状态点 | 单色模板图 | macOS 模板图由系统自动反色 |
| 日志目录 | `%APPDATA%\OpsLens\logs` | `~/Library/Application Support/OpsLens/logs` | 不能用 tmpdir，重启会丢 |
| 温度 | 通常可读 | Apple Silicon 不开放 | 缺失属平台限制，需说明而非报错 |

### macOS 特有注意事项

**1. WiFi 扫描需要定位权限（macOS 13+）**

macOS 把「读取周边 WiFi 列表」归入定位权限管理。未授权时：
- `system_profiler` 输出的 SSID 会变成 `<redacted>`
- 周边网络列表为空

处理方式：`platform.js` 提供 `isWifiRedacted()` 识别这种情况，
界面显示「请在 系统设置 → 隐私与安全性 → 定位服务 中授权 OpsLens」，
而不是笼统地说「未扫描到」。

`Info.plist` 中的用途说明（`NSLocationUsageDescription`）已配置，
这是弹窗授权的前提，缺失会被系统直接拒绝。

**2. Apple Silicon 的温度数据**

M 系列芯片的 SMC 不通过 `systeminformation` 使用的传统接口暴露温度，
读取结果为空。界面显示「Apple 芯片未开放温度接口」，属平台限制。

**3. 必须关闭 App Sandbox**

诊断功能需要执行 `ping` / `traceroute` / `netstat` 等系统命令。
开启沙箱会拦截子进程执行，因此 `entitlements.mac.plist` 中显式声明
`com.apple.security.app-sandbox = false`。本工具为只读诊断类应用，
不修改系统状态，符合不沙箱化的正当理由。

## 构建命令

```bash
# Windows 便携版（免安装，单文件）
npm run build:win        # → dist/OpsLens-<version>.exe

# macOS（必须在 macOS 机器上执行，无法交叉编译）
npm run build:mac        # → dist/OpsLens-<version>-{x64,arm64}.dmg
npm run build:mac:arm64  # 仅 Apple Silicon
npm run build:mac:x64    # 仅 Intel

# 重新生成图标（改了 logo 时）
npm run build:icons
```

### 为什么 macOS 版本必须在 Mac 上打包

DMG 封装依赖 macOS 的 `hdiutil`，代码签名依赖 `codesign`，两者在 Windows/Linux 上不存在，
electron-builder 也无法模拟。因此本仓库已完整配置好 macOS 构建参数，但产物只能在 macOS 上生成。

### 实测产物（2026-12-10，Apple M1 Pro，v1.3.0）

```bash
# macOS 双架构
npx electron-builder --mac dmg --arm64   # → dist/OpsLens-1.3.0-arm64.dmg   85.2 MB
npx electron-builder --mac dmg --x64     # → dist/OpsLens-1.3.0-x64.dmg     90.8 MB
# Windows（在 macOS 上交叉打包）
npx electron-builder --win portable      # → dist/OpsLens-1.3.0.exe         71.1 MB
```

v1.3.0 起 `afterPack` 钩子会自动做 ad-hoc 深度签名，构建日志里不再出现
`skipped macOS application code signing`，而是打印 `codesign --verify` 的自检结果。
若自检失败，**构建会直接失败**，不会产出坏包。

三个产物的架构已核对：arm64 DMG 主程序为 `arm64`，x64 DMG 为 `x86_64`，
Windows exe 为 `PE32+ x86-64`（不是误打的 Aarch64）。
`app.asar` 内 14 个顶层脚本齐全（含 `inspector.js`、`sysx.js`）与 9 个渲染层文件 / 7 个渲染脚本（含 `inspector-page.js`）。
打包版实测十一个页面导航全部就绪，新增八个 IPC 接口返回正常。

> **`build.files` 是白名单，不是黑名单**：新模块如果没有列进去，开发模式一切正常，打包后才会 `Cannot find module`。v1.2.0 曾漏掉 `cleaner.js`，v1.3.0 补 `inspector.js` / `sysx.js` 时特意核对了 asar 内容清单，而不是只看构建成功。

**坑：x64 包下载可能被拼成损坏文件**

现象：`electron-builder --mac --x64` 报
`ENOENT: rename .../MacOS/Electron -> .../MacOS/OpsLens`，且日志里出现多次 `retrying attempt=1`。

原因是 `~/Library/Caches/electron/electron-v33.4.11-darwin-x64.zip` 被写成了 287MB
（官方仅 104,434,495 字节），zip 中央目录已损坏，解包出来的 `Electron.app` 里没有主可执行文件。

处理：删掉该缓存，用 curl 完整下载后再打包（`unzip -t` 应零错误）。

```bash
rm -f ~/Library/Caches/electron/electron-v33.4.11-darwin-x64.zip
curl -L --retry 5 -o ~/Library/Caches/electron/electron-v33.4.11-darwin-x64.zip \
  https://github.com/electron/electron/releases/download/v33.4.11/electron-v33.4.11-darwin-x64.zip
```

arm64 包同理（缓存里已有可用副本，故首次 arm64 打包仅 14 秒）。

**从 Electron 宿主内构建时**需清掉宿主注入的两个环境变量，否则 electron-builder 会被
`ELECTRON_RUN_AS_NODE` 影响、`NODE_OPTIONS` 的 shim 也会进子进程：

```bash
env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac dmg
```


## macOS 签名与公证

### Ad-hoc 深度签名（v1.3.0 起，默认生效）

内部使用不需要 Apple 证书，但**必须做 ad-hoc 签名**，否则会踩下面这个坑：

**症状**：双击产物报「已损坏，无法打开，你应该将它移到废纸篓」，或者报「未打开，因其包含恶意软件」。

**根因**：`electron-builder` 在没有证书时会保留 Electron 预置的 `linker-signed` adhoc 二进制。这个二进制有三个特征：

| 检查项 | 坏包的表现 |
|---|---|
| `codesign -dv` 的 `Identifier` | `Electron`（不是你的 bundle id） |
| `Sealed Resources` | `none`（资源未封印） |
| 主程序签名来源 | Electron 官方 CI 签的链接器签名 |

打包过程中 `Info.plist` 被替换、`app.asar` 被写入，但签名没重做——资源封印与实际内容对不上，Gatekeeper 就判定「已损坏」；残留的 Electron 标识又让它看起来像个被篡改过的 Electron，于是报「恶意软件」。

**修复**：三个改动缺一不可。

1. `package.json` 里关掉强化运行时，并显式声明不签名，把签名权交给钩子：
   ```json
   "mac": {
     "hardenedRuntime": false,
     "identity": null
   }
   ```
   `hardenedRuntime: true` 而没有真实证书是**必然产坏包**的组合——electron-builder 会打上强化运行时标记，却无法真正签名。

2. 新增 `.devtools/afterPack.cjs`，在打包后重做深度签名并自检：
   ```js
   exports.default = async function afterPack(context) {
     if (context.electronPlatformName !== 'darwin') return;
     const appName = context.packager.appInfo.productFilename;
     const appPath = path.join(context.appOutDir, `${appName}.app`);
     stripXattrs(appPath);                                    // 先清扩展属性，避免签名被污染
     run('codesign', ['--force', '--deep', '--sign', '-', appPath]);
     stripXattrs(appPath);
     run('codesign', ['--verify', '--deep', '--strict', appPath]);  // 自检失败即让构建失败
   };
   ```

3. `package.json` 挂上钩子：
   ```json
   "build": { "afterPack": ".devtools/afterPack.cjs" }
   ```

签名后的正确状态（可用 `codesign -dv --verbose=4 dist/mac-arm64/OpsLens.app` 核对）：

```
Identifier=com.opslens.desktop
CodeDirectory ... flags=0x2(adhoc)
Sealed Resources version=2 rules=13 files=10
```

`afterPack` 里的 `codesign --verify` 是关键——它把「包坏了」的发现时间从用户双击那一刻提前到构建时。构建绿了就是能打开。

### 正式分发（对外）

ad-hoc 签名只解决「本机能打开」，不构成 Apple 公证。发给外部用户仍需：

1. **Apple Developer Program 账号**（每年 99 美元）
2. 在 Mac 上导入证书：
   ```bash
   # 从 .p12 导入到登录钥匙串
   security import cert.p12 -k ~/Library/Keychains/login.keychain-db
   ```
3. 设置环境变量后重新打包（**同时要删掉 `identity: null`**，否则证书不会被使用）：
   ```bash
   export CSC_LINK=/path/to/cert.p12
   export CSC_KEY_PASSWORD=证书密码
   export APPLE_ID=your@apple.id
   export APPLE_APP_SPECIFIC_PASSWORD=xxxx-xxxx-xxxx-xxxx
   export APPLE_TEAM_ID=ABCDE12345
   npm run build:mac
   ```
4. 公证（notarize）通过后，用户首次打开不再有警告。

**临时绕过**（仅供内部测试，v1.3.0 之后一般不需要）：用户右键点击 app → 打开，或在终端执行
```bash
xattr -cr /Applications/OpsLens.app
```

## 权限说明

macOS 采用「沙箱 + 按需授权」，与 Windows 的「管理员全权」模型不同：

| 功能 | 所需权限 | 说明 |
|---|---|---|
| 六层网络探测 | 无 | 普通用户即可，只读 |
| CPU / 内存 / 磁盘 | 无 | 通过系统 API 读取 |
| CPU 温度 | 无 | Apple Silicon 上 systeminformation 通常读不到，界面会显示「未提供」 |
| 无线信号强度 | 无 | 走 system_profiler |
| 刷新 DNS | 部分需 root | 清缓存可做，重载 mDNSResponder 需提权 |
| 修改网络配置 | root | V1 未实现，仅给出手动步骤 |

`build/entitlements.mac.plist` 已按最小权限原则配置：只开 JIT（Electron 必需）、网络客户端、用户选择文件读写。

## Apple Silicon 适配

- 已配置 `arch: ["x64", "arm64"]`，会同时产出两个 DMG
- 推荐优先分发 arm64（M 系列原生），x64 版本在 M 系列上通过 Rosetta 2 运行
- CPU 温度、GPU 占用等指标在 Apple Silicon 上支持有限，`systeminformation` 部分接口返回空值，代码已做降级处理（显示「—」并说明原因，不报错）

## 测试

```bash
npm run test:platform    # 29 项：命令输出解析、磁盘识别、流量计数器
npm run test:mac         # 36 项：macOS 适配专项（命令/解析/打包/图标/主进程）
```

**`test:mac` 是本项目跨平台能力的守门测试。** 它在 Windows/Linux 上通过模拟
`process.platform='darwin'` 来校验 macOS 代码路径，在真实 macOS 上则直接跑真实命令。

覆盖范围：

| 分组 | 检查内容 |
|---|---|
| 平台层命令 | traceroute 的 `-w` 必须是秒、ping 用 `-c/-W`、路由用 `route -n get`、计数器用 `netstat -ib` |
| 输出解析 | macOS ping（小数时延/全丢包）、route、arp（incomplete）、SSID（含 `<redacted>`）、netstat -ib 去重 |
| Wi-Fi 解析 | system_profiler 全字段、信道↔频率换算、SNR 分级 |
| 系统盘 | APFS 重复挂载折叠、系统盘取 `/` 而非 `C:` |
| 运行库 | macOS 分支返回字段完整（无 `undefined`）、含 Rosetta/Xcode/Homebrew 检测 |
| 打包配置 | dmg target 双架构、icns 结构合法、entitlements 关沙箱、Info.plist 有定位说明、hardenedRuntime |
| 托盘图标 | macOS 模板图为 16/32px PNG、Windows 四状态齐备 |
| 主进程 | hiddenInset + 红绿灯、关窗不退出、应用菜单（复制粘贴）、模板图 |

**在 Mac 上打包前请先跑 `npm run test:mac`**，36 项全绿再出包，能避免打出跑不起来的 DMG。

## 已验证 / 未验证

**已验证（本机可执行）**
- Windows 六层探测端到端，9 秒级完成
- 65 项单元测试（29 平台解析 + 36 macOS 适配）全通过
- 双平台渲染：Windows 标题栏 16px 内边距 + 自绘按钮；macOS 84px + 系统红绿灯
- 两平台 UI 零布局溢出、零 JS 错误
- 图标：icns 10 元素类型全部合规；托盘 PNG 在 Electron 中 `isEmpty()===false`
- 依赖无原生模块，macOS `npm install` 无需编译工具链

**已验证（2026-11-28，macOS 27.2.1 / Apple M1 Pro / arm64，Electron 33.4.11）**

首次在真实 Mac 上跑通，以下是实测结果，可据此关闭原先的「未验证」项：

- `npm install` 2 分钟装完 418 个包，**无任何原生模块编译**，无需 Xcode
- `npm run test:platform` 32/32、`npm run test:mac` 36/36 全绿
- **macOS 真实命令输出全部解析正确**：`route -n get default` 取到网关 10.31.2.1、
  `ping -c/-W` 时延、`scutil --dns` 的 nameserver、`netstat -ib` 去重、SSID 读取均正常
  —— 原先「未验证（需真机）」里的第一条已关闭
- **六层探测端到端成功**：L1 网卡 94% / L2 网关 3ms / L3 DNS 2ms / L4 出口 12ms /
  L5 目标 4/4 / L6 质量 15ms，总耗时 9.6s，健康度 94（优秀）
- 六个页面（总览/网络/系统/显示/诊断包/设置）渲染正常，横向零溢出、控制台零错误
- Apple Silicon 上温度确实读不到，界面按设计显示「Apple 芯片未开放温度接口」，
  不报错、不出现 `undefined`
- 显示页正确识别 2 台显示器与 Apple M1 Pro 显卡

**v1.2.0 打包记录（已实机验证）**

| 产物 | 体积 | 校验 |
|---|---|---|
| `OpsLens-1.2.0-arm64.dmg` | 86 MB | `hdiutil verify` VALID |
| `OpsLens-1.2.0-x64.dmg` | 89 MB | `hdiutil verify` VALID |
| `OpsLens-1.2.0.exe` | 71 MB | PE32+ x86-64，便携版单文件 |

打包版实机验证（从 DMG 复制出的 .app 启动，非开发版）：

- 版本号 `v1.2.0` 正确显示
- 46 个 IPC 通道全部挂载，12 个清理接口可用
- 真实扫描返回正确：垃圾 3 条、残留 10 条
- 四语言切换正常：`Layer Status` / `レイヤ状態` / `網路分層狀態` / `网络分层状态`
- 壁纸、AutoText、CleanPage 四个新模块均已加载

**打包时遇到的两个坑（都会导致产物不可用）**

1. **`cleaner.js` 漏在 `build.files` 之外** —— 默认文件清单是白名单，
   没列进去的模块不会被打包。表现是安装后清理功能全部失效，
   且开发模式下完全正常，很难联想到打包配置。
   现已加入清单，并写了校验脚本核对 `require` 与 `files` 是否一致。

2. **Windows 版默认按当前机器架构打包** —— 在 Apple Silicon 上执行
   `electron-builder --win portable` 会打出 **Aarch64** 的 exe，
   在普通 Intel/AMD 机器上根本无法运行。
   必须显式加 `--x64`，`package.json` 的 `build` / `build:win` / `build:all`
   均已固定该参数。核对方法：

   ```bash
   file dist/win-unpacked/OpsLens.exe
   # 期望：PE32+ executable (GUI) x86-64, for MS Windows
   # 错误：Aarch64
   ```

**v1.3.0 打包版实机验证（2026-12-10，从 `dist/mac-arm64/OpsLens.app` 直接启动）**

| 产物 | 体积（真实字节） | 校验 |
|---|---|---|
| `OpsLens-1.3.0-arm64.dmg` | 85.2 MB | `codesign --verify --deep --strict` 通过 |
| `OpsLens-1.3.0-x64.dmg` | 90.8 MB | `codesign --verify --deep --strict` 通过 |
| `OpsLens-1.3.0.exe` | 71.1 MB | `PE32+ x86-64`，便携版单文件 |

> 体积请用 `stat -f%z` 取，**不要用 `du`**——`du` 报的 96 MB 是 APFS 磁盘块占用，不是文件大小。

打包版经 CDP 实测（`--remote-debugging-port`）：

- 窗口正常创建，`document.title` 为 `OpsLens`，**零 FATAL**
- 11 个导航项全部就位：总览/进程/网络/系统/启动项/服务/用户与存储/显示/清理/诊断包/设置
- `preload` 暴露 **54 个 API**，新增的 8 个（`listProcesses` / `inspectProcess` / `processAction` / `getStartupItems` / `getServices` / `getStorageDetail` / `getUsers` / `revealPath`）全部为 `function`
- **启动项 36 条**：`17 系统守护 + 19 用户代理`，真实路径正确显示（`com.docker.socket`、`com.microsoft.OneDriveStandaloneUpdaterDaemon` 等），长路径正确省略
- **用户与存储**：本机账号 `JohnJHZhang` UID 501 `/bin/zsh` 带管理员徽章、当前登录人；登录会话 3 条（`console` / `ttys000` / `ttys001`）
- **APFS 说明与措辞生效**：`/` 与 `/System/Volumes/VM` 均显示「容器共享空间 · 可用 442 GB」，顶部注明「APFS 容器内的宗卷共享同一空间池，各宗卷显示的容量与剩余是容器总量而非独占值」
- **总览**：健康度 97「优秀」，六层全部有值（网卡 100% / 网关 5ms / DNS 10ms / 出口 27ms / 目标服务 4/4 / 链路质量 21ms），耗时 6.3s；CPU 温度显示「Apple 芯片未开放温度接口」而非 0
- **服务页**：显示「—」+「无法读取服务列表，可能是系统权限限制或命令不可用」，未伪造 0（原因见下方环境注意事项）
- **进程页**：显示「读取失败 · spawn EPERM」，未伪造「共 0 个进程」

**排查「打包版静默退出」时踩的三个假象**（结论：并非应用缺陷）

一度以为打包版启动即退出，实际是三个探针自身的问题叠加：

1. **`| head -40` 会杀掉被观测进程** —— 管道读满后 SIGPIPE 让 Electron 提前退出，看起来像「静默退出」。日志必须重定向到文件，不能接 `head`。
2. **忘了清 `ELECTRON_RUN_AS_NODE`** —— 打包二进制会退化成纯 Node，把 `--user-data-dir`、`--remote-debugging-port` 全当成 node 参数，报 `bad option: --user-data-dir=...`。用 `spawn` 时必须显式删除该变量。
3. **GPU 在受限沙箱里连续崩溃到 FATAL** —— 只加 `--no-sandbox` 不够，还要加 `--disable-gpu --disable-gpu-compositing`。否则 Chromium 在 GPU 进程第 9 次崩溃后主动中止：

   ```
   FATAL:gpu_data_manager_impl_private.cc(423)] GPU process isn't usable. Goodbye.
   退出码 133 (= 128+5 SIGTRAP)
   ```

   对照组验证：**未打包的官方 Electron 同样报 `sandbox initialization failed`**，证明是宿主环境限制而非产物问题。

**环境注意事项（非应用缺陷）**

- 若从 WorkBuddy 等 Electron 宿主内启动，环境自带 `ELECTRON_RUN_AS_NODE=1`，
  会让 Electron 退化成纯 Node 而报 `app.requestSingleInstanceLock is not a function`。
  启动时需清掉：`env -u ELECTRON_RUN_AS_NODE ...`
- 受限沙箱内 Chromium 自身沙箱无法初始化（`sandbox initialization failed`），
  需加 `--no-sandbox --disable-gpu --disable-gpu-compositing`；同时 `ps` / `launchctl`
  被禁会让进程列表与 `launchctl list` 失败（`spawn EPERM`），属宿主机限制，
  界面会如实报「读取失败 / 无法读取」而不是显示 0
- arm64 DMG 构建时偶发 `unable to execute hdiutil ... Exit code: 1`，
  electron-builder 会自动重试；若产物已生成且 `hdiutil verify` 通过，
  说明只是重试链中的一次失败，不影响结果

**未验证（需真机）**
- Apple Developer 签名与公证流程（ad-hoc 签名已在本机验证通过）
- 托盘模板图在深色/浅色菜单栏下的实际效果
- WiFi 定位授权弹窗的首次交互
- Windows 版在真实 Windows 机器上的运行（当前仅验证了产物架构与内部完整性）
- 进程/服务两个模块在**不受限**环境下的真实数据（本次受宿主机限制，仅验证了失败态的如实上报）

**建议的首次 Mac 验证顺序**
1. `npm install` → `npm run test:mac`（应 36/36）
2. `npm start` 直接跑开发版，逐个页面点一遍
3. 重点看 WiFi 页：是否弹出定位授权；授权后 SSID 与周边列表是否出现
4. 清理页逐个标签扫一遍，确认扫描结果与风险分级合理
5. `npm run build:mac:arm64` 出包，装上运行
