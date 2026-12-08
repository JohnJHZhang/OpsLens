'use strict';
/**
 * OpsLens 系统运行库检测
 *
 * 目的：很多「软件打不开 / 提示缺少 dll」的根因是运行库缺失。
 * 本模块列出常见运行库的安装情况，并把缺失项明确标出，让 IT 能直接对照补装。
 *
 * 检测策略（按可靠性排序）：
 *   1. 文件探测 —— 检查 System32 / SysWOW64 或安装目录里是否有标志性 dll/目录。
 *      最稳妥：不依赖注册表、不依赖管理员权限、不调用被安全策略拦截的工具。
 *   2. 命令查询 —— .NET 用 dotnet --list-runtimes，能拿到精确版本号。
 * 不用注册表查询：部分企业环境禁用 reg.exe，且需要额外权限。
 */

const fs = require('fs');
const path = require('path');
const P = require('./platform');

const WIN_DIR = process.env.SystemRoot || 'C:\\Windows';
const SYS32 = path.join(WIN_DIR, 'System32');
const SYSWOW = path.join(WIN_DIR, 'SysWOW64');

/** 文件是否存在（任一命中即算存在） */
function anyExists(paths) {
  for (const p of paths) {
    try {
      if (fs.existsSync(p)) return { ok: true, path: p };
    } catch (e) {
      /* 权限不足视为不存在 */
    }
  }
  return { ok: false, path: null };
}

/**
 * 运行库清单
 * required: 是否属于「绝大多数 Windows 软件都依赖」的必备项。
 *           缺失项会以 warn/fail 级别呈现，非必备项仅作信息展示。
 */
const RUNTIME_DEFS = [
  {
    id: 'vcruntime-2015-2022',
    name: 'Visual C++ 2015-2022 运行库',
    vendor: 'Microsoft',
    required: true,
    impact: '大量现代软件（Office 插件、游戏、开发工具）依赖此运行库',
    detect: () => anyExists([
      path.join(SYS32, 'vcruntime140.dll'),
      path.join(SYS32, 'vcruntime140_1.dll')
    ]),
    detail: () => {
      const msvcp = anyExists([path.join(SYS32, 'msvcp140.dll')]);
      return msvcp.ok ? 'vcruntime140 + msvcp140 均在位' : 'vcruntime140 在位，msvcp140 缺失';
    },
    download: 'https://aka.ms/vs/17/release/vc_redist.x64.exe'
  },
  {
    id: 'vcruntime-2013',
    name: 'Visual C++ 2013 运行库',
    vendor: 'Microsoft',
    required: false,
    impact: '旧版软件与部分财务/ERP 客户端依赖',
    detect: () => anyExists([path.join(SYS32, 'msvcr120.dll')]),
    detail: () => 'msvcr120.dll',
    download: 'https://www.microsoft.com/download/details.aspx?id=40784'
  },
  {
    id: 'vcruntime-2012',
    name: 'Visual C++ 2012 运行库',
    vendor: 'Microsoft',
    required: false,
    impact: '较早期的桌面软件依赖',
    detect: () => anyExists([path.join(SYS32, 'msvcr110.dll')]),
    detail: () => 'msvcr110.dll',
    download: 'https://www.microsoft.com/download/details.aspx?id=30679'
  },
  {
    id: 'vcruntime-2010',
    name: 'Visual C++ 2010 运行库',
    vendor: 'Microsoft',
    required: false,
    impact: '老旧行业软件、打印驱动常见依赖',
    detect: () => anyExists([path.join(SYS32, 'msvcr100.dll')]),
    detail: () => 'msvcr100.dll',
    download: 'https://www.microsoft.com/download/details.aspx?id=26999'
  },
  {
    id: 'vcruntime-2008',
    name: 'Visual C++ 2008 运行库',
    vendor: 'Microsoft',
    required: false,
    impact: '极旧软件依赖，多数场景已不需要',
    detect: () => anyExists([path.join(SYS32, 'msvcr90.dll')]),
    detail: () => 'msvcr90.dll',
    download: 'https://www.microsoft.com/download/details.aspx?id=29'
  },
  {
    id: 'ucrt',
    name: 'Universal C Runtime (UCRT)',
    vendor: 'Microsoft',
    required: true,
    impact: 'Windows 10+ 自带的 C 运行时，缺失会导致大量程序启动失败',
    detect: () => anyExists([path.join(SYS32, 'ucrtbase.dll')]),
    detail: () => 'ucrtbase.dll',
    download: null
  },
  {
    id: 'directx-9',
    name: 'DirectX 9.0c 运行库',
    vendor: 'Microsoft',
    required: false,
    impact: '老游戏与部分图形软件依赖 d3dx9 系列',
    detect: () => anyExists([path.join(SYS32, 'd3dx9_43.dll')]),
    detail: () => 'd3dx9_43.dll',
    download: 'https://www.microsoft.com/download/details.aspx?id=35'
  },
  {
    id: 'directx-11',
    name: 'DirectX 11',
    vendor: 'Microsoft',
    required: true,
    impact: 'Win10+ 系统组件，图形密集型应用依赖',
    detect: () => anyExists([path.join(SYS32, 'd3d11.dll')]),
    detail: () => 'd3d11.dll',
    download: null
  },
  {
    id: 'directx-12',
    name: 'DirectX 12',
    vendor: 'Microsoft',
    required: false,
    impact: '较新游戏与 GPU 加速应用依赖',
    detect: () => anyExists([path.join(SYS32, 'd3d12.dll')]),
    detail: () => 'd3d12.dll',
    download: null
  },
  {
    id: 'vulkan',
    name: 'Vulkan 运行库',
    vendor: 'Khronos',
    required: false,
    impact: '部分跨平台图形应用与模拟器依赖',
    detect: () => anyExists([path.join(SYS32, 'vulkan-1.dll')]),
    detail: () => 'vulkan-1.dll',
    download: 'https://vulkan.lunarg.com/sdk/home'
  },
  {
    id: 'openal',
    name: 'OpenAL 音频库',
    vendor: 'Creative',
    required: false,
    impact: '部分游戏与音频软件依赖',
    detect: () => anyExists([
      path.join(SYS32, 'OpenAL32.dll'),
      path.join(SYSWOW, 'OpenAL32.dll')
    ]),
    detail: () => 'OpenAL32.dll',
    download: 'https://www.openal.org/downloads/'
  },
  {
    id: 'msxml6',
    name: 'MSXML 6.0',
    vendor: 'Microsoft',
    required: false,
    impact: '旧版 Web 服务与业务系统客户端依赖',
    detect: () => anyExists([path.join(SYS32, 'msxml6.dll')]),
    detail: () => 'msxml6.dll',
    download: 'https://www.microsoft.com/download/details.aspx?id=3988'
  },
  {
    id: 'webview2',
    name: 'Microsoft Edge WebView2',
    vendor: 'Microsoft',
    required: false,
    impact: '现代 Windows 应用（Electron 之外的混合应用）常用',
    detect: () => anyExists([
      'C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application',
      'C:\\Program Files\\Microsoft\\EdgeWebView\\Application'
    ]),
    detail: () => 'EdgeWebView\\Application',
    download: 'https://developer.microsoft.com/microsoft-edge/webview2/'
  }
];

