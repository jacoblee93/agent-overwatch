#!/usr/bin/env python3
"""Put a watch simulator screenshot in a drawn Apple Watch frame (case, crown, side button, band).

    design/frame-screenshot.py docs/images/raw/home.png docs/images/home.png
    design/frame-screenshot.py --frame-only frame.png [width]

Takes the 416×496 screenshots the watchOS simulator makes (46 mm), and writes a PNG with a
transparent background. --frame-only draws just the watch with a see-through screen, to lay over
a screen recording (the screen is at SCREEN_X, SCREEN_Y in the full-size frame). Needs
rsvg-convert (brew install librsvg).
"""
import base64
import subprocess
import sys
import tempfile

SCREEN_W, SCREEN_H = 416, 496
SCREEN_X, SCREEN_Y = 108, 238  # where the screen sits in the full-size frame (656×972)


def rrect(x: float, y: float, w: float, h: float, r: float) -> str:
    """A rounded rectangle as path data."""
    return (f"M{x + r},{y} H{x + w - r} A{r},{r} 0 0 1 {x + w},{y + r} V{y + h - r} A{r},{r} 0 0 1 {x + w - r},{y + h} "
            f"H{x + r} A{r},{r} 0 0 1 {x},{y + h - r} V{y + r} A{r},{r} 0 0 1 {x + r},{y} Z")


def frame_svg(png: bytes | None) -> str:
    # Layout, in screenshot pixels: the screen sits in a black bezel inside a rounded case.
    pad, bezel = 26, 22  # case wall, then black glass border around the screen
    sx, sy = 60 + pad + bezel, 190 + pad + bezel  # screen origin
    cx, cy = sx - bezel - pad, sy - bezel - pad  # case origin
    cw, ch = SCREEN_W + 2 * (bezel + pad), SCREEN_H + 2 * (bezel + pad)
    width, height = cx * 2 + cw + 24, cy * 2 + ch
    assert (sx, sy) == (SCREEN_X, SCREEN_Y)
    glass = rrect(cx + pad, cy + pad, cw - 2 * pad, ch - 2 * pad, 104)
    # See-through: the case and the glass both get a hole where the screen is.
    hole = f" {rrect(sx, sy, SCREEN_W, SCREEN_H, 78)}" if png is None else ""
    case = f'<path d="{rrect(cx, cy, cw, ch, 128)}{hole}" fill="url(#case)" fill-rule="evenodd"/>'
    if png is None:
        screen = f'<path d="{glass}{hole}" fill="#000" fill-rule="evenodd"/>'
    else:
        image = base64.b64encode(png).decode()
        screen = (f'<path d="{glass}" fill="#000"/><image x="{sx}" y="{sy}" width="{SCREEN_W}" height="{SCREEN_H}" '
                  f'clip-path="url(#screen)" xlink:href="data:image/png;base64,{image}"/>')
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
  {case}
  {screen}
  <rect x="{cx + pad}" y="{cy + pad}" width="{cw - 2 * pad}" height="{ch - 2 * pad}" rx="104" fill="none"
        stroke="#ffffff" stroke-opacity="0.08" stroke-width="2"/>
</svg>"""


def main() -> None:
    args = sys.argv[1:]
    if args[:1] == ["--frame-only"] and len(args) in (2, 3):
        svg, dst, width = frame_svg(None), args[1], args[2] if len(args) == 3 else None
    elif len(args) == 2:
        with open(args[0], "rb") as f:
            svg, dst, width = frame_svg(f.read()), args[1], None
    else:
        sys.exit(__doc__)
    with tempfile.NamedTemporaryFile("w", suffix=".svg") as tmp:
        tmp.write(svg)
        tmp.flush()
        subprocess.run(["rsvg-convert", *(["-w", width] if width else []), "-o", dst, tmp.name], check=True)


if __name__ == "__main__":
    main()
