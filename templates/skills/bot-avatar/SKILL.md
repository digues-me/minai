---
name: bot-avatar
description: Generate and publish an animated webxdc-native bot-avatar v1 (.avatar.xdc) pack with distinct animated WebP loops for idle, thinking, working, waiting_for_user, done, and error using any image provider (Codex, OpenAI, Gemini, custom, or procedural fallback)
---

# bot-avatar generator

Use this skill whenever the owner asks you to create, regenerate, or animate your avatar with different states (`idle`, `thinking`, `working`, `waiting_for_user`, `done`, `error`; Digues automatically falls back `searching` to `thinking`).

## Rules

- Stock `minai` does not include a shell tool. If you have a shell tool enabled (for example in a custom deployment), you can run `scripts/build-bot-avatar.py` directly; otherwise give the owner the command below to run locally and then publish the resulting `.avatar.xdc` path with `set_bot_avatar_pack`.
- Use `--provider auto`: it selects providers in order — `codex` (when `codex` is on `PATH` and `codex login status` succeeds), then `openai` (`OPENAI_API_KEY`), then `gemini` (`GEMINI_API_KEY`), and finally `procedural` animated WebP loops derived from the bot's current avatar image.
- Do not install `codex` into `/tmp`. If `codex` is installed but not logged in and the owner asks to sign in, run `codex login --device-auth` (never plain `codex login`, which binds `localhost`) and send the printed verification URL and one-time code to the owner.

## Steps

1. Pick the base avatar image:
   - Prefer the bot's current profile image (or a user-attached image if they just sent one), falling back to `assets/minai.png`.
2. Choose the next revision number (`--rev`): increment from any previous pack revision (default `1`, or `2`, `3`, ... on updates so Digues replaces the previous pack).
3. Run the provider-agnostic builder with `uv` (or ask the owner to run it if no shell tool is available):
   ```bash
   uv run -q --with pillow python scripts/build-bot-avatar.py \
     --base <path-to-base-avatar> \
     --out /tmp/bot-avatar-rev1.avatar.xdc \
     --provider auto \
     --rev 1 \
     --character "<short description of the bot's character>"
   ```
   - If you already generated custom images for each state (for example via another tool or browser), save them in a directory as `idle.png`, `thinking.png`, `working.png`, `waiting_for_user.png`, `done.png`, `error.png` and pass `--provider from-dir --states-dir <dir>`.
   - You can also pass `--provider custom --custom-cmd '...'` for any external image generator.
4. Publish the resulting `.avatar.xdc` to the chat by calling `set_bot_avatar_pack` with `filePath: "/tmp/bot-avatar-rev1.avatar.xdc"` (requires owner approval under the `confirm` policy). Publishing also attempts to sync Delta Chat's `selfavatar` from the pack's `poster`.
5. Reply briefly confirming the animated avatar pack is active (mention which provider was used).
