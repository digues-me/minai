#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pillow>=10.0.0", "numpy>=1.26.0"]
# ///
"""
Self-contained minimalist flat-geometric bot-avatar generator for Minai (webxdc-native bot-avatar v1).

Generates validated, lossless animated WebP .avatar.xdc packs (144x144, 32 frames/state,
15.19 MiB decoded RGBA RAM, ~320-450 KB total) plus static PNG previews with zero external
dependencies beyond Pillow and NumPy (no ffmpeg required).

Usage:
  uv run skills/bot-avatar/generate.py --shape wolf --out /tmp/bot.avatar.xdc --preview /tmp/preview.png
  uv run skills/bot-avatar/generate.py --shape fox --color "#E85D35" --rev 2 --out /tmp/fox.avatar.xdc
  uv run skills/bot-avatar/generate.py --shape orb --color "#1D6BFF" --out /tmp/orb.avatar.xdc
"""

from __future__ import annotations

import argparse
import io
import json
import math
from math import cos, pi, radians, sin
from pathlib import Path
import zipfile

import numpy as np
from PIL import Image, ImageDraw

STATES = ["idle", "thinking", "working", "waiting_for_user", "done", "error"]
SHAPES = ("wolf", "fox", "orb", "squircle", "pill", "hex")

DEFAULT_COLORS = {
    "wolf": "#7C8492",
    "fox": "#E85D35",
    "orb": "#1D6BFF",
    "squircle": "#10B981",
    "pill": "#7C3AED",
    "hex": "#F59E0B",
}

FALLBACK_INDEX_HTML = """<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Bot Avatar</title><style>
:root{color-scheme:light dark}body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;margin:0;padding:20px;display:flex;align-items:center;justify-content:center;min-height:100vh;box-sizing:border-box}
.card{max-width:420px;width:100%;padding:20px;border-radius:16px;border:1px solid rgba(128,128,128,.25);text-align:center}
.stage{width:128px;height:128px;margin:0 auto 14px;display:flex;align-items:center;justify-content:center}
.stage img{width:100%;height:100%;object-fit:contain}
.states{display:flex;flex-wrap:wrap;gap:6px;justify-content:center}
.states button{font:inherit;font-size:12px;padding:5px 10px;border-radius:999px;border:1px solid rgba(128,128,128,.35);background:transparent;color:inherit;cursor:pointer}
.states button.active{background:rgba(128,128,128,.2)}
</style></head><body><main class="card"><div class="stage"><img id="poster" alt="Bot avatar" /></div>
<h1>Bot Avatar Pack</h1><div id="states" class="states"></div></main><script>
const poster=document.getElementById("poster"),statesEl=document.getElementById("states");
fetch("./avatar.json").then(r=>r.ok?r.json():null).then(m=>{if(!m)return;poster.src="./"+m.poster;
const pick=n=>{const s=m.states&&m.states[n];if(!s)return;poster.src="./"+s.file;
statesEl.querySelectorAll("button").forEach(b=>b.classList.toggle("active",b.dataset.state===n));};
for(const n of Object.keys(m.states||{})){const b=document.createElement("button");b.textContent=n;b.dataset.state=n;b.onclick=()=>pick(n);statesEl.appendChild(b);}
if(m.states&&m.states.idle)pick("idle");}).catch(()=>{});
</script></body></html>
"""


