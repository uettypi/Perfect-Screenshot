"""Pixel-level verification that a full-page shot really contains everything.

Usage: python tools/verify-image.py tools/e2e-out/expand.png

Uses distinctive fills from the fixture page:
  header band  #11203a  -> must appear exactly once, at the very top
  clip box     orange gradient -> the overflow:hidden box must be fully expanded (~620px tall)
  cv section   #e8ffe9  -> content-visibility block must be really rendered (~800px)
  inner block  #b3d7ff  -> a block that sits outside the inner scroll viewport must be visible
  bottom mark  #d93025  -> must sit at the very bottom of the image
"""

from __future__ import annotations

import sys

from PIL import Image


def is_navy(p):
    r, g, b = p
    return abs(r - 17) <= 3 and abs(g - 32) <= 3 and abs(b - 58) <= 3


def is_orange(p):
    r, g, b = p
    return r >= 235 and 140 <= g <= 235 and b <= 205


def is_mint(p):
    r, g, b = p
    return g >= 246 and r <= 246 and b <= 246 and g > r + 4


def is_iceblue(p):
    r, g, b = p
    return 165 <= r <= 195 and 205 <= g <= 226 and b >= 248


def is_iframerow(p):
    r, g, b = p
    return r <= 110 and 190 <= g <= 230 and b >= 240


def is_red(p):
    r, g, b = p
    return r >= 180 and g <= 90 and b <= 80


CHECKS = {
    "header_navy": (is_navy, 0.25),
    "clip_orange": (is_orange, 0.15),
    "cv_mint": (is_mint, 0.15),
    "inner_iceblue": (is_iceblue, 0.10),
    "iframe_row3": (is_iframerow, 0.08),
    "bottom_red": (is_red, 0.10),
}


def row_profile(px, width, height, pred, ratio):
    """Return list of row indices whose sampled pixels match `pred` in >= ratio."""
    step = max(2, width // 220)
    need = max(3, int((width / step) * ratio))
    rows = []
    for y in range(height):
        hit = 0
        for x in range(0, width, step):
            if pred(px[x, y]):
                hit += 1
                if hit >= need:
                    rows.append(y)
                    break
    return rows


def spans(rows, gap=6, min_len=8):
    out = []
    start = prev = None
    for y in rows:
        if start is None:
            start = prev = y
            continue
        if y - prev <= gap:
            prev = y
        else:
            if prev - start + 1 >= min_len:
                out.append((start, prev))
            start = prev = y
    if start is not None and prev - start + 1 >= min_len:
        out.append((start, prev))
    return out


def main() -> int:
    path = sys.argv[1] if len(sys.argv) > 1 else "tools/e2e-out/expand.png"
    im = Image.open(path).convert("RGB")
    W, H = im.size
    px = im.load()
    print(f"image: {path}  {W}x{H}")

    bands = {}
    for name, (pred, ratio) in CHECKS.items():
        rows = row_profile(px, W, H, pred, ratio)
        sp = spans(rows)
        bands[name] = (rows, sp)
        biggest = max((b - a + 1 for a, b in sp), default=0)
        fmt = ", ".join(f"{a}-{b}" for a, b in sp[:3])
        print(f"  {name:14s} rows={len(rows):5d} bands={len(sp):3d} biggest={biggest:4d}  {fmt}")

    fails = []

    def expect(cond, msg):
        if cond:
            print("  OK   " + msg)
        else:
            print("  FAIL " + msg)
            fails.append(msg)

    navy_rows, navy_bands = bands["header_navy"]
    expect(len(navy_bands) == 1, f"fixed header appears exactly once (bands={len(navy_bands)})")
    if navy_bands:
        expect(navy_bands[0][0] < 100, f"fixed header sits at the top (start y={navy_bands[0][0]})")
        expect(navy_bands[0][1] - navy_bands[0][0] + 1 >= 40, f"fixed header band height ok ({navy_bands[0][1]-navy_bands[0][0]+1}px)")

    orange_rows, orange_bands = bands["clip_orange"]
    big_orange = max((b - a + 1 for a, b in orange_bands), default=0)
    expect(big_orange >= 480, f"overflow:hidden clip box fully expanded (orange band={big_orange}px, want >=480)")

    mint_rows, mint_bands = bands["cv_mint"]
    big_mint = max((b - a + 1 for a, b in mint_bands), default=0)
    expect(big_mint >= 790, f"content-visibility section continuous across tile boundary (mint band={big_mint}px, want >=790)")

    ice_rows, ice_bands = bands["inner_iceblue"]
    big_ice = max((b - a + 1 for a, b in ice_bands), default=0)
    expect(big_ice >= 150, f"block outside the inner scroll viewport visible (band={big_ice}px, want >=150)")

    ifr_rows, ifr_bands = bands["iframe_row3"]
    big_ifr = max((b - a + 1 for a, b in ifr_bands), default=0)
    expect(big_ifr >= 150, f"cross-origin iframe scrolled content visible (band={big_ifr}px, want >=150)")

    red_rows, red_bands = bands["bottom_red"]
    expect(len(red_bands) >= 1, "bottom marker present")
    if red_bands:
        # The fixture's 2600px tail contains alternating white and grey. Body-coloured
        # stripes here expose a viewport clipping error even when the bottom marker survives.
        start = max(0, red_bands[-1][0] - 2500)
        end = red_bands[-1][0] - 4
        missing = sum(px[W // 2, y] == (244, 246, 250) for y in range(start, end))
        expect(missing == 0, f"tail contains no missing rows between tiles (missing={missing})")
        last = red_bands[-1][1]
        expect(last > H - 240, f"bottom marker at the very bottom (last y={last}, H={H})")

    top_blank = 0
    for y in range(0, min(120, H)):
        if all(abs(c - 255) <= 2 for c in px[W // 2, y]):
            top_blank += 1
    expect(top_blank < 60, f"top is not blank (blank rows={top_blank})")

    print("-" * 46)
    if fails:
        print(f"FAILED: {len(fails)} check(s)")
        return 1
    print("ALL PIXEL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
