#!/usr/bin/env python3
"""Put a watch simulator screenshot in a drawn Apple Watch frame (case, crown, side button, band).

    design/frame-screenshot.py docs/images/raw/home.png docs/images/home.png

Takes the 416×496 screenshots the watchOS simulator makes (46 mm), and writes a PNG with a
transparent background. Needs rsvg-convert (brew install librsvg).
"""
import base64
import subprocess
import sys
import tempfile

SCREEN_W, SCREEN_H = 416, 496


def frame_svg(png: bytes) -> str:
    image = base64.b64encode(png).decode()
    # Layout, in screenshot pixels: the screen sits in a black bezel inside a rounded case.
    pad, bezel = 26, 22  # case wall, then black glass border around the screen
    sx, sy = 60 + pad + bezel, 190 + pad + bezel  # screen origin
    cx, cy = sx - bezel - pad, sy - bezel - pad  # case origin
    cw, ch = SCREEN_W + 2 * (bezel + pad), SCREEN_H + 2 * (bezel + pad)
    width, height = cx * 2 + cw + 24, cy * 2 + ch
    band_w, band_x = cw - 150, cx + 75
    return f"""<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
     width="{width}" height="{height}" viewBox="0 0 {width} {height}">
  <defs>
    <linearGradient id="band" x1="0" x2="1">
      <stop offset="0" stop-color="#1c1f26"/><stop offset="0.5" stop-color="#2a2e37"/><stop offset="1" stop-color="#1c1f26"/>
    </linearGradient>
    <linearGradient id="case" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#5a5d63"/><stop offset="0.45" stop-color="#2b2d31"/><stop offset="1" stop-color="#17181a"/>
    </linearGradient>
    <linearGradient id="crown" x1="0" x2="1">
      <stop offset="0" stop-color="#3a3c40"/><stop offset="0.5" stop-color="#6b6e74"/><stop offset="1" stop-color="#2a2b2e"/>
    </linearGradient>
    <clipPath id="screen"><rect x="{sx}" y="{sy}" width="{SCREEN_W}" height="{SCREEN_H}" rx="78"/></clipPath>
  </defs>
  <!-- band -->
  <rect x="{band_x}" y="0" width="{band_w}" height="{cy + 60}" rx="26" fill="url(#band)"/>
  <rect x="{band_x}" y="{cy + ch - 60}" width="{band_w}" height="{height - (cy + ch - 60)}" rx="26" fill="url(#band)"/>
  <!-- crown and side button -->
  <rect x="{cx + cw - 8}" y="{cy + 150}" width="34" height="92" rx="10" fill="url(#crown)"/>
  {''.join(f'<rect x="{cx + cw + 6 + 0}" y="{cy + 160 + i * 12}" width="20" height="3" rx="1.5" fill="#1f2023" opacity="0.7"/>' for i in range(7))}
  <rect x="{cx + cw - 6}" y="{cy + 300}" width="16" height="120" rx="6" fill="url(#crown)"/>
  <!-- case, glass, screen -->
  <rect x="{cx}" y="{cy}" width="{cw}" height="{ch}" rx="128" fill="url(#case)"/>
  <rect x="{cx + pad}" y="{cy + pad}" width="{cw - 2 * pad}" height="{ch - 2 * pad}" rx="104" fill="#000"/>
  <image x="{sx}" y="{sy}" width="{SCREEN_W}" height="{SCREEN_H}" clip-path="url(#screen)"
         xlink:href="data:image/png;base64,{image}"/>
  <rect x="{cx + pad}" y="{cy + pad}" width="{cw - 2 * pad}" height="{ch - 2 * pad}" rx="104" fill="none"
        stroke="#ffffff" stroke-opacity="0.08" stroke-width="2"/>
</svg>"""


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    src, dst = sys.argv[1:]
    with open(src, "rb") as f:
        svg = frame_svg(f.read())
    with tempfile.NamedTemporaryFile("w", suffix=".svg") as tmp:
        tmp.write(svg)
        tmp.flush()
        subprocess.run(["rsvg-convert", "-o", dst, tmp.name], check=True)


if __name__ == "__main__":
    main()