/** 检测 .NET 运行时（命令方式，可拿到精确版本） */
async function detectDotnet() {
  if (!P.isWin) {
    return {
      id: 'dotnet',
      name: '.NET 运行时',
      vendor: 'Microsoft',
      required: false,
      installed: false,
      versions: [],
      note: '仅在 Windows 上检测'
    };
  }
  const r = await P.execText('dotnet', ['--list-runtimes'], { timeout: 12000 });
  const versions = {};
  for (const line of String(r.text || '').split(/\r?\n/)) {
    const m = line.match(/^(\S+)\s+(\d+\.\d+\.\d+\S*)/);
    if (m) {
      const key = m[1]; // Microsoft.NETCore.App / Microsoft.AspNetCore.App / WindowsDesktop.App
      if (!versions[key]) versions[key] = [];
      versions[key].push(m[2]);
    }
  }
  const hasAny = Object.keys(versions).length > 0;
  return {
    id: 'dotnet',
    name: '.NET 运行时',
    vendor: 'Microsoft',
    required: false,
    installed: hasAny,
    versions,
    note: hasAny ? null : '未安装 dotnet 运行时或未加入 PATH'
  };
}

/** 检测 Java（JRE/JDK） */
function detectJava() {
  const candidates = [
    'C:\\Program Files\\Java',
    'C:\\Program Files (x86)\\Java',
    'C:\\Program Files\\Eclipse Adoptium',
    'C:\\Program Files\\Microsoft\\jdk'
  ];
  const found = [];
  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir)) {
        const subs = fs.readdirSync(dir).filter((s) => !s.startsWith('.'));
        found.push(...subs.slice(0, 4).map((s) => path.join(dir, s)));
      }
    } catch (e) {
      /* ignore */
    }
  }
  return {
    id: 'java',
    name: 'Java 运行时 (JRE/JDK)',
    vendor: 'Oracle / OpenJDK',
    required: false,
    installed: found.length > 0,
    versions: found,
    note: found.length ? null : '未检测到 Java 安装'
  };
}

