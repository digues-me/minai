#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pillow>=10.0.0", "numpy>=1.26.0"]
# ///
"""
Self-contained minimalist flat-geometric bot-avatar generator for Minai (webxdc-native bot-avatar v1).

Generates validated 60 fps vector Lottie (.tgs) .avatar.xdc packs by default (~40-70 KB total,
ThorVG-native, zero RAM bloat, crisp at any Retina scale), with animated WebP as an explicit
fallback (--mode webp) and static PNG output (--mode static). Zero external dependencies beyond
Pillow and NumPy (no ffmpeg required).

Usage:
  uv run skills/bot-avatar/generate.py --shape wolf --out /tmp/bot.avatar.xdc --preview /tmp/preview.png
  uv run skills/bot-avatar/generate.py --shape goat --color "#6B7B8C" --rev 2 --out /tmp/goat.avatar.xdc
  uv run skills/bot-avatar/generate.py --shape fox --color "#E85D35" --mode webp --out /tmp/fox-webp.avatar.xdc
"""

from __future__ import annotations

import argparse
import gzip
import io
import json
import math
from math import cos, pi, radians, sin
from pathlib import Path
import zipfile

import numpy as np
from PIL import Image, ImageDraw

STATES = ["idle", "thinking", "working", "waiting_for_user", "done", "error"]
SHAPES = ("wolf", "fox", "rabbit", "goat", "orb", "squircle", "pill", "hex")
ANIMAL_SHAPES = ("wolf", "fox", "rabbit", "goat")
MAX_ARCHIVE_BYTES = 1024 * 1024
MAX_STATE_BYTES = 256 * 1024

DEFAULT_COLORS = {
    "wolf": "#7C8492",
    "fox": "#E85D35",
    "rabbit": "#8B7AA8",
    "goat": "#6B7B8C",
    "orb": "#1D6BFF",
    "squircle": "#10B981",
    "pill": "#7C3AED",
    "hex": "#F59E0B",
}

