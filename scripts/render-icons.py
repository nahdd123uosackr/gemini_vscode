#!/usr/bin/env python3
"""Render the four-point sparkle icon (blue -> purple -> pink gradient).

Used for the VS Code extension icon and the Chrome extension icons.
Generic sparkle shape; not Google's logo.
"""
import math
import os

from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

STOPS = [(0.0, (66, 133, 244)), (0.55, (155, 114, 203)), (1.0, (217, 101, 112))]


def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def gradient_at(t):
    for i in range(len(STOPS) - 1):
        lo, hi = STOPS[i], STOPS[i + 1]
        if lo[0] <= t <= hi[0]:
            local = (t - lo[0]) / (hi[0] - lo[0])
            return lerp(lo[1], hi[1], local)
    return STOPS[-1][1]


def sparkle_points(cx, cy, outer, inner_ratio=0.22, points=4, rotation=-math.pi / 2):
    pts = []
    for i in range(points * 2):
        r = outer if i % 2 == 0 else outer * inner_ratio
        angle = rotation + i * math.pi / points
        pts.append((cx + r * math.cos(angle), cy + r * math.sin(angle)))
    return pts


def render(size):
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    gradient = Image.linear_gradient("L").resize((size, size))
    grad_rgb = Image.new("RGB", (size, size))
    grad_rgb.putdata(
        [gradient_at(y / max(size - 1, 1)) for y in range(size) for _ in range(size)]
    )
    mask = Image.new("L", (size, size), 0)
    draw = ImageDraw.Draw(mask)
    cx = cy = size / 2
    draw.polygon(sparkle_points(cx, cy, size * 0.46), fill=255)
    img.paste(grad_rgb, (0, 0), mask)
    return img


def main():
    targets = [
        (os.path.join(ROOT, "vscode", "icon.png"), 128),
        (os.path.join(ROOT, "browser", "public", "icons", "icon-16.png"), 16),
        (os.path.join(ROOT, "browser", "public", "icons", "icon-32.png"), 32),
        (os.path.join(ROOT, "browser", "public", "icons", "icon-48.png"), 48),
        (os.path.join(ROOT, "browser", "public", "icons", "icon-128.png"), 128),
    ]
    for path, size in targets:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        render(size).save(path)
        print(f"wrote {path} ({size}x{size})")


if __name__ == "__main__":
    main()
