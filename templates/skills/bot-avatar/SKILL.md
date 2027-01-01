---
name: bot-avatar
description: Design, animate, preview, validate, and publish minimalist flat-geometric animated bot avatars (Grok-Bot style) as webxdc-native bot-avatar v1 (.avatar.xdc) packs, plus static PNGs and 60 fps Lottie (.tgs). Use whenever the owner asks to create, restyle, animate, preview, or replace the bot's avatar.
---

# Bot Avatar Skill (`webxdc-native` `bot-avatar` v1)

End-to-end playbook for creating crisp, expressive, flat-geometric animated bot avatars (inspired by Grok Bots) and publishing them directly inside Minai via `set_bot_avatar_pack`.

---

## 1. Visual Design Principles (What Actually Works)

1. **Flat solid vector aesthetic — zero 3D shading:**
   - Use pure flat solid colors (no 3D glossy highlights, no gradients, no drop shadows, no muddy outlines).
   - Keep to **2–3 colors maximum** (e.g., for a wolf: neutral mid-gray `#7C8492` + black `#161920` inner ears & nose + pure white `#FFFFFF` capsule eyes).
2. **Separate layered geometric pieces (never one melted blob):**
   - Construct animals/characters from distinct rounded polygons (head silhouette, articulated left/right ears with inner-ear triangles, nose/muzzle, expressive capsule eyes).
   - Separate pieces stay crisp at 44 px and let ears, head, nose, and eyes animate independently.
3. **Cross-theme contrast (Light, Dark, and OLED):**
   - Pick a mid-tone base color with **>= 3.4:1 contrast** against `#FFFFFF`, `#F2F4F7`, `#14171C`, and `#000000` (avoid overly pale grays like `#A2AAB6`, which wash out on white and lose contrast behind white eyes).
   - Always inspect the character at **both 200 px and 44 px** on `#FFFFFF`, `#14171C`, and `#000000` before animating.
4. **Optional concept step for new animals/characters:**
   - When inventing a new animal (fox, rabbit, goat, owl, cat, etc.), optionally generate a quick 2×2 flat geometric concept sheet with an image model to lock proportions and piece separation, then reconstruct the winner as clean Python vector polygons (Pillow + NumPy) for 100% deterministic, flicker-free animation and instant color swaps.

---

## 2. Expressive Animation & Seamless Transition Rules

Every pack defines **6 states** (`idle`, `thinking`, `working`, `waiting_for_user`, `done`, `error`; Digues maps `searching` -> `thinking`):

- **Use keyframed smoothstep poses (not plain sine waves):** build piecewise eased keyframes (`k(*pairs)` from frame `0` to frame `31`) with anticipation, held key poses, squash-and-stretch, articulated independent ears, and subtle face/nose parallax.
- **Give each state a distinct, comical personality:**
  - `idle` (`loop: true`): subtle breathing, playful single-ear flick, quick side glance, natural blink.
  - `thinking` (`loop: true`): comical head tilt, asymmetric ears (one perked, one drooped), skeptical asymmetric eye squint, upward gaze scan.
  - `working` (`loop: true`): rhythmic focused bounce, alert ears, brisk left-right eye scan.
  - `waiting_for_user` (`loop: true`): curious opposite head tilt, widened eager eyes, friendly double nod.
  - `done` (`loop: false`): anticipation crouch -> joyful springy hop with happy `^ ^` arched eyes -> double rebound settle.
  - `error` (`loop: false`): startled pop -> comical head shake with flattened ears & tense slanted eyes -> settle.
- **Zero-cut transition invariant:** EVERY state MUST begin on frame `0` and end on frame `N-1` in the **exact neutral pose**. Assert this programmatically after rendering (`frames[0].tobytes() == frames[-1].tobytes() == neutral.tobytes()`).

---

## 3. Technical Format & Limits (`webxdc-native` `bot-avatar` v1)

### Recommended path: Lossless Flat-Vector Animated WebP (`~320 KB`)
- **Canvas & frames:** `144×144` px, **32 frames/state** @ ~15 fps (`duration=[67, 66, 67]*10 + [67, 66]`), `lossless=True`.
- **Why this exact sweet spot:**
  - Flat solid polygons compress to **~300–450 KB total** losslessly (well under the `1 MB` archive cap, zero compression artifacts).
  - Decoded RGBA RAM stays under Digues's `16 MiB` limit: `6 × 32 × 144 × 144 × 4 = 15.19 MiB`.
  - Works identically across iOS, macOS, Android, and Web without video codecs.
