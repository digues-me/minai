---
name: bot-avatar
description: Design, animate, preview, and publish minimalist flat-geometric animated bot avatars (Grok-Bot style) directly inside Minai as 60 fps vector Lottie (.tgs) webxdc-native bot-avatar v1 (.avatar.xdc) packs. Use whenever the owner asks to create, restyle, preview, or replace the bot's avatar.
---

# Bot Avatar Skill (Self-Contained Minai 60 fps Lottie Generator)

Generate and publish crisp, **60 fps vector Lottie (`.tgs`)** flat-geometric animated bot avatars (`webxdc-native` `bot-avatar` v1) directly from this bot's own workspace — zero external repos, zero `ffmpeg`, zero GPU required.

## Quick Start (Built-In Shapes — 60 fps `.tgs` Default)

Run the bundled generator inside your workspace (`skills/bot-avatar/generate.py`) with `uv run`:

```bash
uv run skills/bot-avatar/generate.py \
  --shape wolf \
  --color "#7C8492" \
  --auto-rev-from ../bot-avatar.avatar.xdc \
  --out /tmp/my-bot.avatar.xdc \
  --preview /tmp/my-bot-preview.png
```

- **Default format:** `--mode lottie` — native **60 fps** ThorVG-safe `.tgs` vector packs (`~45–70 KB` total, `< 5 KB`/state, crisp at any Retina scale, zero decoded-frame RAM bloat).
- **Built-in `--shape` options (all support 60 fps `.tgs`):** `wolf` (`#7C8492`), `goat` (`#6B7B8C`), `fox` (`#E85D35`), `rabbit` (`#8B7AA8`), `orb` (`#1D6BFF`), `squircle` (`#10B981`), `pill` (`#7C3AED`), `hex` (`#F59E0B`).
- **Any custom color:** pass `--color "#HEX"` (keep mid-tone contrast `>= 3.4:1` on both `#FFFFFF` and `#000000`).
- **Automatic `rev` bump:** `--auto-rev-from ../bot-avatar.avatar.xdc` (or `--rev N`) ensures `rev` is strictly higher than the previously published pack so Digues clients accept the update immediately.
- **WebP fallback (`--mode webp`):** only use animated WebP for raster or illustrated art that cannot be expressed as flat-geometric vectors. WebP is capped at `<= 32` frames/state and `16 MiB` decoded RGBA RAM (`15–25 fps` max).

## Workflow With the Owner

1. **Generate + preview first:** run `generate.py` with `--preview /tmp/avatar-preview.png` (shows 176 px & 44 px on Light, Dark, and OLED backgrounds plus all 6 animated state key poses).
2. **Send the preview image to the owner in chat** so they can confirm the shape and colors.
3. **Publish directly from the bot:** once approved, call `set_bot_avatar_pack` with `filePath: "/tmp/my-bot.avatar.xdc"`. Minai validates the archive, publishes it silently to the chat, and syncs Delta Chat `selfavatar` from `flat.png` automatically.

## Designing a Brand-New Custom Animal or Character

To invent a new character (e.g., owl, cat, bear, robot):

1. Copy `skills/bot-avatar/generate.py` to `/tmp/custom_avatar.py` and keep the `pose(s, f)` choreography, `_rounded_poly_to_lottie_path` bezier converter, `_lottie_prop` C1-continuous keyframe engine, and packaging logic intact.
2. Follow the **3-color flat geometric rules**:
   - **Maximum 3 flat solid colors** (no 3D shading, no gradients, no drop shadows).
   - **Separate parented vector layers** (head silhouette, independent pivoting left/right ears, inner ears, horns/accessories, nose/muzzle, and white vertical capsule eyes with happy `^ ^` arches) — never one melted blob.
   - **Light + Dark + OLED contrast:** if the face has white cheeks or chin, inset them inside a thin colored rim so the silhouette never disappears on `#FFFFFF`; never place dark `#161920` tips on outer silhouette edges (like ear tips) or they will look chopped off in Dark/OLED Mode.
3. Follow **ThorVG-safe Lottie & loop-seam hygiene**:
   - **ThorVG-safe primitives only:** standard shape layers (`ty: 4`), layer parenting (`parent`), transforms (`p`, `r`, `s`, `a`, `o`), solid fills (`fl`), strokes (`st` with `lc: 2, lj: 2`), rounded rects (`rc`), and cubic-bezier paths (`sh`). No expressions, no effects/masks/mattes, no external URLs (`assets: []`).
   - **No stop-go tangents:** never attach ease-in-out `[0.42, 0] / [0.58, 1]` handles between uniform time samples; keep sparse semantic keyframes or monotone C1 Hermite tangents (`_lottie_prop`).
   - **No duplicate neutral seam frame:** in Lottie, `ip = 0, op = N` with the keyframe at `t = N` matching `t = 0` so frame `N - 1` smoothly wraps into frame `0`. In WebP fallback, sample `loop: true` states at `t = idx / frames` (NOT `idx / (frames - 1)`), and `loop: false` states (`done`, `error`) at `t = idx / (frames - 1)`.
   - Keep `manifest.toml` `name = "Bot Avatar"`, `presentation: "floating"`, each `.tgs <= 256 KB`, and total archive `<= 1 MiB` both compressed and uncompressed (inflated).
   - **Verify rendered `.tgs` parity:** before publishing a custom character, render frames directly from the generated `.tgs` files (e.g. with `rlottie-python`) to confirm the vector rig matches `poster.png` with no bezier, parenting, or easing glitches.
