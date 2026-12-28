#!/usr/bin/env python3
"""
Provider-agnostic builder for webxdc-native bot-avatar v1 (.avatar.xdc) packs
with animated WebP state loops.

Usage (via uv):
  uv run -q --with pillow python scripts/build-bot-avatar.py \
    --base /path/to/avatar.png \
    --out /tmp/bot.avatar.xdc \
    --provider auto \
    --rev 1 \
    --character "cute grey wolf mascot"

Providers:
  - codex:      Local Codex CLI (`codex exec`, uses ChatGPT login with `image_generation`)
  - openai:     OpenAI Images API (OPENAI_API_KEY / AI_API_KEY, gpt-image-1)
  - gemini:     Google Gemini image generation (GEMINI_API_KEY)
  - from-dir:   Reuse pre-generated <state>.png/.webp files in --states-dir
  - custom:     Run --custom-cmd with {state}, {prompt}, {base}, {out}
  - procedural: Zero-API animated WebP micro-loops derived from --base
  - auto:       Uses codex (if logged in), else openai, else gemini, else procedural
"""

import argparse
import base64
import io
import json
import math
import os
import shlex
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path
from PIL import Image, ImageChops, ImageDraw, ImageEnhance

STATES = [
    ("idle", True, "calm friendly neutral portrait, subtle smile, centered"),
    ("thinking", True, "thoughtful pose looking slightly up, curious expression, subtle sparkle"),
    ("working", True, "focused energetic pose working intently, determined expression"),
    ("waiting_for_user", True, "attentive welcoming pose waiting for a reply, friendly eyes"),
    ("done", False, "happy celebratory pose, proud smile, bright cheerful mood"),
    ("error", False, "apologetic puzzled pose, slightly surprised, gentle blush"),
]

SIZE = 256
MAX_STATE_BYTES = 256 * 1024
MAX_ARCHIVE_BYTES = 1024 * 1024

FALLBACK_HTML = """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Bot Avatar</title>
  <style>
    :root { color-scheme: light dark; }
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; margin: 0; padding: 24px; display: flex; justify-content: center; align-items: center; min-height: 100vh; box-sizing: border-box; text-align: center; }
    img { width: 96px; height: 96px; border-radius: 48px; object-fit: cover; }
  </style>
</head>
<body>
  <main>
    <img src="./poster.png" alt="Bot avatar" />
    <p>Animated bot avatar pack (webxdc-native bot-avatar v1)</p>
  </main>
</body>
</html>
"""


def square_crop(img: Image.Image, size: int = SIZE) -> Image.Image:
    img = img.convert("RGBA")
    w, h = img.size
    side = min(w, h)
    left = (w - side) // 2
    top = (h - side) // 2
    return img.crop((left, top, left + side, top + side)).resize((size, size), Image.Resampling.LANCZOS)


def codex_is_authenticated() -> bool:
    codex_bin = os.path.expanduser("~/.local/bin/codex")
    if not os.path.isfile(codex_bin):
        codex_bin = "codex"
    try:
        res = subprocess.run([codex_bin, "login", "status"], capture_output=True, text=True, timeout=10)
        return res.returncode == 0
    except Exception:
        return False


def generate_codex_state(base_path: Path, prompt: str, out_path: Path) -> bool:
    codex_bin = os.path.expanduser("~/.local/bin/codex")
    if not os.path.isfile(codex_bin):
        codex_bin = "codex"
    work_prompt = (
        f"Use your image_generation tool to generate a single square PNG avatar image matching the reference "
        f"image attached, then save the generated PNG directly to {out_path}. "
        f"Description: {prompt}"
    )
    try:
        res = subprocess.run(
            [
                codex_bin,
                "exec",
                "--skip-git-repo-check",
                "--full-auto",
                "-i",
                str(base_path),
                work_prompt,
            ],
            capture_output=True,
            text=True,
            timeout=180,
        )
        return res.returncode == 0 and out_path.is_file() and out_path.stat().st_size > 100
    except Exception as exc:
        print(f"codex imagegen failed ({exc}), falling back", file=sys.stderr)
        return False