- **Required `.avatar.xdc` (ZIP) entries:**
  - `manifest.toml` — MUST be `name = "Bot Avatar"` so Digues's Notification Service Extension treats the pack as silent.
  - `native.json` — `{"schema": 1, "type": "bot-avatar", "version": 1}`
  - `avatar.json` — `v: 1`, strictly increasing integer `rev` (> previous `rev`), `presentation: "floating"`, `poster: "poster.png"`, `flat: "flat.png"`, and `states` (`idle`, `thinking`, `working`, `waiting_for_user` with `loop: true`; `done`, `error` with `loop: false`).
  - `index.html` — standard fallback viewer from `webxdc-native/reference/bot-avatar/v1/index.html`.
  - `poster.png` — `512×512` transparent neutral portrait (`<= 512 KB`).
  - `flat.png` — `512×512` neutral portrait on a dark `#14171C` backdrop (`<= 512 KB`, synced automatically to Delta Chat `selfavatar`).

### Shared generator CLI (when `webxdc-native` is available)
```sh
GEN=/Volumes/development/projects/webxdc-native/tools/bot-avatar/generate-bot-avatar.py

# Flat geometric animated WebP pack (default: --style flat)
uv run "$GEN" --shape wolf --color "#7C8492" --flat-bg "#14171C" \
  --mode webp --presentation floating --size 144 --frames 32 --rev 12 \
  --out /tmp/bot-avatar/bot.avatar.xdc

# 60 fps vector Lottie (.tgs) pack (~138 KB)
uv run "$GEN" --shape orb --preset grok-blue --mode lottie --rev 12 \
  --out /tmp/bot-avatar/bot-lottie.avatar.xdc

# High-res static PNGs only (poster.png + flat.png at 512x512)
uv run "$GEN" --shape wolf --color "#7C8492" --mode static \
  --out /tmp/bot-avatar/static
```
Supported `--shape` values: `orb`, `squircle`, `pill`, `drop`, `hex`, `cloud` (all modes: `webp`, `lottie`, `static`) and `wolf`, `fox`, `rabbit`, `goat` (`webp` and `static`).
(For illustrated / video-model characters, `webxdc-native/tools/bot-avatar/build-bot-avatar.py` remains available.)

---

## 4. QA & Owner Approval Before Publishing

1. **Static contrast check:** render `200 px` and `44 px` on `#FFFFFF`, `#14171C`, and `#000000`.
2. **Real-frame video preview:** render a 30 fps H.264 (`yuv420p`, `+faststart`) side-by-side Light/Dark preview MP4 cycling all 6 states with ~0.45 s neutral pauses between states (draw state labels with Pillow, not `ffmpeg drawtext`), and send it to the owner for approval.
3. **Validate archive:** verify `< 1 MB`, `<= 32` frames/state, `rev > current_rev`, and `validateBotAvatarXdcFile` (`ok: true`) when `webxdc-native` is present:
   ```sh
   cd /Volumes/development/projects/webxdc-native && node --input-type=module -e '
   import { validateBotAvatarXdcFile } from "./dist-ts/index.js";
   const res = validateBotAvatarXdcFile("/tmp/bot-avatar/bot.avatar.xdc");
   if (!res.ok) { console.error(res); process.exit(1); }
   console.log({ ok: res.ok, rev: res.pack.rev, presentation: res.pack.presentation, states: res.pack.stateCount });
   '
   ```

---

## 5. Publishing Inside Minai

- **From inside a running Minai bot (preferred for any user):**
  1. Ensure `rev` is strictly greater than the previously published `rev` (check current `BOT_AVATAR_PACK` or `data/bot-avatar.avatar.xdc` with `unzip -p <pack> avatar.json`).
  2. Call the `set_bot_avatar_pack` tool with `filePath` pointing to the validated `.avatar.xdc`. Minai validates the pack, publishes it silently to the chat, and syncs Delta Chat `selfavatar` from `flat.png`.
- **On a Minai VM directly (requires owner confirmation):**
  1. Copy the `.avatar.xdc` to `/home/marc.guest/minai/assets/<name>.avatar.xdc`.
  2. Update `BOT_AVATAR_PACK` in `/home/marc.guest/minai/.env`.
  3. Restart `minai.service` (`systemctl --user restart minai.service`) and confirm `[bot-avatar] auto-published rev <N>` in `journalctl --user -u minai.service`.
