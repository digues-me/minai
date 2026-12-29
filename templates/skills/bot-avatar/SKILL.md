---
name: bot-avatar
description: Generate and publish a transparent animated webxdc-native bot-avatar v1 (.avatar.xdc) pack using the shared model-agnostic builder in webxdc-native/tools/bot-avatar/build-bot-avatar.py
---

# bot-avatar generator

Use this skill whenever the owner asks to create, regenerate, or animate the bot's avatar with transparent alpha-video states (`idle`, `thinking`, `working`, `waiting_for_user`, `done`, `error`; Digues falls back `searching` to `thinking`).

## Model recommendations (model-agnostic)

1. **Base portrait** (1:1 floating bust on clean `#F2F4F7` studio backdrop, no hands, no frame/ring):
   - Recommended: **Google Flow (Nano Banana)** or **OpenAI `gpt-image`** (high quality)
   - Alternatives: Gemini image models, Recraft/Ideogram, local FLUX/Qwen-Image
2. **State clips** (`Start Frame == End Frame == base portrait`, pure facial/head/ear acting, no floating props):
   - Recommended: **Google Flow `Omni 1.2 Flash`**
   - Alternatives: **Google `Veo 3.1`** (first+last frame), **Kling** (start+end frame), or local **Wan 2.2**

## Steps

1. Run `uv run /path/to/webxdc-native/tools/bot-avatar/build-bot-avatar.py --recommendations` for the full prompting and acting checklist.
2. Save the 6 intact `Start == End` videos (`idle.mp4`, `thinking.mp4`, `working.mp4`, `waiting_for_user.mp4`, `done.mp4`, `error.mp4`) in a folder and pack them with neural matting + `flat.png`:
   ```bash
   uv run /path/to/webxdc-native/tools/bot-avatar/build-bot-avatar.py \
     --from-videos ./raw-clips \
     --out /tmp/bot-avatar-rev1.avatar.xdc \
     --name "My Bot" \
     --rev 1 \
     --flat-bg "#1B4332"
   ```
   - Increment `--rev` only when the clips actually change (a video pack is ~3.7–7.5 MB per `rev`).
3. Publish the resulting `.avatar.xdc` with `set_bot_avatar_pack` (`filePath: "/tmp/bot-avatar-rev1.avatar.xdc"`). Publishing automatically syncs Delta Chat `selfavatar` from `flat.png` when present (otherwise `poster.png`).
