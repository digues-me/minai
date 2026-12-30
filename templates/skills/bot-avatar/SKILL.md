---
name: bot-avatar
description: Generate and publish a transparent animated webxdc-native bot-avatar v1 (.avatar.xdc) pack using webxdc-native/tools/bot-avatar/build-bot-avatar.py (recommended: Bold 2D Comic + LTX-2.3/Veo -> < 1 MB 192px animated WebP)
---

# bot-avatar generator

Use this skill whenever the owner asks to create, regenerate, or animate the bot's avatar across the 6 `presence` states (`idle`, `thinking`, `working`, `waiting_for_user`, `done`, `error`; Digues maps `searching` to `thinking`).

## Recommended recipe: Bold 2D Comic + Animated WebP (`< 1 MB`)

Produces 6 full 4-second expressive loops in **~950 KB total** (single `.webp` format across iOS, macOS, Android, and Web — no `AVPlayer`, no dual codecs, zero Dark Mode halos).

1. **Base portrait** (1:1 bust on flat `#F2F4F7` studio backdrop, no frame/ring):
   - Use **Nano Banana**, **OpenAI `gpt-image`**, or **Gemini image models**.
   - Prefer **bold closed dark comic ink outlines + flat cel-shading** with a clean silhouette that reads clearly at 44pt (chat list) and 74pt (chat header).
2. **State clips** (`Start Frame == End Frame == base portrait`, 4.0s):
   - **Local / $0 (on `mac-studio`):** **LTX-2.3 distilled** (`512x512`, `97` frames at 24fps, `--image == --end-image`).
   - **Cloud alternatives:** **Google `Veo 3.1`** (first+last frame), **Google Flow `Omni 1.2 Flash`**, or **Kling** (start+end frame).
   - **Prompting rules:**
     - Always lock the camera (`locked stationary camera at exact fixed framing, constant character size with zero zoom`).
     - Pure facial, eye, eyebrow, ear, and head-tilt acting only.
     - **Never write "hands", "paws", or "arms" even negatively** in diffusion prompts (negated nouns often trigger hallucinated hands).
3. **Pack with exterior flood-fill matting (`--format webp --matte flood`):**
   - Exterior flood-fill cannot cross a closed comic outline, so white shirt collars stay 100% opaque (Apple Vision neural matting can punch holes in white shirts against `#F2F4F7`), and largest-connected-component filtering strips 100% of stray floating specks.
   ```bash
   uv run /Volumes/development/projects/webxdc-native/tools/bot-avatar/build-bot-avatar.py \
     --from-videos ./raw-clips \
     --out /tmp/bot-avatar-rev1.avatar.xdc \
     --name "Bot Avatar" \
     --rev 1 \
     --presentation circle \
     --format webp \
     --matte flood \
     --size 160 \
     --flat-bg "#1B4332"
   ```
   - Keep `--name "Bot Avatar"` so Digues's Notification Service Extension silences pre-messages (> 140 KB) on mobile.
   - Keeping 6-state WebP packs at `160x160` and `24` frames (`~6 fps`, 4.0 s) stays safely under both the `1 MB` archive cap and Digues's `16 MiB` decoded-frame RAM cap (`~14.2 MiB`), with `poster.png` + `flat.png` for universal `selfavatar` sync.
4. **QA & publish:**
   - Inspect all 24 frames per state on a dark background (`#14171C`) to catch zoom, collar/shirt flickers, or stray specks before shipping.
   - Increment `--rev` strictly above the chat's current `rev` (`avatarRevByChat`), then publish with `set_bot_avatar_pack` (`filePath: "/tmp/bot-avatar-rev1.avatar.xdc"`). Publishing automatically syncs Delta Chat `selfavatar` from `flat.webp`/`flat.png` when present (otherwise `poster`).

## Optional 3D/Pixar path (Alpha Video, ~4–7.5 MB)

For 3D/fuzzy-fur characters without closed comic outlines, use `--format video --matte vision --size 384` (requires macOS Apple Vision) and optionally `--include-webm` for Android/Web fallback. Run `build-bot-avatar.py --recommendations` for the full checklist.