def pose(s: str, f: float) -> tuple[float, ...]:
    """Keyframed smoothstep choreography over frames 0..31; frame 0 and 31 are exact neutral."""
    def k(*pairs: tuple[float, float]) -> float:
        for (a, x), (b, y) in zip([(0.0, 0.0), *pairs], [*pairs, (31.0, 0.0)]):
            if a <= f <= b:
                t = (f - a) / (b - a) if b > a else 0.0
                return x + (y - x) * t * t * (3.0 - 2.0 * t)
        return 0.0

    def blink(t: float) -> float:
        return k((t - 2, 0), (t, 1), (t + 2, 0))

    x = y = r = q = u = v = l = h = b = w = joy = sad = 0.0
    e = g = 1.0
    if s == "idle":
        y = k((10, -2), (24, 1))
        r = k((10, 2), (24, -1))
        h = k((5, 0), (8, -15), (11, 6), (15, 0))
        b = blink(18)
        u = k((6, 0), (10, 4), (16, 4), (20, 0))
    elif s == "thinking":
        u = k((4, -6), (12, -6), (16, 5), (23, 5))
        v = k((5, -6), (22, -6))
        r = k((3, 3), (10, -16), (14, -12), (22, -12), (28, 2))
        l = k((6, -14), (22, -10))
        h = k((4, 0), (12, 34), (17, 24), (24, 28), (29, -4))
        b = blink(14)
        e += k((6, -0.55), (23, -0.55))
        g += k((6, 0.13), (24, 0.13))
    elif s == "working":
        u = k((4, -6), (11, 6), (15, -6), (22, 6), (26, -4))
        v = k((4, 5), (26, 5))
        x = u * 0.65
        r = u * 0.67
        y = k((4, 4), (8, -2), (12, 4), (16, -2), (20, 4), (24, -2), (27, 3))
        q = y * 0.014
        l = h = k((5, -14), (12, -6), (17, -15), (24, -6))
        e = g = 1.0 - k((4, 0.35), (26, 0.35))
        b = blink(13)
    elif s == "waiting_for_user":
        r = k((4, -4), (11, 16), (15, 12), (23, 12), (29, -1))
        y = k((4, 3), (10, -4), (14, 1), (18, -3), (22, 1))
        l = k((6, 10), (10, -19), (15, -7), (19, -18), (25, -7))
        h = k((10, -12), (21, -12))
        e = g = 1.0 + k((4, -0.3), (9, 0.32), (23, 0.32))
        w = k((10, 1.3), (24, 1.3))
        v = y * 0.65
    elif s == "done":
        y = k((5, 10), (12, -7), (14, -7), (19, 7), (23, -4), (27, 2))
        q = k((5, 0.18), (9, -0.08), (13, 0), (19, 0.12), (23, -0.04), (27, 0.025))
        r = k((5, -4), (13, 3), (19, -3), (24, 2))
        l = h = k((5, 22), (11, -4), (16, -3), (20, 17), (25, -5))
        joy = k((4, 0), (8, 1), (23, 1), (28, 0))
        b = blink(5)
    else:
        y = k((4, -3), (10, 6), (24, 6))
        q = k((4, -0.05), (10, 0.09), (24, 0.08))
        x = k((5, 0), (9, -8), (14, 7), (19, -5), (23, 2), (26, 0))
        r = -x * 1.25
        l = h = k((4, -7), (10, 40), (23, 36), (28, -5))
        sad = k((5, 0), (9, 1), (23, 1))
        e = g = 1.0 + k((4, 0.35), (10, -0.58), (23, -0.58))
        w = k((4, 2), (10, 0))
        v = y * 0.6
        u = x * 0.56
    return x, y, r, q, u, v, l, h, b, w, joy, sad, e, g


def _rounded_poly(points: list[tuple[float, float]], radius: float, steps: int = 8) -> list[tuple[float, float]]:
    n = len(points)
    out: list[tuple[float, float]] = []
    for i in range(n):
        p0, p1, p2 = points[(i - 1) % n], points[i], points[(i + 1) % n]
        v1 = (p0[0] - p1[0], p0[1] - p1[1])
        v2 = (p2[0] - p1[0], p2[1] - p1[1])
        l1, l2 = math.hypot(*v1), math.hypot(*v2)
        if l1 < 1e-6 or l2 < 1e-6:
            out.append(p1)
            continue
        u1, u2 = (v1[0] / l1, v1[1] / l1), (v2[0] / l2, v2[1] / l2)
        dot = max(-0.999, min(0.999, u1[0] * u2[0] + u1[1] * u2[1]))
        half_ang = math.acos(dot) / 2.0
        tan_half = math.tan(half_ang)
        if tan_half < 1e-4:
            out.append(p1)
            continue
        dist = min(radius / tan_half, l1 * 0.45, l2 * 0.45)
        eff_r = dist * tan_half
        a = (p1[0] + u1[0] * dist, p1[1] + u1[1] * dist)
        b = (p1[0] + u2[0] * dist, p1[1] + u2[1] * dist)
        bx, by = u1[0] + u2[0], u1[1] + u2[1]
        bl = math.hypot(bx, by)
        if bl < 1e-6:
            out.append(p1)
            continue
        c_dist = eff_r / math.sin(half_ang)
        cx, cy = p1[0] + (bx / bl) * c_dist, p1[1] + (by / bl) * c_dist
        ang_a = math.atan2(a[1] - cy, a[0] - cx)
        ang_b = math.atan2(b[1] - cy, b[0] - cx)
        diff = ang_b - ang_a
        while diff > math.pi:
            diff -= 2.0 * math.pi
        while diff < -math.pi:
            diff += 2.0 * math.pi
        for s in range(steps + 1):
            ang = ang_a + diff * (s / steps)
            out.append((cx + eff_r * math.cos(ang), cy + eff_r * math.sin(ang)))
    return out


