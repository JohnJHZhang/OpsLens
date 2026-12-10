'use strict';
/**
 * electron-builder afterPack 钩子
 *
 * 解决两个历史 BUG：
 *   1)「未打开 OpsLens.app，因其包含恶意软件」
 *   2)「OpsLens 已损坏，无法打开，你应该将它移到废纸篓」
 *
 * 根因：electron-builder 在未配置身份（identity=null）时，直接把 Electron 预置
 * 二进制拷进产物却未重新签名。该二进制自身是 linker-signed 的 adhoc 签名，
 * Identifier 仍为 `Electron`，Sealed Resources 为 none。Gatekeeper 一旦校验
 * 资源封印与实际内容不符（我们替换了 Info.plist、注入了 app.asar），就会报
 * 「已损坏」；而残留的 Electron 标识会让部分系统判为「来源不可信」。
 *
 * 修复：拷贝完成后对 .app 做一次完整的 ad-hoc 深度签名，让 CodeDirectory 与
 * 资源封印重新与真实内容一致，并把 Identifier 改写为应用的 bundle id。
 *
 * 注意：ad-hoc 签名不等于 Apple 公证。他人机器首次打开仍需「右键 → 打开」
 * 一次，或在系统设置中允许；对外分发请配置 Developer ID（见 BUILD.md）。
 */

const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', ...opts });
}

/** 递归清除扩展属性（尤其是 com.apple.quarantine），避免本地构建产物自锁 */
function stripXattrs(target) {
  try {
    run('xattr', ['-cr', target]);
  } catch (e) {
    // 无扩展属性时 xattr 返回非零，属正常情况
  }
}

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;

  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);

  if (!fs.existsSync(appPath)) {
    throw new Error(`[afterPack] 未找到应用包：${appPath}`);
  }

  console.log(`[afterPack] 正在为 ${appName}.app 重做 ad-hoc 签名…`);

  // 1. 清除隔离与继承属性，防止本地构建产物被自身隔离策略拦截
  stripXattrs(appPath);

  // 2. 深度签名。--deep 会对 Frameworks、Helpers、可执行文件逐一处理，
  //    这是 Electron 应用能通过严格校验的必要步骤。
  try {
    run('codesign', ['--force', '--deep', '--sign', '-', appPath]);
  } catch (e) {
    const msg = (e.stderr || e.stdout || e.message || '').toString();
    throw new Error(`[afterPack] ad-hoc 签名失败：${msg}`);
  }

  // 3. 签名后再次清理：某些情况下 codesign 会重建属性
  stripXattrs(appPath);

  // 4. 自我校验，签名不通过就让构建失败，避免把坏包发出去
  try {
    run('codesign', ['--verify', '--deep', '--strict', appPath]);
    const info = run('codesign', ['-dv', '--verbose=2', appPath]);
    const idLine = info.split('\n').find((l) => l.startsWith('Identifier=')) || '';
    console.log(`[afterPack] 签名校验通过 · ${idLine.trim()}`);
  } catch (e) {
    const msg = (e.stderr || e.stdout || e.message || '').toString();
    throw new Error(`[afterPack] 签名自检未通过：${msg}`);
  }
};