/**
 * macOS 原生依赖检测
 * macOS 的 C 运行库由系统自带，不会缺失；真正容易出问题的是
 * 命令行工具链、Rosetta（Intel 应用在 Apple Silicon 上运行）、
 * 以及 Xcode 命令行工具缺失导致编译类软件装不上。
 */
function detectMacLibs() {
  const exists = (p) => {
    try {
      return fs.existsSync(p);
    } catch (e) {
      return false;
    }
  };
  const out = [];

  // Rosetta 2：Apple Silicon 上运行 x64 应用必需
  const isArm = process.arch === 'arm64';
  out.push({
    id: 'rosetta2',
    name: 'Rosetta 2',
    vendor: 'Apple',
    required: false,
    installed: !isArm ? true : exists('/Library/Apple/usr/libexec/oah'),
    detail: !isArm ? 'Intel 机型无需' : (exists('/Library/Apple/usr/libexec/oah') ? '已安装' : '未安装'),
    impact: isArm ? '运行 Intel 版本应用时需要，缺失会导致这类应用无法启动' : '仅 Apple Silicon 需要',
    download: null
  });

  // Xcode Command Line Tools
  const clt = exists('/Library/Developer/CommandLineTools');
  out.push({
    id: 'xcode-clt',
    name: 'Xcode Command Line Tools',
    vendor: 'Apple',
    required: false,
    installed: clt,
    detail: clt ? '已安装' : '未安装',
    impact: '编译安装软件时需要（git、make、clang 等）',
    download: null
  });

  // Homebrew
  const brew = exists('/opt/homebrew/bin/brew') || exists('/usr/local/bin/brew');
  out.push({
    id: 'homebrew',
    name: 'Homebrew',
    vendor: 'Community',
    required: false,
    installed: brew,
    detail: brew ? (exists('/opt/homebrew/bin/brew') ? '/opt/homebrew' : '/usr/local') : '未安装',
    impact: 'macOS 上安装开发工具与运行库的主流方式',
    download: 'https://brew.sh'
  });

  // Java 常需要单独装
  return out;
}

/**
 * 检测全部运行库
 * @returns {{items:Array, missing:Array, requiredMissing:Array, score:number}}
 */
async function detectRuntimes() {
  const items = [];

  if (!P.isWin) {
    // macOS / Linux 不使用 DLL，运行库由系统与包管理器统一维护。
    // 这里换一套更贴合的目标：.NET、Java、以及 macOS 上最常缺失的原生库。
    const dotnet = await detectDotnet();
    const java = detectJava();
    items.push(dotnet, java);

    if (P.isMac) {
      items.push(...detectMacLibs());
    }

    const installedCount = items.filter((i) => i.installed).length;
    const missing = items.filter((i) => !i.installed);
    return {
      items,
      missing,
      requiredMissing: missing.filter((i) => i.required),
      score: items.length ? Math.round((installedCount / items.length) * 100) : null,
      installedCount,
      totalCount: items.length,
      note: P.isMac
        ? 'macOS 的原生运行库随系统提供，此处检测开发与运行时依赖'
        : 'Linux 运行库由系统包管理器维护，此处仅检测 .NET 与 Java'
    };
  }

  for (const def of RUNTIME_DEFS) {
    let hit = { ok: false, path: null };
    try {
      hit = def.detect();
    } catch (e) {
      hit = { ok: false, path: null };
    }
    items.push({
      id: def.id,
      name: def.name,
      vendor: def.vendor,
      required: def.required,
      installed: hit.ok,
      path: hit.path,
      detail: hit.ok ? def.detail() : null,
      impact: def.impact,
      download: def.download
    });
  }

  // .NET 与 Java
  const dotnet = await detectDotnet();
  items.push(dotnet);
  items.push(detectJava());

  const missing = items.filter((i) => !i.installed);
  const requiredMissing = missing.filter((i) => i.required);
  const installedCount = items.filter((i) => i.installed).length;

  return {
    items,
    missing,
    requiredMissing,
    score: Math.round((installedCount / items.length) * 100),
    installedCount,
    totalCount: items.length
  };
}

module.exports = { detectRuntimes, RUNTIME_DEFS };