def resolve_openai_api_key() -> str | None:
    explicit = (os.environ.get("OPENAI_API_KEY") or "").strip()
    if explicit:
        return explicit
    provider = (os.environ.get("AI_PROVIDER") or "").strip().lower()
    base_url = (os.environ.get("AI_BASE_URL") or "").strip()
    generic = (os.environ.get("AI_API_KEY") or "").strip()
    if provider == "openai" and not base_url and generic:
        return generic
    return None


def generate_openai_state(base_path: Path, prompt: str, out_path: Path) -> bool:
    api_key = resolve_openai_api_key()
    if not api_key:
        return False
    model = os.environ.get("BOT_AVATAR_OPENAI_MODEL", "gpt-image-1")
    boundary = "----MinaiAvatarBoundary7MA4YWxkTrZu0gW"
    base_bytes = base_path.read_bytes()

    parts = []
    def add_field(name: str, value: str):
        parts.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n".encode())

    add_field("model", model)
    add_field("prompt", prompt)
    add_field("size", "1024x1024")
    add_field("quality", "low")
    parts.append(
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"{base_path.name}\"\r\nContent-Type: image/png\r\n\r\n".encode()
        + base_bytes
        + b"\r\n"
    )
    parts.append(f"--{boundary}--\r\n".encode())
    body = b"".join(parts)

    req = urllib.request.Request(
        "https://api.openai.com/v1/images/edits",
        data=body,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        item = payload["data"][0]
        if "b64_json" in item:
            out_path.write_bytes(base64.b64decode(item["b64_json"]))
            return True
        if "url" in item:
            with urllib.request.urlopen(item["url"], timeout=30) as img_resp:
                out_path.write_bytes(img_resp.read())
            return True
    except Exception as exc:
        print(f"openai edit failed ({exc}), falling back", file=sys.stderr)
    return False


def generate_gemini_state(base_path: Path, prompt: str, out_path: Path) -> bool:
    api_key = os.environ.get("GEMINI_API_KEY")
    if not api_key:
        return False
    model = os.environ.get("BOT_AVATAR_GEMINI_MODEL", "gemini-2.5-flash-image")
    b64_ref = base64.b64encode(base_path.read_bytes()).decode("ascii")
    payload = {
        "contents": [{
            "parts": [
                {"text": prompt},
                {"inline_data": {"mime_type": "image/png", "data": b64_ref}},
            ]
        }],
        "generationConfig": {"responseModalities": ["IMAGE"]},
    }
    req = urllib.request.Request(
        f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        for cand in data.get("candidates", []):
            for part in cand.get("content", {}).get("parts", []):
                inline = part.get("inlineData") or part.get("inline_data")
                if inline and inline.get("data"):
                    out_path.write_bytes(base64.b64decode(inline["data"]))
                    return True
    except Exception as exc:
        print(f"gemini image failed ({exc}), falling back", file=sys.stderr)
    return False


def build_animated_webp(img: Image.Image, state: str, out_path: Path) -> None:
    """Create a smooth 8-frame animated WebP loop tailored to the presence state."""
    base = square_crop(img, SIZE)
    frames = []
    durations = []
    n_frames = 8

    for i in range(n_frames):
        phase = (i / n_frames) * 2.0 * math.pi
        frame = base.copy()

        if state == "idle":
            scale = 1.0 + 0.015 * math.sin(phase)
            dy = int(round(1.5 * math.sin(phase)))
            angle = 0.0
            dur = 180
        elif state == "thinking":
            scale = 1.02 + 0.025 * math.sin(phase)
            dy = int(round(-3.0 * math.sin(phase)))
            angle = 3.2 * math.sin(phase)
            dur = 140
        elif state == "working":
            scale = 1.03 + 0.03 * abs(math.sin(phase))
            dy = int(round(-4.0 * abs(math.sin(phase))))
            angle = 2.0 * math.sin(phase * 2.0)
            dur = 110
        elif state == "waiting_for_user":
            scale = 1.02 + 0.02 * math.sin(phase)
            dy = int(round(-2.5 * math.sin(phase)))
            angle = 4.0 * math.sin(phase)
            dur = 150
        elif state == "done":
            # Quick celebratory pop then settle
            pop = math.sin((i / max(1, n_frames - 1)) * math.pi)
            scale = 1.0 + 0.09 * pop
            dy = int(round(-8.0 * pop))
            angle = 4.0 * math.sin(phase) * pop
            dur = 110
        else:  # error
            shake = math.sin(phase * 2.0) * (1.0 - i / n_frames)
            scale = 1.0
            dy = 0
            angle = 5.0 * shake
            dur = 95

        w = max(1, int(round(SIZE * scale)))
        scaled = frame.resize((w, w), Image.Resampling.LANCZOS)
        if abs(angle) > 0.05:
            scaled = scaled.rotate(angle, resample=Image.Resampling.BICUBIC, expand=False)

        canvas = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
        dx = 0
        if state == "error":
            dx = int(round(6.0 * math.sin(phase * 2.0) * (1.0 - i / n_frames)))
        ox = (SIZE - w) // 2 + dx
        oy = (SIZE - w) // 2 + dy
        canvas.paste(scaled, (ox, oy), scaled)

        # Subtle state badge accent in bottom-right so state transitions are unmistakable
        draw = ImageDraw.Draw(canvas)
        if state == "thinking":
            for dot_idx in range(3):
                alpha = int(120 + 135 * (0.5 + 0.5 * math.sin(phase - dot_idx * 1.1)))
                cx = 166 + dot_idx * 18
                cy = 208 - int(3 * math.sin(phase - dot_idx * 1.1))
                draw.ellipse((cx - 6, cy - 6, cx + 6, cy + 6), fill=(168, 85, 247, alpha))
        elif state == "working":
            alpha = int(140 + 115 * (0.5 + 0.5 * math.sin(phase * 2)))
            draw.ellipse((194, 194, 226, 226), fill=(59, 130, 246, alpha))
            draw.ellipse((202, 202, 218, 218), fill=(255, 255, 255, 230))
        elif state == "waiting_for_user":
            alpha = int(150 + 105 * (0.5 + 0.5 * math.sin(phase)))
            draw.ellipse((194, 194, 226, 226), fill=(249, 115, 22, alpha))
        elif state == "done":
            draw.ellipse((192, 192, 228, 228), fill=(34, 197, 94, 240))
            draw.line([(201, 210), (208, 217), (220, 203)], fill=(255, 255, 255, 255), width=4)
        elif state == "error":
            draw.ellipse((192, 192, 228, 228), fill=(239, 68, 68, 240))
            draw.line([(202, 202), (218, 218)], fill=(255, 255, 255, 255), width=4)
            draw.line([(218, 202), (202, 218)], fill=(255, 255, 255, 255), width=4)

        if state == "working":
            canvas = ImageEnhance.Brightness(canvas).enhance(1.0 + 0.04 * math.sin(phase))

        frames.append(canvas)
        durations.append(dur)

    for quality in (80, 68, 55, 42):
        buf = io.BytesIO()
        frames[0].save(
            buf,
            format="WEBP",
            save_all=True,
            append_images=frames[1:],
            duration=durations,
            loop=0 if state not in ("done", "error") else 1,
            quality=quality,
            method=4,
        )
        if buf.tell() <= MAX_STATE_BYTES:
            out_path.write_bytes(buf.getvalue())
            return

    raise RuntimeError(f"State {state} animated WebP exceeded 256 KB")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True, help="Path to base avatar image (PNG/JPG/WebP)")
    parser.add_argument("--out", required=True, help="Output .avatar.xdc path")
    parser.add_argument(
        "--provider",
        default="auto",
        choices=["auto", "codex", "openai", "gemini", "from-dir", "custom", "procedural"],
    )
    parser.add_argument("--states-dir", default=None, help="Directory with pre-generated <state>.png/.webp files")
    parser.add_argument("--custom-cmd", default=None, help="Custom shell command template with {state} {prompt} {base} {out}")
    parser.add_argument("--character", default="same character and art style as the reference avatar")
    parser.add_argument("--rev", type=int, default=1)
    args = parser.parse_args()

    base_path = Path(args.base).resolve()
    if not base_path.is_file():
        raise SystemExit(f"Base image not found: {base_path}")

    provider = args.provider
    if provider == "auto":
        if codex_is_authenticated():
            provider = "codex"
        elif resolve_openai_api_key():
            provider = "openai"
        elif os.environ.get("GEMINI_API_KEY"):
            provider = "gemini"
        else:
            provider = "procedural"

    with tempfile.TemporaryDirectory(prefix="bot-avatar-build-") as tmp:
        tmp_dir = Path(tmp)
        base_img = square_crop(Image.open(base_path), 512)
        base_png = tmp_dir / "base.png"
        base_img.save(base_png, format="PNG")

        poster_path = tmp_dir / "poster.png"
        square_crop(base_img, SIZE).save(poster_path, format="PNG", optimize=True)

        states_manifest = {}
        files_to_pack = [
            ("manifest.toml", b'name = "Bot Avatar"\ndescription = "Animated bot avatar pack (webxdc-native bot-avatar v1)"\n'),
            ("index.html", FALLBACK_HTML.encode("utf-8")),
            ("native.json", json.dumps({"schema": 1, "type": "bot-avatar", "version": 1}).encode("utf-8")),
            ("poster.png", poster_path.read_bytes()),
        ]

        for state, loop, cue in STATES:
            prompt = (
                f"Avatar icon of the exact {args.character}, matching the reference image's face, colors, and style. "
                f"Pose and expression: {cue}. Clean circular-friendly framing, no text, no watermark."
            )
            state_img = base_img
            generated_path = tmp_dir / f"{state}_raw.png"

            if provider == "from-dir" and args.states_dir:
                for ext in (".webp", ".png", ".jpg", ".jpeg"):
                    cand = Path(args.states_dir) / f"{state}{ext}"
                    if cand.is_file():
                        state_img = Image.open(cand)
                        break
            elif provider == "codex" and state != "idle":
                if generate_codex_state(base_png, prompt, generated_path):
                    state_img = Image.open(generated_path)
            elif provider == "openai" and state != "idle":
                if generate_openai_state(base_png, prompt, generated_path):
                    state_img = Image.open(generated_path)
            elif provider == "gemini" and state != "idle":
                if generate_gemini_state(base_png, prompt, generated_path):
                    state_img = Image.open(generated_path)
            elif provider == "custom" and args.custom_cmd and state != "idle":
                cmd = args.custom_cmd.format(
                    state=shlex.quote(state),
                    prompt=shlex.quote(prompt),
                    base=shlex.quote(str(base_png)),
                    out=shlex.quote(str(generated_path)),
                )
                if subprocess.run(cmd, shell=True).returncode == 0 and generated_path.is_file():
                    state_img = Image.open(generated_path)

            webp_name = f"{state}.webp"
            webp_path = tmp_dir / webp_name
            build_animated_webp(state_img, state, webp_path)
            files_to_pack.append((webp_name, webp_path.read_bytes()))
            states_manifest[state] = {"file": webp_name, "loop": loop}

        avatar_json = json.dumps(
            {"v": 1, "rev": args.rev, "poster": "poster.png", "states": states_manifest},
            indent=2,
        ).encode("utf-8")
        files_to_pack.append(("avatar.json", avatar_json))

        total_uncompressed = sum(len(data) for _, data in files_to_pack)
        if total_uncompressed > MAX_ARCHIVE_BYTES:
            raise SystemExit(f"Archive uncompressed size {total_uncompressed} exceeds 1 MB limit")

        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for name, data in files_to_pack:
                zf.writestr(name, data)

        print(json.dumps({
            "out": str(out_path),
            "provider": provider,
            "rev": args.rev,
            "states": list(states_manifest.keys()),
            "bytes": out_path.stat().st_size,
            "uncompressedBytes": total_uncompressed,
        }))


if __name__ == "__main__":
    main()
