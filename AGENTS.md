# Agent Guidelines for minai

## Approvals and friction
- Keep approval prompts (`risk: "confirm"`) to the minimum needed to avoid friction in interactive chat.
- Reserve approvals for destructive, irreversible, external side-effect, or security-critical actions (e.g. modifying rules/permissions, configuring MCP servers, sending external actions).
- Reversible, low-risk interactive changes requested by the owner (such as renaming the bot via `set_bot_name` or switching models) should run directly (`risk: "read"`) without an approval card, while still staying blocked for background routines/automation.

## Delta Chat profile persistence
- `ensureDeltaChatAccount` in `src/deltachat.ts` must never overwrite an existing non-empty Delta Chat `displayname` or `selfavatar` on startup/restart (for either configured or unconfigured accounts). `DC_BOT_NAME` is only an initial seed when no display name is set yet.
- Any runtime rename (`set_bot_name`) must persist to Delta Chat `displayname`, update the live bot name in memory, and refresh open `bot-config` card titles so the name stays consistent immediately and across restarts/deploys.

## `agent-chat-controls` + `webxdc-native` ecosystem parity
- `minai` consumes `agent-chat-controls` (transport-agnostic primitives) and `webxdc-native` (WebXDC transport binding + canonical `.xdc` packs), both pinned by git tag. Do not re-introduce a `vendor/` tree.
- Whenever you change protocol or binding behavior, bump the git tags in `minai` and `/Volumes/development/projects/webxdc-native-bridge`, and run `./scripts/deploy-vm.sh --install` on the next VM deploy so `node_modules` updates.
- **Bundle opening WebXDC status updates in a single email:** any `.xdc` card that requires an opening snapshot (`seq: 1`, such as `ask`, `secret`, `form`, `bot-config`, `assistant-task`, or any future interactive card) MUST be sent via `sendBundledWebxdcCard` (`miscSetDraft` -> `getDraft` -> `sendWebxdcStatusUpdate` on `draft.id` -> `miscSendDraft`, serialized per `chatId`). Never call `sendMsg` followed by `sendWebxdcStatusUpdate` for the opening snapshot — that sends two separate emails and causes clients to flash the raw `.xdc` attachment before `seq: 1` arrives.

## Live deployment (Lima VM `minai`)
- The live bot runs inside the `minai` Lima VM at `/home/marc.guest/minai` under `systemctl --user` (`minai.service`), not directly from this git checkout. Committing and pushing to `origin/main` does not update the running bot.
- Whenever you fix a bug or change bot behavior in this repo, always treat deploying to the `minai` Lima VM and restarting `minai.service` as an explicit pending step in the final report (and ask Marc for confirmation before deploying/restarting unless he already approved it).
- **Always deploy via `./scripts/deploy-vm.sh`** (never ad-hoc `tar`, `cp`, or `scp`). The script enforces a clean git tree, runs `typecheck` + `test`, syncs code directories cleanly with `--delete` (preventing macOS `._*` AppleDouble files and orphaned `*.orig` files without touching `data/`, `.env`, or `node_modules/`), writes `/home/marc.guest/minai/.deployed-commit`, and restarts + verifies `minai.service`.
- **Workspace rules vs immutable system rules:** `src/modules/identity.ts` loads `templates/RULES.md` as immutable `system-rules` (updated on deploy) and loads `data/workspace/RULES.md` as subordinate `owner-rules` (preserved across deploys). `ensureWorkspaceSeeded` never overwrites existing files in `/home/marc.guest/minai/data/workspace/` (`RULES.md`, `SOUL.md`, `MEMORY.md`, `STYLE.md`).

## Git and parallel-thread hygiene
- Multiple agent threads may work on `minai` concurrently. Never run `git add -A` on a shared `main` checkout without checking `git status` first; stage only the files you intentionally changed, or use an isolated git worktree for parallel tasks so commits and deploys never mix unrelated work.
