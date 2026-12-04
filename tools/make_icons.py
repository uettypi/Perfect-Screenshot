"""生成插件图标（16/32/48/128）。用法: python tools/make_icons.py"""
from __future__ import annotations

import os
from PIL import Image, ImageDraw

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "assets", "icons")
S = 512


def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def gradient(size: int, c1, c2) -> Image.Image:
    img = Image.new("RGB", (size, size))
    px = img.load()
    for y in range(size):
        for x in range(size):
            t = (x / (size - 1) * 0.45 + y / (size - 1) * 0.55)
            px[x, y] = lerp(c1, c2, t)
    return img


def build(bg1=(76, 141, 255), bg2=(34, 193, 164)) -> Image.Image:
    # 直角正方形，不做圆角：整张画布铺满渐变
    base = gradient(S, bg1, bg2).convert("RGBA")

    d = ImageDraw.Draw(base)

    # 长页面轮廓
    pg = [int(S * 0.27), int(S * 0.13), int(S * 0.73), int(S * 0.63)]
    d.rounded_rectangle(pg, radius=int(S * 0.06), fill=(255, 255, 255, 255))

    # 页面内的内容条
    accent = (47, 111, 224)
    lines = [(0.34, 0.66, 0.23), (0.34, 0.66, 0.32), (0.34, 0.58, 0.41)]
    lw = int(S * 0.045)
    for x1, x2, y in lines:
        d.rounded_rectangle(
            [int(S * x1), int(S * y - lw / 2), int(S * x2), int(S * y + lw / 2)],
            radius=lw // 2,
            fill=accent + (255,),
        )

    # 向下箭头（表示"一直往下抓"）
    cx = S // 2
    stem_w = int(S * 0.075)
    stem_top = int(S * 0.66)
    stem_bot = int(S * 0.80)
    d.rounded_rectangle(
        [cx - stem_w // 2, stem_top, cx + stem_w // 2, stem_bot],
        radius=stem_w // 2,
        fill=(255, 255, 255, 255),
    )
    head = [(cx - int(S * 0.115), stem_bot - int(S * 0.01)),
            (cx + int(S * 0.115), stem_bot - int(S * 0.01)),
            (cx, int(S * 0.93))]
    d.polygon(head, fill=(255, 255, 255, 255))
    return base


def main() -> None:
    os.makedirs(OUT, exist_ok=True)
    big = build()
    for size in (16, 32, 48, 128):
        img = big.resize((size, size), Image.LANCZOS)
        path = os.path.join(OUT, f"icon{size}.png")
        img.save(path, "PNG", optimize=True)
        print("wrote", path, img.size)
    # 顺便存一张 512 的，方便商店素材
    big.save(os.path.join(OUT, "icon512.png"), "PNG", optimize=True)
    print("wrote icon512.png")


if __name__ == "__main__":
    main()