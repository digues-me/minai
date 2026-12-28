# Agent Guidelines for minai

## Approvals and friction
- Keep approval prompts (`risk: "confirm"`) to the minimum needed to avoid friction in interactive chat.
- Reserve approvals for destructive, irreversible, external side-effect, or security-critical actions (e.g. modifying rules/permissions, configuring MCP servers, sending external actions).
- Reversible, low-risk interactive changes requested by the owner (such as renaming the bot via `set_bot_name` or switching models) should run directly (`risk: "read"`) without an approval card, while still staying blocked for background routines/automation.

## Delta Chat profile persistence
- `ensureDeltaChatAccount` in `src/deltachat.ts` must never overwrite an existing non-empty Delta Chat `displayname` or `selfavatar` on startup/restart (for either configured or unconfigured accounts). `DC_BOT_NAME` is only an initial seed when no display name is set yet.
- Any runtime rename (`set_bot_name`) must persist to Delta Chat `displayname`, update the live bot name in memory, and refresh open `bot-config` card titles so the name stays consistent immediately and across restarts/deploys.

## `webxdc-native` ecosystem parity
- Whenever you add or update `webxdc-native` protocol behavior (`ask`, `presence`, `bot-avatar`, `bot-config`, `/sync` anchor recovery, or vendored `.xdc` fallbacks) in `minai`, always check and keep `/Volumes/development/projects/webxdc-native` and `/Volumes/development/projects/webxdc-native-bridge` in sync too. Do not update `minai` and `digues` while leaving `webxdc-native-bridge` behind.