_WOLF_EARS = [
    (
        sign,
        _rounded_poly([(sign * 0.20, -0.34), (sign * 0.56, -0.78), (sign * 0.66, -0.10)], 0.06),
        _rounded_poly([(sign * 0.30, -0.32), (sign * 0.50, -0.60), (sign * 0.54, -0.22)], 0.035),
        (sign * 0.42, -0.28),
    )
    for sign in (-1, 1)
]
_WOLF_HEAD = _rounded_poly(
    [
        (-0.26, -0.44), (0.26, -0.44), (0.64, -0.12), (0.78, 0.14),
        (0.64, 0.22), (0.72, 0.30), (0.34, 0.46), (0.16, 0.60),
        (-0.16, 0.60), (-0.34, 0.46), (-0.72, 0.30), (-0.64, 0.22),
        (-0.78, 0.14), (-0.64, -0.12),
    ],
    0.04,
)
_WOLF_NOSE = _rounded_poly([(-0.15, 0.28), (0.15, 0.28), (0.0, 0.46)], 0.05)

_FOX_EARS = [
    (
        sign,
        _rounded_poly([(sign * 0.16, -0.32), (sign * 0.64, -0.78), (sign * 0.72, -0.04)], 0.065),
        _rounded_poly([(sign * 0.40, -0.54), (sign * 0.64, -0.78), (sign * 0.68, -0.44)], 0.045),
        _rounded_poly([(sign * 0.28, -0.30), (sign * 0.56, -0.58), (sign * 0.58, -0.18)], 0.04),
        (sign * 0.44, -0.26),
    )
    for sign in (-1, 1)
]
_FOX_HEAD = _rounded_poly(
    [
        (-0.28, -0.40), (0.28, -0.40), (0.64, -0.10), (0.82, 0.18),
        (0.42, 0.48), (0.14, 0.62), (-0.14, 0.62), (-0.42, 0.48),
        (-0.82, 0.18), (-0.64, -0.10),
    ],
    0.055,
)
_FOX_CHEEK_L = _rounded_poly([(-0.73, 0.18), (-0.28, 0.26), (-0.06, 0.52), (-0.38, 0.42)], 0.04)
_FOX_CHEEK_R = _rounded_poly([(0.73, 0.18), (0.28, 0.26), (0.06, 0.52), (0.38, 0.42)], 0.04)
_FOX_CHIN = _rounded_poly([(-0.34, 0.36), (0.34, 0.36), (0.12, 0.54), (-0.12, 0.54)], 0.05)
_FOX_NOSE = _rounded_poly([(-0.15, 0.31), (0.15, 0.31), (0.0, 0.49)], 0.05)


def _geo_body(shape: str) -> list[tuple[float, float]]:
    if shape == "orb":
        return [(0.74 * cos(a), 0.74 * sin(a)) for a in np.linspace(0, 2 * pi, 96, endpoint=False)]
    if shape == "squircle":
        pts = []
        for a in np.linspace(0, 2 * pi, 96, endpoint=False):
            ca, sa = cos(a), sin(a)
            r = 0.73 / ((abs(ca) ** 4.0 + abs(sa) ** 4.0) ** 0.25)
            pts.append((r * ca, r * sa))
        return pts
    if shape == "pill":
        pts = []
        for a in np.linspace(0, 2 * pi, 96, endpoint=False):
            ca, sa = cos(a), sin(a)
            r = 1.0 / (((abs(ca) / 0.78) ** 3.4 + (abs(sa) / 0.65) ** 3.4) ** (1.0 / 3.4))
            pts.append((r * ca, r * sa))
        return pts
    # hex
    verts = [(0.74 * cos(radians(-90 + i * 60)), 0.74 * sin(radians(-90 + i * 60))) for i in range(6)]
    return _rounded_poly(verts, 0.14, steps=10)