GOAT_HORN_HEX = "#9C7E54"  # Warm horn/beard accent: 3.7:1 on #FFFFFF and 5.6:1 on #000000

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
const pick=n=>{const s=m.states&&m.states[n];if(!s)return;if(/\\.tgs$|\\.json$/i.test(s.file)){poster.src="./"+m.poster;}else{poster.src="./"+s.file;}
statesEl.querySelectorAll("button").forEach(b=>b.classList.toggle("active",b.dataset.state===n));};
for(const n of Object.keys(m.states||{})){const b=document.createElement("button");b.textContent=n;b.dataset.state=n;b.onclick=()=>pick(n);statesEl.appendChild(b);}
if(m.states&&m.states.idle)pick("idle");}).catch(()=>{});
</script></body></html>
"""


def hex_to_rgb(h: str) -> tuple[float, float, float]:
    h = h.strip().lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    if len(h) != 6:
        raise ValueError(f"Invalid hex color: {h}")
    return (int(h[0:2], 16) / 255.0, int(h[2:4], 16) / 255.0, int(h[4:6], 16) / 255.0)


def pose(s: str, f: float) -> tuple[float, ...]:
    """Keyframed smoothstep choreography over period [0, 32]; f=0 and f=32 are exact neutral."""
    def k(*pairs: tuple[float, float]) -> float:
        for (a, x), (b, y) in zip([(0.0, 0.0), *pairs], [*pairs, (32.0, 0.0)]):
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


def _rounded_poly_to_lottie_path(
    points: list[tuple[float, float]],
    radius: float,
    scale: float,
    offset: tuple[float, float] = (0.0, 0.0),
) -> dict[str, object]:
    """Convert a rounded polygon into an exact, compact Lottie cubic-bezier path."""
    n = len(points)
    ox_off, oy_off = offset
    verts: list[list[float]] = []
    ins: list[list[float]] = []
    outs: list[list[float]] = []
    for i in range(n):
        p0, p1, p2 = points[(i - 1) % n], points[i], points[(i + 1) % n]
        v1 = (p0[0] - p1[0], p0[1] - p1[1])
        v2 = (p2[0] - p1[0], p2[1] - p1[1])
        l1, l2 = math.hypot(*v1), math.hypot(*v2)
        if l1 < 1e-6 or l2 < 1e-6:
            verts.append([round((p1[0] - ox_off) * scale, 2), round((p1[1] - oy_off) * scale, 2)])
            ins.append([0.0, 0.0])
            outs.append([0.0, 0.0])
            continue
        u1, u2 = (v1[0] / l1, v1[1] / l1), (v2[0] / l2, v2[1] / l2)
        dot = max(-0.999, min(0.999, u1[0] * u2[0] + u1[1] * u2[1]))
        half_ang = math.acos(dot) / 2.0
        tan_half = math.tan(half_ang)
        if tan_half < 1e-4:
            verts.append([round((p1[0] - ox_off) * scale, 2), round((p1[1] - oy_off) * scale, 2)])
            ins.append([0.0, 0.0])
            outs.append([0.0, 0.0])
            continue
        dist = min(radius / tan_half, l1 * 0.45, l2 * 0.45)
        eff_r = dist * tan_half
        a = (p1[0] + u1[0] * dist, p1[1] + u1[1] * dist)
        b = (p1[0] + u2[0] * dist, p1[1] + u2[1] * dist)
        bx, by = u1[0] + u2[0], u1[1] + u2[1]
        bl = math.hypot(bx, by)
        if bl < 1e-6:
            verts.append([round((p1[0] - ox_off) * scale, 2), round((p1[1] - oy_off) * scale, 2)])
            ins.append([0.0, 0.0])
            outs.append([0.0, 0.0])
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
        h = (4.0 / 3.0) * eff_r * math.tan(diff / 4.0) * scale
        verts.append([round((a[0] - ox_off) * scale, 2), round((a[1] - oy_off) * scale, 2)])
        ins.append([0.0, 0.0])
        outs.append([round(-math.sin(ang_a) * h, 2), round(math.cos(ang_a) * h, 2)])
        verts.append([round((b[0] - ox_off) * scale, 2), round((b[1] - oy_off) * scale, 2)])
        ins.append([round(math.sin(ang_b) * h, 2), round(-math.cos(ang_b) * h, 2)])
        outs.append([0.0, 0.0])
    return {"c": True, "v": verts, "i": ins, "o": outs}


_WOLF_EARS_SPEC = [
    (
        sign,
        ([(sign * 0.20, -0.34), (sign * 0.56, -0.78), (sign * 0.66, -0.10)], 0.06),
        ([(sign * 0.30, -0.32), (sign * 0.50, -0.60), (sign * 0.54, -0.22)], 0.035),
        (sign * 0.42, -0.28),
    )
    for sign in (-1, 1)
]
_WOLF_HEAD_SPEC = (
    [
        (-0.26, -0.44), (0.26, -0.44), (0.64, -0.12), (0.78, 0.14),
        (0.64, 0.22), (0.72, 0.30), (0.34, 0.46), (0.16, 0.60),
        (-0.16, 0.60), (-0.34, 0.46), (-0.72, 0.30), (-0.64, 0.22),
        (-0.78, 0.14), (-0.64, -0.12),
    ],
    0.04,
)
_WOLF_NOSE_SPEC = ([(-0.15, 0.28), (0.15, 0.28), (0.0, 0.46)], 0.05)

_FOX_EARS_SPEC = [
    (
        sign,
        ([(sign * 0.16, -0.32), (sign * 0.64, -0.78), (sign * 0.72, -0.04)], 0.065),
        ([(sign * 0.28, -0.30), (sign * 0.54, -0.58), (sign * 0.57, -0.18)], 0.04),
        (sign * 0.44, -0.26),
    )
    for sign in (-1, 1)
]
_FOX_HEAD_SPEC = (
    [
        (-0.28, -0.40), (0.28, -0.40), (0.64, -0.10), (0.82, 0.18),
        (0.42, 0.48), (0.14, 0.62), (-0.14, 0.62), (-0.42, 0.48),
        (-0.82, 0.18), (-0.64, -0.10),
    ],
    0.055,
)
_FOX_CHEEK_L_SPEC = ([(-0.71, 0.18), (-0.28, 0.26), (-0.08, 0.50), (-0.38, 0.41)], 0.04)
_FOX_CHEEK_R_SPEC = ([(0.71, 0.18), (0.28, 0.26), (0.08, 0.50), (0.38, 0.41)], 0.04)
_FOX_CHIN_SPEC = ([(-0.32, 0.36), (0.32, 0.36), (0.11, 0.53), (-0.11, 0.53)], 0.05)
_FOX_NOSE_SPEC = ([(-0.15, 0.31), (0.15, 0.31), (0.0, 0.49)], 0.05)

_RABBIT_EARS_SPEC = [
    (
        sign,
        ([(sign * 0.14, -0.26), (sign * 0.16, -0.82), (sign * 0.42, -0.80), (sign * 0.40, -0.24)], 0.11),
        ([(sign * 0.21, -0.32), (sign * 0.23, -0.71), (sign * 0.34, -0.70), (sign * 0.33, -0.30)], 0.05),
        (sign * 0.27, -0.28),
    )
    for sign in (-1, 1)
]
_RABBIT_HEAD_SPEC = (
    [
        (-0.34, -0.32), (0.34, -0.32), (0.64, -0.04), (0.68, 0.26),
        (0.46, 0.56), (0.16, 0.64), (-0.16, 0.64), (-0.46, 0.56),
        (-0.68, 0.26), (-0.64, -0.04),
    ],
    0.14,
)
_RABBIT_NOSE_SPEC = ([(-0.11, 0.28), (0.11, 0.28), (0.0, 0.40)], 0.04)

_GOAT_HORNS_SPEC = [
    (
        sign,
        (
            [
                (sign * 0.14, -0.32), (sign * 0.22, -0.64), (sign * 0.48, -0.80),
                (sign * 0.52, -0.66), (sign * 0.36, -0.50), (sign * 0.32, -0.28),
            ],
            0.055,
        ),
    )
    for sign in (-1, 1)
]
_GOAT_EARS_SPEC = [
    (
        sign,
        ([(sign * 0.38, -0.22), (sign * 0.80, -0.10), (sign * 0.78, 0.10), (sign * 0.42, 0.04)], 0.065),
        ([(sign * 0.48, -0.14), (sign * 0.70, -0.06), (sign * 0.68, 0.04), (sign * 0.48, -0.02)], 0.03),
        (sign * 0.42, -0.10),
    )
    for sign in (-1, 1)
]
_GOAT_HEAD_SPEC = (
    [
        (-0.34, -0.38), (0.34, -0.38), (0.56, -0.10), (0.54, 0.22),
        (0.34, 0.48), (0.16, 0.58), (-0.16, 0.58), (-0.34, 0.48),
        (-0.54, 0.22), (-0.56, -0.10),
    ],
    0.09,
)
_GOAT_BEARD_SPEC = ([(-0.18, 0.52), (0.18, 0.52), (0.10, 0.74), (0.0, 0.80), (-0.10, 0.74)], 0.045)
_GOAT_NOSE_SPEC = ([(-0.14, 0.29), (0.14, 0.29), (0.06, 0.44), (-0.06, 0.44)], 0.045)

_WOLF_EARS = [(s, _rounded_poly(*o), _rounded_poly(*i), p) for s, o, i, p in _WOLF_EARS_SPEC]
_WOLF_HEAD = _rounded_poly(*_WOLF_HEAD_SPEC)
_WOLF_NOSE = _rounded_poly(*_WOLF_NOSE_SPEC)

_FOX_EARS = [(s, _rounded_poly(*o), _rounded_poly(*i), p) for s, o, i, p in _FOX_EARS_SPEC]
_FOX_HEAD = _rounded_poly(*_FOX_HEAD_SPEC)
_FOX_CHEEK_L = _rounded_poly(*_FOX_CHEEK_L_SPEC)
_FOX_CHEEK_R = _rounded_poly(*_FOX_CHEEK_R_SPEC)
_FOX_CHIN = _rounded_poly(*_FOX_CHIN_SPEC)
_FOX_NOSE = _rounded_poly(*_FOX_NOSE_SPEC)

_RABBIT_EARS = [(s, _rounded_poly(*o), _rounded_poly(*i), p) for s, o, i, p in _RABBIT_EARS_SPEC]
_RABBIT_HEAD = _rounded_poly(*_RABBIT_HEAD_SPEC)
_RABBIT_NOSE = _rounded_poly(*_RABBIT_NOSE_SPEC)

_GOAT_HORNS = [(s, _rounded_poly(*h)) for s, h in _GOAT_HORNS_SPEC]
_GOAT_EARS = [(s, _rounded_poly(*o), _rounded_poly(*i), p) for s, o, i, p in _GOAT_EARS_SPEC]
_GOAT_HEAD = _rounded_poly(*_GOAT_HEAD_SPEC)
_GOAT_BEARD = _rounded_poly(*_GOAT_BEARD_SPEC)
_GOAT_NOSE = _rounded_poly(*_GOAT_NOSE_SPEC)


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
    verts = [(0.74 * cos(radians(-90 + i * 60)), 0.74 * sin(radians(-90 + i * 60))) for i in range(6)]
    return _rounded_poly(verts, 0.14, steps=10)


_GEO_CACHE = {sh: _geo_body(sh) for sh in ("orb", "squircle", "pill", "hex")}


def _geo_lottie_path(shape: str, r: float) -> dict[str, object]:
    k_circ = 0.55228475
    if shape == "orb":
        v = [[0.0, -r], [r, 0.0], [0.0, r], [-r, 0.0]]
        o = [[r * k_circ, 0.0], [0.0, r * k_circ], [-r * k_circ, 0.0], [0.0, -r * k_circ]]
        i = [[-r * k_circ, 0.0], [0.0, -r * k_circ], [r * k_circ, 0.0], [0.0, r * k_circ]]
        return {"c": True, "v": v, "i": i, "o": o}
    if shape == "squircle":
        k = 0.72
        v = [[0.0, -r], [r, 0.0], [0.0, r], [-r, 0.0]]
        o = [[r * k, 0.0], [0.0, r * k], [-r * k, 0.0], [0.0, -r * k]]
        i = [[-r * k, 0.0], [0.0, -r * k], [r * k, 0.0], [0.0, r * k]]
        return {"c": True, "v": v, "i": i, "o": o}
    if shape == "pill":
        rx, ry = r * 1.04, r * 0.88
        kx, ky = 0.66, 0.60
        v = [[0.0, -ry], [rx, 0.0], [0.0, ry], [-rx, 0.0]]
        o = [[rx * kx, 0.0], [0.0, ry * ky], [-rx * kx, 0.0], [0.0, -ry * ky]]
        i = [[-rx * kx, 0.0], [0.0, -ry * ky], [rx * kx, 0.0], [0.0, ry * ky]]
        return {"c": True, "v": v, "i": i, "o": o}
    verts = [(0.74 * cos(radians(-90 + idx * 60)), 0.74 * sin(radians(-90 + idx * 60))) for idx in range(6)]
    return _rounded_poly_to_lottie_path(verts, 0.14, r / 0.74)


# ---------------------------------------------------------------------------
# 60 fps ThorVG-Compatible Vector Lottie (.tgs) Builder
# ---------------------------------------------------------------------------


def _simplify_keyframes(
    times: list[float],
    values: list[list[float]],
    tol: float,
) -> tuple[list[float], list[list[float]]]:
    n = len(times)
    if n <= 2 or tol <= 0.0:
        return times, values
    keep = [False] * n
    keep[0] = True
    keep[-1] = True
    dims = len(values[0])
    for k in range(1, n - 1):
        for c in range(dims):
            d_prev = values[k][c] - values[k - 1][c]
            d_next = values[k + 1][c] - values[k][c]
            if (d_prev * d_next < 0.0) or ((abs(d_prev) < 1e-5) != (abs(d_next) < 1e-5)):
                keep[k] = True
                break

    def rdp(start: int, end: int) -> None:
        if end - start <= 1:
            return
        t0, t1 = times[start], times[end]
        dt = t1 - t0
        if dt <= 0:
            return
        max_err = 0.0
        max_idx = -1
        for k in range(start + 1, end):
            u = (times[k] - t0) / dt
            err = max(abs(values[k][c] - (values[start][c] + (values[end][c] - values[start][c]) * u)) for c in range(dims))
            if err > max_err:
                max_err = err
                max_idx = k
        if max_err > tol and max_idx != -1:
            keep[max_idx] = True
            rdp(start, max_idx)
            rdp(max_idx, end)

    pinned = [i for i, flag in enumerate(keep) if flag]
    for a, b in zip(pinned, pinned[1:]):
        rdp(a, b)
    return [times[i] for i in range(n) if keep[i]], [values[i] for i in range(n) if keep[i]]


def _hermite_slopes(times: list[float], values: list[list[float]], *, loop: bool) -> list[list[float]]:
    n = len(times)
    dims = len(values[0])
    slopes = [[0.0] * dims for _ in range(n)]
    if n < 2:
        return slopes
    for c in range(dims):
        secants = [(values[k + 1][c] - values[k][c]) / max(times[k + 1] - times[k], 1e-6) for k in range(n - 1)]
        for k in range(1, n - 1):
            s0, s1 = secants[k - 1], secants[k]
            if s0 * s1 <= 0.0 or abs(s0) < 1e-6 or abs(s1) < 1e-6:
                slopes[k][c] = 0.0
            else:
                w1 = 2.0 * (times[k + 1] - times[k]) + (times[k] - times[k - 1])
                w2 = (times[k + 1] - times[k]) + 2.0 * (times[k] - times[k - 1])
                slopes[k][c] = (w1 + w2) / (w1 / s0 + w2 / s1)
        if loop and abs(values[0][c] - values[-1][c]) < 1e-4:
            s_prev, s_next = secants[-1], secants[0]
            if s_prev * s_next > 0.0 and abs(s_prev) >= 1e-6 and abs(s_next) >= 1e-6:
                dt_prev = times[-1] - times[-2]
                dt_next = times[1] - times[0]
                w1 = 2.0 * dt_next + dt_prev
                w2 = dt_next + 2.0 * dt_prev
                m_seam = (w1 + w2) / (w1 / s_prev + w2 / s_next)
                slopes[0][c] = m_seam
                slopes[-1][c] = m_seam
    return slopes


def _lottie_prop(
    times: list[float],
    values: list[list[float]],
    *,
    loop: bool = True,
    is_spatial: bool = False,
    is_scalar: bool = False,
    tol: float = 0.05,
) -> dict[str, object]:
    """Emit C1-continuous Fritsch-Carlson Hermite keyframes (no stop-go tangents)."""
    dims = len(values[0])
    if all(abs(values[k][c] - values[0][c]) < 1e-4 for k in range(1, len(values)) for c in range(dims)):
        return {"a": 0, "k": round(values[0][0], 3) if is_scalar else [round(v, 3) for v in values[0]]}

    if is_spatial:
        # Split animated 2D position into independent scalar x/y curves so 1D bobs keep C1 easing
        return {
            "s": True,
            "x": _lottie_prop(times, [[v[0]] for v in values], loop=loop, is_scalar=True, tol=tol),
            "y": _lottie_prop(times, [[v[1]] for v in values], loop=loop, is_scalar=True, tol=tol),
        }

    st, sv = _simplify_keyframes(times, values, tol=tol)
    slopes = _hermite_slopes(st, sv, loop=loop)
    kfs: list[dict[str, object]] = []
    n = len(st)
    for idx in range(n):
        t_val = int(round(st[idx])) if abs(st[idx] - round(st[idx])) < 1e-4 else round(st[idx], 2)
        s_val = [round(v, 3) for v in sv[idx]]
        if idx == n - 1:
            kfs.append({"t": t_val, "s": s_val})
            continue
        dt = max(st[idx + 1] - st[idx], 1e-6)
        ox_l, oy_l, ix_l, iy_l = [], [], [], []
        for c in range(dims):
            dv = sv[idx + 1][c] - sv[idx][c]
            ox_l.append(0.333)
            ix_l.append(0.667)
            if abs(dv) < 1e-6:
                oy_l.append(0.333)
                iy_l.append(0.667)
            else:
                oy_l.append(round(max(0.0, min(1.0, (slopes[idx][c] * dt) / (3.0 * dv))), 3))
                iy_l.append(round(max(0.0, min(1.0, 1.0 - (slopes[idx + 1][c] * dt) / (3.0 * dv))), 3))
        kfs.append({"t": t_val, "s": s_val, "o": {"x": ox_l, "y": oy_l}, "i": {"x": ix_l, "y": iy_l}})
    return {"a": 1, "k": kfs}


def _lottie_scale_1d(
    times: list[float],
    values: list[float],
    *,
    axis: int,
    dims: int = 3,
    loop: bool = True,
    tol: float = 0.3,
) -> dict[str, object]:
    """Emit a 1D scale property (only axis 0=sx or 1=sy varies) with uniform scalar easing across dims."""
    def vec(val: float) -> list[float]:
        v = [100.0] * dims
        v[axis] = round(val, 3)
        return v

    if all(abs(v - values[0]) < 1e-4 for v in values[1:]):
        return {"a": 0, "k": vec(values[0])}

    st, sv = _simplify_keyframes(times, [[v] for v in values], tol=tol)
    slopes = _hermite_slopes(st, sv, loop=loop)
    kfs: list[dict[str, object]] = []
    n = len(st)
    for idx in range(n):
        t_val = int(round(st[idx])) if abs(st[idx] - round(st[idx])) < 1e-4 else round(st[idx], 2)
        s_val = vec(sv[idx][0])
        if idx == n - 1:
            kfs.append({"t": t_val, "s": s_val})
            continue
        dt = max(st[idx + 1] - st[idx], 1e-6)
        dv = sv[idx + 1][0] - sv[idx][0]
        if abs(dv) < 1e-6:
            oy, iy = 0.333, 0.667
        else:
            oy = round(max(0.0, min(1.0, (slopes[idx][0] * dt) / (3.0 * dv))), 3)
            iy = round(max(0.0, min(1.0, 1.0 - (slopes[idx + 1][0] * dt) / (3.0 * dv))), 3)
        kfs.append({
            "t": t_val,
            "s": s_val,
            "o": {"x": [0.333] * dims, "y": [oy] * dims},
            "i": {"x": [0.667] * dims, "y": [iy] * dims},
        })
    return {"a": 1, "k": kfs}


def _fill_group(name: str, path: dict[str, object], rgb: tuple[float, float, float]) -> dict[str, object]:
    return {
        "ty": "gr",
        "nm": name,
        "it": [
            {"ty": "sh", "d": 1, "ks": {"a": 0, "k": path}, "nm": "Path"},
            {
                "ty": "fl",
                "c": {"a": 0, "k": [round(rgb[0], 4), round(rgb[1], 4), round(rgb[2], 4), 1]},
                "o": {"a": 0, "k": 100},
                "r": 1,
                "nm": "Fill",
            },
            {
                "ty": "tr",
                "p": {"a": 0, "k": [0, 0]},
                "a": {"a": 0, "k": [0, 0]},
                "s": {"a": 0, "k": [100, 100]},
                "r": {"a": 0, "k": 0},
                "o": {"a": 0, "k": 100},
            },
        ],
    }


def build_lottie_state(shape: str, color: str, state: str, loop: bool, accent_color: str = GOAT_HORN_HEX) -> dict[str, object]:
    """Build a 60 fps ThorVG-compatible Lottie animation matching render_avatar()."""
    fps = 60
    total_frames = 128  # 32 semantic beats * 4 frames/beat = 2.13s @ 60 fps; ip=0, op=128 seamless loop
    px_per_144 = 512.0 / 144.0
    cx = cy = 256.0

    base_rgb = hex_to_rgb(color)
    black_rgb = hex_to_rgb("#161920")
    white_rgb = (1.0, 1.0, 1.0)
    horn_rgb = hex_to_rgb(accent_color)

    shape_cfg = {
        "wolf": (64.8, 16.0, 1.3),
        "fox": (63.0, 16.5, 0.5),
        "rabbit": (63.0, 15.8, 5.2),
        "goat": (63.0, 14.5, 1.3),
    }
    scale_144, eye_x_144, eye_y_144 = shape_cfg.get(shape, (66.0, 15.5, 0.0))
    unit_px = scale_144 * px_per_144

    # Neutral capsule eye dimensions in 512x512 canvas
    eye_w = round(12.0 * 0.8 * px_per_144, 2)
    eye_h = round(22.0 * 0.78 * px_per_144, 2)
    eye_r = round(min(eye_w, eye_h) * 0.5, 2)

    times: list[float] = []
    body_pos: list[list[float]] = []
    body_rot: list[list[float]] = []
    body_scl: list[list[float]] = []
    eye_l_pos: list[list[float]] = []
    eye_r_pos: list[list[float]] = []
    eye_l_scl: list[list[float]] = []
    eye_r_scl: list[list[float]] = []
    eye_l_rot: list[list[float]] = []
    eye_r_rot: list[list[float]] = []
    cap_op: list[list[float]] = []
    happy_op: list[list[float]] = []
    ear_l_rot: list[list[float]] = []
    ear_r_rot: list[list[float]] = []
    nose_pos: list[list[float]] = []
    cheek_pos: list[list[float]] = []

    has_happy = False
    for beat in range(33):
        f = float(beat)
        frame_t = f * (total_frames / 32.0)
        x, y, r, q, u, v, l, h, b, w_add, joy, sad, e, g = pose(state, f)
        if joy > 0.05:
            has_happy = True
        times.append(frame_t)

        body_pos.append([cx + x * px_per_144, cy + y * px_per_144, 0.0])
        body_rot.append([r])
        body_scl.append([(1.0 + q * 0.72) * 100.0, (1.0 - q) * 100.0, 100.0])

        c_o = 100.0 * max(0.0, min(1.0, 1.0 - (joy - 0.25) * 2.5))
        h_o = 100.0 * max(0.0, min(1.0, (joy - 0.25) * 2.5))
        cap_op.append([c_o])
        happy_op.append([h_o])

        eye_l_pos.append([(-eye_x_144 + u * 0.82) * px_per_144, (eye_y_144 + v * 0.78) * px_per_144, 0.0])
        eye_r_pos.append([(eye_x_144 + u * 0.82) * px_per_144, (eye_y_144 + v * 0.78) * px_per_144, 0.0])

        sx_eye = max(0.55, (6.0 + w_add - 2.0 * sad + 4.0 * sad) / 6.0)
        sy_l = max(0.10, (1.0 - 0.90 * b) * max(0.15, e))
        sy_r = max(0.10, (1.0 - 0.90 * b) * max(0.15, g))
        eye_l_scl.append([sx_eye * 100.0, sy_l * 100.0, 100.0])
        eye_r_scl.append([sx_eye * 100.0, sy_r * 100.0, 100.0])
        eye_l_rot.append([24.0 * sad])
        eye_r_rot.append([-24.0 * sad])

        ear_mul = 0.85 if shape == "goat" else 1.0
        ear_l_rot.append([-l * ear_mul])
        ear_r_rot.append([h * ear_mul])
        nose_pos.append([u * 0.55 * px_per_144, v * 0.48 * px_per_144, 0.0])
        cheek_pos.append([u * 0.32 * px_per_144, v * 0.28 * px_per_144, 0.0])

    def make_eye(ind: int, nm: str, pos_v: list[list[float]], scl_v: list[list[float]], rot_v: list[list[float]]) -> dict[str, object]:
        shapes: list[dict[str, object]] = [
            {
                "ty": "gr",
                "nm": "Capsule",
                "it": [
                    {"ty": "rc", "d": 1, "s": {"a": 0, "k": [eye_w, eye_h]}, "p": {"a": 0, "k": [0, 0]}, "r": {"a": 0, "k": eye_r}, "nm": "Rect"},
                    {"ty": "fl", "c": {"a": 0, "k": [1, 1, 1, 1]}, "o": {"a": 0, "k": 100}, "r": 1, "nm": "Fill"},
                    {
                        "ty": "tr",
                        "p": {"a": 0, "k": [0, 0]},
                        "a": {"a": 0, "k": [0, 0]},
                        "s": {"a": 0, "k": [100, 100]},
                        "r": {"a": 0, "k": 0},
                        "o": _lottie_prop(times, cap_op, loop=loop, is_scalar=True, tol=0.5) if has_happy else {"a": 0, "k": 100},
                    },
                ],
            }
        ]
        if has_happy:
            arch_span = round(eye_w * 0.85, 2)
            arch_lift = round(eye_h * 0.28, 2)
            arch_stroke = round(max(10.0, eye_w * 0.36), 2)
            arch_path = {
                "c": False,
                "v": [[-arch_span, arch_lift * 0.5], [0.0, -arch_lift], [arch_span, arch_lift * 0.5]],
                "i": [[0.0, 0.0], [-arch_span * 0.45, 0.0], [0.0, 0.0]],
                "o": [[0.0, 0.0], [arch_span * 0.45, 0.0], [0.0, 0.0]],
            }
            shapes.append({
                "ty": "gr",
                "nm": "HappyArch",
                "it": [
                    {"ty": "sh", "d": 1, "ks": {"a": 0, "k": arch_path}, "nm": "Arch"},
                    {"ty": "st", "c": {"a": 0, "k": [1, 1, 1, 1]}, "o": {"a": 0, "k": 100}, "w": {"a": 0, "k": arch_stroke}, "lc": 2, "lj": 2, "nm": "Stroke"},
                    {
                        "ty": "tr",
                        "p": {"a": 0, "k": [0, 0]},
                        "a": {"a": 0, "k": [0, 0]},
                        "s": {"a": 0, "k": [100, 100]},
                        "r": {"a": 0, "k": 0},
                        "o": _lottie_prop(times, happy_op, loop=loop, is_scalar=True, tol=0.5),
                    },
                ],
            })
        # Split eye sx (layer) and sy (nested group) so ThorVG doesn't apply sx's easing curve to sy blinks
        sy_group: dict[str, object] = {
            "ty": "gr",
            "nm": "EyeScaleY",
            "it": [
                *shapes,
                {
                    "ty": "tr",
                    "p": {"a": 0, "k": [0, 0]},
                    "a": {"a": 0, "k": [0, 0]},
                    "s": _lottie_scale_1d(times, [v[1] for v in scl_v], axis=1, dims=2, loop=loop, tol=0.3),
                    "r": {"a": 0, "k": 0},
                    "o": {"a": 0, "k": 100},
                },
            ],
        }
        return {
            "ddd": 0,
            "ind": ind,
            "ty": 4,
            "nm": nm,
            "parent": 1,
            "sr": 1,
            "ks": {
                "o": {"a": 0, "k": 100},
                "r": _lottie_prop(times, rot_v, loop=loop, is_scalar=True, tol=0.15),
                "p": _lottie_prop(times, pos_v, loop=loop, is_spatial=True, tol=0.25),
                "a": {"a": 0, "k": [0, 0, 0]},
                "s": _lottie_scale_1d(times, [v[0] for v in scl_v], axis=0, dims=3, loop=loop, tol=0.3),
            },
            "ao": 0,
            "shapes": [sy_group],
            "ip": 0,
            "op": total_frames,
            "st": 0,
            "bm": 0,
        }

    is_animal = shape in ANIMAL_SHAPES
    if is_animal:
        head_spec = {
            "wolf": _WOLF_HEAD_SPEC,
            "fox": _FOX_HEAD_SPEC,
            "rabbit": _RABBIT_HEAD_SPEC,
            "goat": _GOAT_HEAD_SPEC,
        }[shape]
        body_path = _rounded_poly_to_lottie_path(head_spec[0], head_spec[1], unit_px)
    else:
        body_path = _geo_lottie_path(shape, 0.74 * unit_px)

    body_layer = {
        "ddd": 0,
        "ind": 1,
        "ty": 4,
        "nm": "Body",
        "sr": 1,
        "ks": {
            "o": {"a": 0, "k": 100},
            "r": _lottie_prop(times, body_rot, loop=loop, is_scalar=True, tol=0.12),
            "p": _lottie_prop(times, body_pos, loop=loop, is_spatial=True, tol=0.25),
            "a": {"a": 0, "k": [0, 0, 0]},
            "s": _lottie_prop(times, body_scl, loop=loop, tol=0.2),
        },
        "ao": 0,
        "shapes": [_fill_group("HeadGroup", body_path, base_rgb)],
        "ip": 0,
        "op": total_frames,
        "st": 0,
        "bm": 0,
    }

    layers: list[dict[str, object]] = [
        make_eye(2, "EyeLeft", eye_l_pos, eye_l_scl, eye_l_rot),
        make_eye(3, "EyeRight", eye_r_pos, eye_r_scl, eye_r_rot),
    ]
    next_ind = 4

    if is_animal:
        nose_spec = {
            "wolf": _WOLF_NOSE_SPEC,
            "fox": _FOX_NOSE_SPEC,
            "rabbit": _RABBIT_NOSE_SPEC,
            "goat": _GOAT_NOSE_SPEC,
        }[shape]
        layers.append({
            "ddd": 0,
            "ind": next_ind,
            "ty": 4,
            "nm": "Nose",
            "parent": 1,
            "sr": 1,
            "ks": {
                "o": {"a": 0, "k": 100},
                "r": {"a": 0, "k": 0},
                "p": _lottie_prop(times, nose_pos, loop=loop, is_spatial=True, tol=0.2),
                "a": {"a": 0, "k": [0, 0, 0]},
                "s": {"a": 0, "k": [100, 100, 100]},
            },
            "ao": 0,
            "shapes": [_fill_group("NoseGroup", _rounded_poly_to_lottie_path(nose_spec[0], nose_spec[1], unit_px), black_rgb)],
            "ip": 0,
            "op": total_frames,
            "st": 0,
            "bm": 0,
        })
        next_ind += 1

        if shape == "fox":
            layers.append({
                "ddd": 0,
                "ind": next_ind,
                "ty": 4,
                "nm": "Cheeks",
                "parent": 1,
                "sr": 1,
                "ks": {
                    "o": {"a": 0, "k": 100},
                    "r": {"a": 0, "k": 0},
                    "p": _lottie_prop(times, cheek_pos, loop=loop, is_spatial=True, tol=0.2),
                    "a": {"a": 0, "k": [0, 0, 0]},
                    "s": {"a": 0, "k": [100, 100, 100]},
                },
                "ao": 0,
                "shapes": [
                    _fill_group("CheekL", _rounded_poly_to_lottie_path(*_FOX_CHEEK_L_SPEC, unit_px), white_rgb),
                    _fill_group("CheekR", _rounded_poly_to_lottie_path(*_FOX_CHEEK_R_SPEC, unit_px), white_rgb),
                    _fill_group("Chin", _rounded_poly_to_lottie_path(*_FOX_CHIN_SPEC, unit_px), white_rgb),
                ],
                "ip": 0,
                "op": total_frames,
                "st": 0,
                "bm": 0,
            })
            next_ind += 1

        layers.append(body_layer)

        if shape == "goat":
            beard_path = _rounded_poly_to_lottie_path(*_GOAT_BEARD_SPEC, unit_px)
            horn_groups = [
                _fill_group(
                    "HornLeft" if sign < 0 else "HornRight",
                    _rounded_poly_to_lottie_path(hspec[0], hspec[1], unit_px),
                    horn_rgb,
                )
                for sign, hspec in _GOAT_HORNS_SPEC
            ]
            layers.append({
                "ddd": 0,
                "ind": next_ind,
                "ty": 4,
                "nm": "HornsAndBeard",
                "parent": 1,
                "sr": 1,
                "ks": {
                    "o": {"a": 0, "k": 100},
                    "r": {"a": 0, "k": 0},
                    "p": {"a": 0, "k": [0, 0, 0]},
                    "a": {"a": 0, "k": [0, 0, 0]},
                    "s": {"a": 0, "k": [100, 100, 100]},
                },
                "ao": 0,
                "shapes": [_fill_group("Beard", beard_path, horn_rgb), *horn_groups],
                "ip": 0,
                "op": total_frames,
                "st": 0,
                "bm": 0,
            })
            next_ind += 1

        ears_spec = {
            "wolf": _WOLF_EARS_SPEC,
            "fox": _FOX_EARS_SPEC,
            "rabbit": _RABBIT_EARS_SPEC,
            "goat": _GOAT_EARS_SPEC,
        }[shape]
        inner_rgb = white_rgb if shape == "fox" else black_rgb
        for sign, outer_spec, inner_spec, piv in ears_spec:
            layers.append({
                "ddd": 0,
                "ind": next_ind,
                "ty": 4,
                "nm": "EarLeft" if sign < 0 else "EarRight",
                "parent": 1,
                "sr": 1,
                "ks": {
                    "o": {"a": 0, "k": 100},
                    "r": _lottie_prop(times, ear_l_rot if sign < 0 else ear_r_rot, loop=loop, is_scalar=True, tol=0.15),
                    "p": {"a": 0, "k": [round(piv[0] * unit_px, 2), round(piv[1] * unit_px, 2), 0]},
                    "a": {"a": 0, "k": [0, 0, 0]},
                    "s": {"a": 0, "k": [100, 100, 100]},
                },
                "ao": 0,
                "shapes": [
                    _fill_group("InnerEar", _rounded_poly_to_lottie_path(inner_spec[0], inner_spec[1], unit_px, offset=piv), inner_rgb),
                    _fill_group("OuterEar", _rounded_poly_to_lottie_path(outer_spec[0], outer_spec[1], unit_px, offset=piv), base_rgb),
                ],
                "ip": 0,
                "op": total_frames,
                "st": 0,
                "bm": 0,
            })
            next_ind += 1
    else:
        layers.append(body_layer)

    return {
        "v": "5.7.4",
        "fr": fps,
        "ip": 0,
        "op": total_frames,
        "w": 512,
        "h": 512,
        "nm": f"bot-avatar-{state}",
        "ddd": 0,
        "assets": [],
        "layers": layers,
    }


# ---------------------------------------------------------------------------
# Pillow Raster Renderer (for poster.png, flat.png, previews, and WebP fallback)
# ---------------------------------------------------------------------------


def render_avatar(shape: str, color: str, s: str, f: float, size: int, accent_color: str = GOAT_HORN_HEX) -> Image.Image:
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
        for sign, outer, inner, pivot in _FOX_EARS:
            angle = sign * (l if sign < 0 else h)
            for pts, col in ((outer, color), (inner, white)):
                poly((rotate(np.array(pts) - pivot, angle) + pivot) * scale, col)
        poly(np.array(_FOX_HEAD) * scale, color)
        cheek_shift = np.array([u * 0.32, v * 0.28])
        poly(np.array(_FOX_CHEEK_L) * scale + cheek_shift, white)
        poly(np.array(_FOX_CHEEK_R) * scale + cheek_shift, white)
        poly(np.array(_FOX_CHIN) * scale + cheek_shift, white)
        poly(np.array(_FOX_NOSE) * scale + [u * 0.58, v * 0.50], black)
    elif shape == "rabbit":
        scale = 63.0
        eye_x, eye_y = 15.8, 5.2
        for sign, outer, inner, pivot in _RABBIT_EARS:
            angle = sign * (l if sign < 0 else h)
            for pts, col in ((outer, color), (inner, black)):
                poly((rotate(np.array(pts) - pivot, angle) + pivot) * scale, col)
        poly(np.array(_RABBIT_HEAD) * scale, color)
        poly(np.array(_RABBIT_NOSE) * scale + [u * 0.55, v * 0.48], black)
    elif shape == "goat":
        scale = 63.0
        eye_x, eye_y = 14.5, 1.3
        for sign, outer, inner, pivot in _GOAT_EARS:
            angle = sign * (l if sign < 0 else h) * 0.85
            for pts, col in ((outer, color), (inner, black)):
                poly((rotate(np.array(pts) - pivot, angle) + pivot) * scale, col)
        for _sign, horn in _GOAT_HORNS:
            poly(np.array(horn) * scale, accent_color)
        poly(np.array(_GOAT_BEARD) * scale, accent_color)
        poly(np.array(_GOAT_HEAD) * scale, color)
        poly(np.array(_GOAT_NOSE) * scale + [u * 0.55, v * 0.48], black)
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
            cx_e = width * t
            cy_e = height * t + joy * (6 * t * t - 2)
            pts.extend([(cx_e + R * cos(i), cy_e + R * sin(i)) for i in np.linspace(0, 2 * pi, 22)])
        offset = np.array([sign * eye_x + u * 0.82, eye_y + v * 0.78])
        for i in range(0, len(pts), 22):
            poly(rotate(np.array(pts[i : i + 22]), -sign * 24 * sad) * [0.8, 0.78] + offset, white)

    return im.resize((size, size), Image.Resampling.BOX if size == 144 else Image.Resampling.LANCZOS)


def put(bg: Image.Image, fg: Image.Image, x: int, y: int) -> None:
    bg.paste(fg, (x - fg.width // 2, y - fg.height // 2), fg)


def read_existing_rev(pack_path: Path) -> int:
    if not pack_path.exists():
        raise ValueError(f"file not found: {pack_path}")
    with zipfile.ZipFile(pack_path, "r") as zf:
        data = json.loads(zf.read("avatar.json"))
    if not isinstance(data, dict) or "rev" not in data:
        raise ValueError("avatar.json missing 'rev'")
    raw_rev = data["rev"]
    if isinstance(raw_rev, bool) or not isinstance(raw_rev, int) or raw_rev < 0:
        raise ValueError(f"invalid rev in avatar.json: {raw_rev!r}")
    return raw_rev


def main() -> int:
    parser = argparse.ArgumentParser(description="Generate a validated 60 fps flat-geometric bot-avatar v1 pack")
    parser.add_argument("--shape", choices=SHAPES, default="wolf")
    parser.add_argument("--color", help="Base hex color (e.g. '#7C8492', '#6B7B8C', '#E85D35', '#1D6BFF')")
    parser.add_argument("--accent-color", default=GOAT_HORN_HEX, help="Optional accent hex color (e.g. goat horns/beard)")
    parser.add_argument("--flat-bg", default="#14171C", help="Backdrop hex for flat.png selfavatar")
    parser.add_argument(
        "--mode",
        choices=["lottie", "webp", "static"],
        default="lottie",
        help="Output mode: lottie (default, 60 fps .tgs), webp (15 fps fallback), or static (512px PNGs)",
    )
    parser.add_argument("--rev", type=int, help="Revision integer >= 1 (default: auto-increment or 1)")
    parser.add_argument("--auto-rev-from", type=Path, help="Optional existing .avatar.xdc to increment rev from")
    parser.add_argument("--name", default="Bot Avatar", help="manifest.toml name (keep 'Bot Avatar' for silent push)")
    parser.add_argument("--out", type=Path, required=True, help="Output .avatar.xdc path (or dir for --mode static)")
    parser.add_argument("--preview", type=Path, help="Optional PNG preview sheet (Light/Dark/OLED + 6 states)")
    args = parser.parse_args()

    color = args.color or DEFAULT_COLORS[args.shape]
    existing_rev: int | None = None
    if args.auto_rev_from is not None:
        try:
            existing_rev = read_existing_rev(args.auto_rev_from)
        except (OSError, zipfile.BadZipFile, KeyError, json.JSONDecodeError, ValueError) as exc:
            parser.error(f"Failed to read --auto-rev-from {args.auto_rev_from}: {exc}")

    if args.rev is not None:
        rev = args.rev
        if rev < 1:
            parser.error("--rev must be >= 1")
        if existing_rev is not None and rev <= existing_rev:
            parser.error(f"--rev ({rev}) must be greater than existing pack rev ({existing_rev})")
    else:
        rev = (existing_rev + 1) if existing_rev is not None else 1

    poster = render_avatar(args.shape, color, "idle", 0, 512, accent_color=args.accent_color)
    flat = Image.new("RGB", poster.size, args.flat_bg)
    put(flat, poster, 256, 256)

    if args.mode == "static":
        args.out.mkdir(parents=True, exist_ok=True)
        poster.save(args.out / "poster.png", "PNG", optimize=True)
        flat.save(args.out / "flat.png", "PNG", optimize=True)
        print(f"Wrote {args.out / 'poster.png'} and {args.out / 'flat.png'}")
    else:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        manifest: dict[str, object] = {
            "v": 1,
            "rev": rev,
            "poster": "poster.png",
            "flat": "flat.png",
            "presentation": "floating",
            "states": {},
        }

        with zipfile.ZipFile(args.out, "w", compression=zipfile.ZIP_DEFLATED) as z:
            z.writestr("manifest.toml", f"name = {json.dumps(args.name)}\n")
            z.writestr("native.json", '{"schema":1,"type":"bot-avatar","version":1}\n')
            z.writestr("index.html", FALLBACK_INDEX_HTML)
            for fname, img in (("poster.png", poster), ("flat.png", flat)):
                buf = io.BytesIO()
                img.save(buf, "PNG", optimize=True)
                z.writestr(fname, buf.getvalue())

            if args.mode == "lottie":
                for idx, st in enumerate(STATES):
                    loop = idx < 4
                    lottie_obj = build_lottie_state(args.shape, color, st, loop=loop, accent_color=args.accent_color)
                    raw = json.dumps(lottie_obj, separators=(",", ":")).encode("utf-8")
                    tgs_bytes = gzip.compress(raw, compresslevel=9)
                    if len(tgs_bytes) > MAX_STATE_BYTES:
                        raise ValueError(f"{st}.tgs exceeds {MAX_STATE_BYTES} bytes ({len(tgs_bytes)} bytes)")
                    manifest["states"][st] = {"file": f"{st}.tgs", "loop": loop}
                    z.writestr(f"{st}.tgs", tgs_bytes)
            else:
                neutral_144 = render_avatar(args.shape, color, "idle", 0, 144, accent_color=args.accent_color).tobytes()
                n_frames = 32
                for idx, st in enumerate(STATES):
                    loop = idx < 4
                    # Looping states use t = j / n_frames (no duplicate neutral frame pause on wrap).
                    # One-shot states use t = j / (n_frames - 1) so the resting frame lands on exact neutral.
                    denom = n_frames if loop else (n_frames - 1)
                    frames = [
                        render_avatar(args.shape, color, st, 32.0 * (j / denom), 144, accent_color=args.accent_color)
                        for j in range(n_frames)
                    ]
                    assert frames[0].tobytes() == neutral_144, f"non-neutral start in {st}"
                    if not loop:
                        assert frames[-1].tobytes() == neutral_144, f"non-neutral end in one-shot {st}"
                    buf = io.BytesIO()
                    frames[0].save(
                        buf,
                        "WEBP",
                        save_all=True,
                        append_images=frames[1:],
                        lossless=True,
                        duration=[67, 66, 67] * 10 + [67, 66],
                        loop=0 if loop else 1,
                    )
                    manifest["states"][st] = {"file": f"{st}.webp", "loop": loop}
                    z.writestr(f"{st}.webp", buf.getvalue())
            z.writestr("avatar.json", json.dumps(manifest, indent=2) + "\n")

        comp = args.out.stat().st_size
        with zipfile.ZipFile(args.out, "r") as zf:
            uncomp = sum(info.file_size for info in zf.infolist())
        if comp > MAX_ARCHIVE_BYTES or uncomp > MAX_ARCHIVE_BYTES:
            raise ValueError(f"Archive exceeds 1 MiB cap (compressed={comp}, uncompressed={uncomp})")
        mode_note = "6 states x 128f @ 60fps Lottie .tgs" if args.mode == "lottie" else "6 states x 32f @ 15fps WebP"
        print(
            f"Packed {args.out} (rev={rev}, compressed={comp / 1024:.1f} KB, "
            f"uncompressed={uncomp / 1024:.1f} KB, {mode_note})"
        )

    if args.preview:
        args.preview.parent.mkdir(parents=True, exist_ok=True)
        sheet = Image.new("RGB", (780, 420), "#14171C")
        for i, bg in enumerate(("#FFFFFF", "#14171C", "#000000")):
            panel = Image.new("RGB", (260, 260), bg)
            put(panel, render_avatar(args.shape, color, "idle", 0, 176, accent_color=args.accent_color), 130, 108)
            put(
                panel,
                render_avatar(args.shape, color, "idle", 0, 144, accent_color=args.accent_color).resize((44, 44), Image.Resampling.LANCZOS),
                130,
                224,
            )
            sheet.paste(panel, (260 * i, 0))
        peaks = [("idle", 8), ("thinking", 14), ("working", 11), ("waiting_for_user", 15), ("done", 13), ("error", 12)]
        draw = ImageDraw.Draw(sheet)
        for i, (st, fr) in enumerate(peaks):
            cx = 65 + i * 130
            put(sheet, render_avatar(args.shape, color, st, fr, 112, accent_color=args.accent_color), cx, 336)
            draw.text((cx - 32, 398), st[:12], fill="#A0AAB8")
        sheet.save(args.preview, "PNG", optimize=True)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
