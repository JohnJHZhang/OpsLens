#!/bin/bash
# OpsLens macOS 一键打包脚本
#
# 用法（在 macOS 上执行）：
#   ./build-mac.sh              # 自动检测芯片并打包
#   ./build-mac.sh arm64        # 仅 Apple Silicon
#   ./build-mac.sh x64          # 仅 Intel
#   ./build-mac.sh universal    # 通用二进制（体积约翻倍）
#
# 前置要求：Node.js 18+、npm。不需要 Xcode 编译工具链
#（本项目无原生模块，systeminformation 是纯 JS）。

set -e

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
BLUE='\033[0;34m'
NC='\033[0m'

info()  { echo -e "${BLUE}[信息]${NC} $1"; }
ok()    { echo -e "${GREEN}[成功]${NC} $1"; }
warn()  { echo -e "${YELLOW}[注意]${NC} $1"; }
fail()  { echo -e "${RED}[失败]${NC} $1"; exit 1; }

# ---------- 0. 环境检查 ----------
if [ "$(uname)" != "Darwin" ]; then
  fail "此脚本只能在 macOS 上运行（当前系统：$(uname)）。
DMG 封装依赖 macOS 的 hdiutil，代码签名依赖 codesign，无法在 Windows/Linux 上完成。
在 Windows 上请用：npm run build:win"
fi

command -v node >/dev/null 2>&1 || fail "未找到 node，请先安装 Node.js 18+"
NODE_MAJOR=$(node -v | sed 's/v\([0-9]*\).*/\1/')
if [ "$NODE_MAJOR" -lt 18 ]; then
  fail "Node.js 版本过低（当前 $(node -v)），需要 18 或更高"
fi

cd "$(dirname "$0")"
info "工作目录：$(pwd)"

# ---------- 1. 确定目标架构 ----------
ARCH="${1:-auto}"
MACHINE_ARCH=$(uname -m)

if [ "$ARCH" = "auto" ]; then
  if [ "$MACHINE_ARCH" = "arm64" ]; then
    ARCH="arm64"
  else
    ARCH="x64"
  fi
  info "自动检测：本机 $MACHINE_ARCH → 打包 $ARCH"
fi

case "$ARCH" in
  arm64)     BUILDER_FLAG="--arm64" ;;
  x64)       BUILDER_FLAG="--x64" ;;
  universal) BUILDER_FLAG="--universal" ;;
  *)         fail "未知架构：$ARCH（可选 arm64 / x64 / universal）" ;;
esac

# ---------- 2. 安装依赖 ----------
if [ ! -d "node_modules" ]; then
  info "安装依赖…"
  npm install || fail "npm install 失败"
else
  info "node_modules 已存在，跳过安装（如需重装请先删除该目录）"
fi

# ---------- 3. 图标检查 ----------
if [ ! -f "build/icon.icns" ]; then
  warn "缺少 build/icon.icns，尝试重新生成…"
  if command -v python3 >/dev/null 2>&1; then
    python3 -c "import PIL" 2>/dev/null || {
      warn "缺少 Pillow，安装中…"
      python3 -m pip install --quiet Pillow
    }
    python3 build-icons.py || fail "图标生成失败"
  else
    fail "缺少 icon.icns 且无 python3 可用，请手动提供图标"
  fi
fi
ok "图标就绪：build/icon.icns"

# ---------- 4. 自检 ----------
info "运行跨平台自检（应为 36 项全通过）…"
if node .devtools/test-mac.js; then
  ok "自检通过"
else
  fail "自检未通过，请先修复再打包"
fi

info "运行平台解析测试（应为 41 项全通过）…"
if node .devtools/test-platform.js; then
  ok "解析测试通过"
else
  warn "解析测试有失败项，建议排查后再出包"
fi

# ---------- 5. 打包 ----------
info "开始打包 macOS ($ARCH)…"
rm -rf dist/*.dmg dist/mac dist/mac-arm64 dist/mac-universal 2>/dev/null || true
export ELECTRON_BUILDER_CACHE="${ELECTRON_BUILDER_CACHE:-$HOME/Library/Caches/electron-builder}"

npx electron-builder --mac dmg $BUILDER_FLAG || fail "打包失败"

# ---------- 6. 结果 ----------
echo ""
DMGS=$(ls -1 dist/*.dmg 2>/dev/null || true)
if [ -z "$DMGS" ]; then
  fail "未生成 DMG，请检查上方日志"
fi

ok "打包完成："
for f in $DMGS; do
  SIZE=$(du -h "$f" | cut -f1)
  echo "  $f  ($SIZE)"
done

echo ""
info "后续步骤："
echo "  1. 双击 DMG 挂载，把 OpsLens 拖到 Applications"
echo "  2. 首次打开若提示「无法验证开发者」："
echo "     右键点击 App → 打开，或执行："
echo "     sudo xattr -dr com.apple.quarantine /Applications/OpsLens.app"
echo "  3. 打开后进入「网络」页，系统会请求定位权限 ——"
echo "     必须允许，否则无法读取当前 WiFi 名称与周边网络列表"
echo ""
warn "此包未签名公证。分发给他人前建议配置签名（见 BUILD.md「macOS 签名与公证」）"