_GEO_CACHE = {sh: _geo_body(sh) for sh in ("orb", "squircle", "pill", "hex")}


def render_avatar(shape: str, color: str, s: str, f: float, size: int) -> Image.Image:
    x, y, r, q, u, v, l, h, b, w, joy, sad, e, g = pose(s, f)
    N = max(576, size * 3)
    im = Image.new("RGBA", (N, N))
    d = ImageDraw.Draw(im)
    black = "#161920"
    white = "#FFFFFF"

    def rotate(p: np.ndarray, a: float) -> np.ndarray:
        c, t = cos(radians(a)), sin(radians(a))
        return p @ np.array([[c, t], [-t, c]])

    def poly(pts, fill: str) -> None:
        p = np.array(pts, float)
        p = (rotate(p * [1 + q * 0.72, 1 - q], r) + [72 + x, 72 + y]) * N / 144
        d.polygon(list(map(tuple, p)), fill=fill)

    eye_x = 16.0
    eye_y = 1.3
    if shape == "wolf":
        scale = 64.8
        for sign, outer, inner, pivot in _WOLF_EARS:
            angle = sign * (l if sign < 0 else h)
            for pts, col in ((outer, color), (inner, black)):
                poly((rotate(np.array(pts) - pivot, angle) + pivot) * scale, col)
        poly(np.array(_WOLF_HEAD) * scale, color)
        poly(np.array(_WOLF_NOSE) * scale + [u * 0.55, v * 0.48], black)
    elif shape == "fox":
        scale = 63.0
        eye_x, eye_y = 16.5, 0.5
        for sign, outer, tip, inner, pivot in _FOX_EARS:
            angle = sign * (l if sign < 0 else h)
            for pts, col in ((outer, color), (tip, black), (inner, white)):
                poly((rotate(np.array(pts) - pivot, angle) + pivot) * scale, col)
        poly(np.array(_FOX_HEAD) * scale, color)
        cheek_shift = np.array([u * 0.32, v * 0.28])
        poly(np.array(_FOX_CHEEK_L) * scale + cheek_shift, white)
        poly(np.array(_FOX_CHEEK_R) * scale + cheek_shift, white)
        poly(np.array(_FOX_CHIN) * scale + cheek_shift, white)
        poly(np.array(_FOX_NOSE) * scale + [u * 0.58, v * 0.50], black)
    else:
        scale = 66.0
        eye_x, eye_y = 15.5, 0.0
        poly(np.array(_GEO_CACHE[shape]) * scale, color)

    for sign, op in ((-1, e), (1, g)):
        R = 6 + w - 2.7 * joy - 3 * b - 2 * sad
        height = (1 - b) * (1 - joy) * max(0.0, 11 * op - R)
        width = 9 * joy + 6 * b * (1 - joy) + 4 * sad
        pts = []
        for t in np.linspace(-1, 1, 35):
            cx = width * t
            cy = height * t + joy * (6 * t * t - 2)
            pts.extend([(cx + R * cos(i), cy + R * sin(i)) for i in np.linspace(0, 2 * pi, 22)])
        offset = np.array([sign * eye_x + u * 0.82, eye_y + v * 0.78])
        for i in range(0, len(pts), 22):
            poly(rotate(np.array(pts[i : i + 22]), -sign * 24 * sad) * [0.8, 0.78] + offset, white)

    return im.resize((size, size), Image.Resampling.BOX if size == 144 else Image.Resampling.LANCZOS)


