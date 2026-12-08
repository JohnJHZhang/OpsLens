"""
重新设计 OpsLens 图标

设计构思（v2）：
  旧版是「同心圆环 + 中心点」，形态接近镜头/光圈，但辨识度一般，
  缩小到 16px 时只剩一个点，与其他工具类软件难以区分。

  新版用「雷达扫描」语义：
    - 外圈整环 + 一个缺口 → 扫描波束开口，暗示"正在探测"
    - 中心实心圆 → 被监测的本机
    - 一条从中心射向缺口的射线 → 波束方向
    - 外部两道短弧 → 由内向外扩散的探测波
  这套符号在 16px 下仍能看出「环 + 缺口 + 中心点」的骨架，
  比纯同心圆更好辨认，也更贴合"运维探测"的产品定位。

一次生成，供三处复用，保证 logo / 菜单栏 / 托盘视觉同源：
  1. 应用图标 build/icon.ico / icon.icns / icon.png
  2. 托盘图标 tray-icons.js（内嵌 base64 PNG）
  3. 界面品牌标识（内联 SVG，与本文件同一几何比例）

为什么托盘用内嵌 PNG 而非 SVG data URL：
Electron 的 nativeImage.createFromDataURL 只支持 PNG/JPEG，
传 SVG data URL 会得到空图像 —— 这正是托盘图标显示异常的根因。
"""
from PIL import Image, ImageDraw
import base64
import io
import json
import math
import os
import struct

ROOT = os.path.dirname(os.path.abspath(__file__))
BUILD = os.path.join(ROOT, 'build')
os.makedirs(BUILD, exist_ok=True)

BLUE = (0, 113, 227, 255)
STATES = {
    'ok': (52, 199, 89, 255),      # #34C759
    'warn': (255, 159, 10, 255),   # #FF9F0A
    'fail': (255, 59, 48, 255),    # #FF3B30
    'idle': (142, 142, 147, 255),  # #8E8E93
}

# 波束方向（度）。PIL 的 0 度在正右方，顺时针为正；-55 度指向右上
BEAM_ANGLE = -55
BEAM_HALF_GAP = 34


def draw_mark(size, color, with_waves=True, bg=None, padding_ratio=0.0, mono=False):
    """
    绘制雷达扫描符号。
    size: 输出边长
    color: 主色
    with_waves: 是否绘制外部扩散弧（小尺寸下关闭，避免糊）
    bg: 圆角矩形底色（应用图标用）
    mono: 单色模板图模式（macOS 托盘）
    """
    scale = 4
    S = size * scale
    img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    pad = int(S * padding_ratio)
    if bg is not None:
        d.rounded_rectangle(
            [pad, pad, S - 1 - pad, S - 1 - pad],
            radius=int(S * 0.225), fill=bg
        )

    cx = cy = S // 2
    avail = (S - 2 * pad) / 2.0

    ring_r = avail * 0.60
    ring_w = max(2, int(avail * 0.135))
    dot_r = avail * 0.185

    # 1) 扫描环：整圈去掉一个扇形缺口
    gap_l = BEAM_ANGLE - BEAM_HALF_GAP
    gap_r = BEAM_ANGLE + BEAM_HALF_GAP
    box = [cx - ring_r, cy - ring_r, cx + ring_r, cy + ring_r]
    d.arc(box, start=gap_r, end=gap_l + 360, fill=color, width=ring_w)

    # 2) 波束射线：中心指向缺口
    ang = math.radians(BEAM_ANGLE)
    r0 = dot_r * 1.45
    r1 = ring_r - ring_w * 0.35
    d.line(
        [cx + math.cos(ang) * r0, cy + math.sin(ang) * r0,
         cx + math.cos(ang) * r1, cy + math.sin(ang) * r1],
        fill=color,
        width=max(2, int(avail * 0.085)),
    )

    # 3) 中心实心圆
    d.ellipse([cx - dot_r, cy - dot_r, cx + dot_r, cy + dot_r], fill=color)

    # 4) 外部扩散弧：两道，与缺口同向
    if with_waves:
        for rr_ratio, alpha in ((0.80, 0.6), (0.95, 0.32)):
            rr = avail * rr_ratio
            w = max(1, int(avail * 0.058))
            c = color
            if not mono and alpha < 1.0:
                c = (color[0], color[1], color[2], int(255 * alpha))
            arc_half = 22
            for sign in (1, -1):
                base = BEAM_ANGLE + (0 if sign > 0 else 180)
                d.arc(
                    [cx - rr, cy - rr, cx + rr, cy + rr],
                    start=base - arc_half, end=base + arc_half,
                    fill=c, width=w,
                )

    return img.resize((size, size), Image.LANCZOS)


def to_b64(img):
    buf = io.BytesIO()
    img.save(buf, format='PNG')
    return base64.b64encode(buf.getvalue()).decode('ascii')


