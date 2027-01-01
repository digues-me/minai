---
name: bot-avatar
description: Design, animate, preview, and publish minimalist flat-geometric animated bot avatars (Grok-Bot style) directly inside Minai as webxdc-native bot-avatar v1 (.avatar.xdc) packs. Use whenever the owner asks to create, restyle, preview, or replace the bot's avatar.
---

# Bot Avatar Skill (Self-Contained Minai Generator)

Generate and publish crisp, flat-geometric animated bot avatars (`webxdc-native` `bot-avatar` v1) directly from this bot's own workspace — zero external repos, zero `ffmpeg`, zero GPU required.

## Quick Start (Built-In Shapes)

Run the bundled generator inside your workspace (`skills/bot-avatar/generate.py`) with `uv run`:

```bash
uv run skills/bot-avatar/generate.py \
  --shape fox \
  --color "#E85D35" \
  --auto-rev-from ../bot-avatar.avatar.xdc \
  --out /tmp/my-bot.avatar.xdc \
  --preview /tmp/my-bot-preview.png
```

- **Built-in `--shape` options:** `wolf` (`#7C8492`), `fox` (`#E85D35`), `orb` (`#1D6BFF`), `squircle` (`#10B981`), `pill` (`#7C3AED`), `hex` (`#F59E0B`).
- **Any custom color:** pass `--color "#HEX"` (keep mid-tone contrast `>= 3.4:1` on both `#FFFFFF` and `#000000`).
- **Automatic `rev` bump:** `--auto-rev-from ../bot-avatar.avatar.xdc` (or `--rev N`) ensures `rev` is strictly higher than the previously published pack so Digues clients accept the update immediately.

## Workflow With the Owner

1. **Generate + preview first:** run `generate.py` with `--preview /tmp/avatar-preview.png` (shows 176 px & 44 px on Light, Dark, and OLED backgrounds plus all 6 animated state key poses).
2. **Send the preview image to the owner in chat** so they can confirm the shape and colors.
3. **Publish directly from the bot:** once approved, call `set_bot_avatar_pack` with `filePath: "/tmp/my-bot.avatar.xdc"`. Minai validates the archive, publishes it silently to the chat, and syncs Delta Chat `selfavatar` from `flat.png` automatically.

## Designing a Brand-New Custom Animal or Character

To invent a new character (e.g., rabbit, goat, owl, cat, robot):

1. Copy `skills/bot-avatar/generate.py` to `/tmp/custom_avatar.py` and keep the exact `pose(s, f)` keyframe engine and packaging logic intact.
2. Follow the **3-color flat geometric rules**:
   - **Maximum 3 flat solid colors** (no 3D shading, no gradients, no drop shadows).
   - **Separate layered polygons** (`_rounded_poly` for head, articulated left/right ears, inner ears, nose/muzzle, and white vertical capsule eyes) — never one melted blob.
   - **Light + Dark + OLED contrast:** if the face has white cheeks or chin, inset them inside a thin colored rim so the silhouette never disappears on `#FFFFFF`; never place dark `#161920` tips on outer silhouette edges (like ear tips) or they will look chopped off in Dark/OLED Mode.
   - **Zero-cut transitions:** keep frame `0` and frame `31` strictly equal to neutral (`assert frames[0].tobytes() == frames[-1].tobytes() == neutral_144`).
3. Keep the technical limits: `144×144` px, `32` frames/state lossless WebP (`15.19 MiB < 16 MiB` Digues RAM limit, total archive `< 1 MB`), `manifest.toml` `name = "Bot Avatar"`, `presentation: "floating"`.