def put(bg: Image.Image, fg: Image.Image, x: int, y: int) -> None:
    bg.paste(fg, (x - fg.width // 2, y - fg.height // 2), fg)


def read_existing_rev(pack_path: Path | None) -> int:
    if not pack_path or not pack_path.exists():
        return 0
    try:
        with zipfile.ZipFile(pack_path, "r") as zf:
            data = json.loads(zf.read("avatar.json"))
            rev = int(data.get("rev", 0))
            return max(0, rev)
    except Exception:
        return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Generate a validated flat-geometric bot-avatar v1 pack")
    parser.add_argument("--shape", choices=SHAPES, default="wolf")
    parser.add_argument("--color", help="Base hex color (e.g. '#7C8492', '#E85D35', '#1D6BFF')")
    parser.add_argument("--flat-bg", default="#14171C", help="Backdrop hex for flat.png selfavatar")
    parser.add_argument("--rev", type=int, help="Revision integer >= 1 (default: auto-increment or 1)")
    parser.add_argument("--auto-rev-from", type=Path, help="Optional existing .avatar.xdc to increment rev from")
    parser.add_argument("--name", default="Bot Avatar", help="manifest.toml name (keep 'Bot Avatar' for silent push)")
    parser.add_argument("--out", type=Path, required=True, help="Output .avatar.xdc path")
    parser.add_argument("--preview", type=Path, help="Optional PNG preview sheet (Light/Dark/OLED + 6 states)")
    args = parser.parse_args()

    color = args.color or DEFAULT_COLORS[args.shape]
    rev = args.rev if args.rev is not None else (read_existing_rev(args.auto_rev_from) + 1)
    if rev < 1:
        parser.error("--rev must be >= 1")

    args.out.parent.mkdir(parents=True, exist_ok=True)
    poster = render_avatar(args.shape, color, "idle", 0, 512)
    flat = Image.new("RGB", poster.size, args.flat_bg)
    put(flat, poster, 256, 256)

    manifest: dict[str, object] = {
        "v": 1,
        "rev": rev,
        "poster": "poster.png",
        "flat": "flat.png",
        "presentation": "floating",
        "states": {},
    }
    neutral_144 = render_avatar(args.shape, color, "idle", 0, 144).tobytes()

    with zipfile.ZipFile(args.out, "w") as z:
        z.writestr("manifest.toml", f"name = {json.dumps(args.name)}\n")
        z.writestr("native.json", '{"schema":1,"type":"bot-avatar","version":1}\n')
        z.writestr("index.html", FALLBACK_INDEX_HTML)
        for fname, img in (("poster.png", poster), ("flat.png", flat)):
            buf = io.BytesIO()
            img.save(buf, "PNG", optimize=True)
            z.writestr(fname, buf.getvalue())

        for idx, st in enumerate(STATES):
            frames = [render_avatar(args.shape, color, st, j, 144) for j in range(32)]
            assert frames[0].tobytes() == frames[-1].tobytes() == neutral_144, f"non-neutral seam in {st}"
            buf = io.BytesIO()
            frames[0].save(
                buf,
                "WEBP",
                save_all=True,
                append_images=frames[1:],
                lossless=True,
                duration=[67, 66, 67] * 10 + [67, 66],
                loop=0 if idx < 4 else 1,
            )
            manifest["states"][st] = {"file": f"{st}.webp", "loop": idx < 4}
            z.writestr(f"{st}.webp", buf.getvalue())
        z.writestr("avatar.json", json.dumps(manifest, indent=2) + "\n")

    size_bytes = args.out.stat().st_size
    if size_bytes >= 1_000_000:
        raise ValueError(f"Archive exceeds 1 MB ({size_bytes} bytes)")

    if args.preview:
        args.preview.parent.mkdir(parents=True, exist_ok=True)
        # Top row: Light / Dark / OLED at 180px + 44px; bottom row: 6 peak state poses on Dark
        sheet = Image.new("RGB", (780, 420), "#14171C")
        for i, bg in enumerate(("#FFFFFF", "#14171C", "#000000")):
            panel = Image.new("RGB", (260, 260), bg)
            put(panel, render_avatar(args.shape, color, "idle", 0, 176), 130, 108)
            put(panel, render_avatar(args.shape, color, "idle", 0, 144).resize((44, 44), Image.Resampling.LANCZOS), 130, 224)
            sheet.paste(panel, (260 * i, 0))
        peaks = [("idle", 8), ("thinking", 14), ("working", 11), ("waiting_for_user", 15), ("done", 13), ("error", 12)]
        draw = ImageDraw.Draw(sheet)
        for i, (st, fr) in enumerate(peaks):
            cx = 65 + i * 130
            put(sheet, render_avatar(args.shape, color, st, fr, 112), cx, 336)
            draw.text((cx - 32, 398), st[:12], fill="#A0AAB8")
        sheet.save(args.preview, "PNG", optimize=True)

    print(f"Packed {args.out} (rev={rev}, {size_bytes / 1024:.1f} KB, 6 states x 32f @ 144px)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