def make_app_icon():
    """应用图标：浅冷灰圆角底 + 蓝色雷达标记"""
    S = 1024
    base = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(base)
    for i in range(S):
        t = i / S
        v = int(252 - 12 * t)
        d.line([(0, i), (S, i)], fill=(v, v, min(255, v + 3), 255))

    pad = int(S * 0.098)
    mask = Image.new('L', (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [pad, pad, S - 1 - pad, S - 1 - pad],
        radius=int(S * 0.225), fill=255
    )
    base.putalpha(mask)

    mark = draw_mark(S, BLUE, with_waves=True, bg=None, padding_ratio=0.205)
    out = Image.alpha_composite(base, mark)
    out.save(os.path.join(BUILD, 'icon.png'))
    out.save(
        os.path.join(BUILD, 'icon.ico'),
        format='ICO',
        sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )

    # macOS iconset 规范：5 个基准尺寸 × (@1x, @2x) = 10 个文件
    icns_dir = os.path.join(BUILD, 'icns.iconset')
    os.makedirs(icns_dir, exist_ok=True)
    # 清掉旧文件，避免上一版残留的多余尺寸混进 icns
    for old in os.listdir(icns_dir):
        try:
            os.remove(os.path.join(icns_dir, old))
        except OSError:
            pass
    for base in (16, 32, 128, 256, 512):
        out.resize((base, base), Image.LANCZOS).save(
            os.path.join(icns_dir, f'icon_{base}x{base}.png')
        )
        out.resize((base * 2, base * 2), Image.LANCZOS).save(
            os.path.join(icns_dir, f'icon_{base}x{base}@2x.png')
        )

    def icns_type(base_size, scale):
        # 严格对应 macOS 图标规范的类型标识
        table = {
            (16, 1): b'icp4',   # 16x16
            (16, 2): b'ic11',   # 32x32 (16@2x)
            (32, 1): b'icp5',   # 32x32
            (32, 2): b'ic12',   # 64x64 (32@2x)
            (128, 1): b'ic07',  # 128x128
            (128, 2): b'ic13',  # 256x256 (128@2x)
            (256, 1): b'ic08',  # 256x256
            (256, 2): b'ic14',  # 512x512 (256@2x)
            (512, 1): b'ic09',  # 512x512
            (512, 2): b'ic10',  # 1024x1024 (512@2x)
        }
        return table.get((base_size, scale))

    items = []
    for f in sorted(os.listdir(icns_dir)):
        if not f.endswith('.png'):
            continue
        name = f.replace('.png', '')
        scale = 2 if '@2x' in name else 1
        bs = int(name.split('icon_')[1].split('x')[0])
        t = icns_type(bs, scale)
        if not t:
            continue
        with open(os.path.join(icns_dir, f), 'rb') as fp:
            items.append((t, fp.read()))

    body = b''
    for t, data in items:
        body += t + struct.pack('>I', len(data) + 8) + data
    with open(os.path.join(BUILD, 'icon.icns'), 'wb') as fp:
        fp.write(b'icns' + struct.pack('>I', len(body) + 8) + body)

    return out


def make_tray_icons():
    """托盘图标：Windows 彩色多尺寸，macOS 纯黑模板图"""
    result = {'win': {}, 'mac': {}}

    for name, color in STATES.items():
        entries = []
        for px in (16, 24, 32, 48):
            # 16px 下关掉扩散弧，否则细节粘连成糊
            waves = px >= 24
            img = draw_mark(px, color, with_waves=waves, bg=None, padding_ratio=0.06)
            entries.append({'size': px, 'data': to_b64(img)})
        result['win'][name] = entries

    mac_entries = []
    for px in (16, 32):
        img = draw_mark(px, (0, 0, 0, 255), with_waves=False, bg=None,
                        padding_ratio=0.12, mono=True)
        mac_entries.append({'size': px, 'data': to_b64(img)})
    result['mac'] = mac_entries

    return result


def main():
    make_app_icon()
    trays = make_tray_icons()

    js = '''\
'use strict';
/**
 * 托盘图标数据（构建期生成，勿手改）
 *
 * 背景：Electron 的 nativeImage.createFromDataURL 仅支持 PNG/JPEG，
 * 传 SVG data URL 会得到空图像，表现为「托盘图标不显示」。
 * 因此这里内嵌各 DPI 的 PNG，由 main.js 按尺寸取用，
 * 保证 100 / 125 / 150 / 200 缩放比下都不模糊。
 *
 * 生成脚本：build-icons.py
 */

const TRAY_ICONS = __DATA__;

module.exports = { TRAY_ICONS };
'''
    js = js.replace('__DATA__', json.dumps(trays, indent=2))

    with open(os.path.join(ROOT, 'tray-icons.js'), 'w', encoding='utf-8') as f:
        f.write(js)

    print('app icon :', os.path.join(BUILD, 'icon.png'))
    print('ico/icns : generated')
    print('tray states:', list(trays['win'].keys()))
    print('tray sizes : win', [e['size'] for e in trays['win']['ok']],
          '| mac', [e['size'] for e in trays['mac']])
    print('tray-icons.js bytes:', os.path.getsize(os.path.join(ROOT, 'tray-icons.js')))


if __name__ == '__main__':
    main()
