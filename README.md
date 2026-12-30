<p align="center">
  <img src="assets/minai.png" width="120" height="120" alt="Minai, a tiny sprite in a purple hooded tunic"><br>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/minai-wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/minai-wordmark-light.svg">
    <img src="assets/minai-wordmark-light.svg" width="160" height="56" alt="minai">
  </picture>
</p>

<p align="center">
  <strong>A personal AI agent you talk to over encrypted Delta Chat</strong><br>
  Chat with it from <a href="https://digues.me">Digues</a> or any <a href="https://delta.chat">Delta Chat</a> client, and approve risky actions with a tap
</p>

<p align="center">
  <a href="#about">About</a> &nbsp;·&nbsp;
  <a href="#how-a-turn-works">How a turn works</a> &nbsp;·&nbsp;
  <a href="#workspace">Workspace</a> &nbsp;·&nbsp;
  <a href="#features">Features</a> &nbsp;·&nbsp;
  <a href="#quick-start">Quick start</a> &nbsp;·&nbsp;
  <a href="#deploy">Deploy</a> &nbsp;·&nbsp;
  <a href="#credits">Credits</a>
</p>

## About

minai is a personal AI agent you talk to in a 1:1 encrypted chat. It works with Claude, OpenAI, Gemini, OpenRouter or any local OpenAI-compatible server. Its persona, memory, skills and routines are plain Markdown files you can open and edit

Every tool declares whether it can run on its own (`read`) or has to ask you first (`confirm`). A `confirm` call sends you an approval card and nothing runs until you tap Approve. Conversations, open cards and pending approvals live in SQLite through [pi-durable](https://github.com/earendil-works/pi), so a restart loses none of them

Cards (questions, approvals, background tasks, settings, live status and animated avatars) are webxdc messages that update in place, built with [agent-chat-controls](https://github.com/digues-me/agent-chat-controls) and [webxdc-native](https://github.com/digues-me/webxdc-native). [Digues](https://digues.me) (iOS and macOS; Android in early alpha) draws them natively, and any other [Delta Chat](https://delta.chat) client runs the bundled HTML version

Already use an agent such as Claude Code, Codex, Hermes or OpenClaw and only want to reach it from your phone? Use [webxdc-native-bridge](https://github.com/digues-me/webxdc-native-bridge) instead

### Meet Minai

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/minai-sprites-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/minai-sprites-light.png">
    <img src="assets/minai-sprites-light.png" width="560" alt="Four tiny minairons in purple hooded tunics">
  </picture>
</p>

> [!NOTE]
> *"Què farem, què direm?"* ("What shall we do, what shall we say?")
>
> In Pyrenean folklore, [*minairons*](https://en.wikipedia.org/wiki/Minair%C3%B3) are tiny, tireless sprites kept inside a small tube (*canut*). Open it and they burst out asking for work, and they never stop until you give them some. Minai is one of them, and the mascot of [Digues](https://digues.me), which means "say" in [Catalan](https://en.wikipedia.org/wiki/Catalan_language). The story is retold in [Pep Coll](https://en.wikipedia.org/wiki/Pep_Coll)'s novel [*Què farem, què direm?*](https://ca.wikipedia.org/wiki/Qu%C3%A8_farem,_qu%C3%A8_direm%3F)

## How a turn works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/turn-flow-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/turn-flow-light.svg">
    <img src="assets/turn-flow-light.svg" width="820" alt="You chat 1:1 with minai over an encrypted chatmail relay. Every tool call passes the policy gate: read tools run right away, confirm tools send you an approval card and run only if you approve. Chats, cards and approvals are kept in SQLite">
  </picture>
</p>

Every tool must declare a risk policy or minai refuses to start. At runtime the policy gate runs `read` tools right away and holds every other call behind an approval card that shows exactly what it will do. Approve and it runs. Deny, or let the card expire (`ASK_TIMEOUT_SECONDS`, one hour by default), and the agent is told the call was blocked

- The gate is the last hook installed, so no other module can change the arguments you approved
- Some tools pick their risk from their arguments: pausing a routine runs directly, enabling one asks first
- Tapping **Always allow** on a card stores a permanent rule in `approvals.json`. List or revoke rules with `/approvals`
- Taps made while minai is offline are applied on startup, before any conversation resumes, so cards don't expire by mistake

## Workspace

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/workspace-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/workspace-light.svg">
    <img src="assets/workspace-light.svg" width="820" alt="Files in data/workspace: SOUL.md, STYLE.md, MEMORY.md and RULES.md go into every prompt; daily memory logs and skills are read only when needed; routines feed a SQLite scheduler that also runs reminders and watches; mcp.json and approvals.json hold MCP servers and Always allow rules">
  </picture>
</p>

The `personal` profile reads everything from `data/workspace/`:

| File | What it does |
| --- | --- |
| `SOUL.md` | Persona and voice, up to 4 KB |
| `STYLE.md` | How you write (casing, punctuation, expressions, emojis). minai updates it quietly as it learns, and you can edit it from the settings card. Up to 2 KB |
| `MEMORY.md` | Long-term facts, always in the prompt, up to 4 KB. New facts go through `memory_propose_update`, which always asks first |
| `RULES.md` | Optional house rules of your own, up to 4 KB. They rank below the built-in rules in `templates/RULES.md` and can't override tool or approval limits |
| `memory/YYYY-MM-DD.md` | Daily logs, one timestamped line per entry, tagged with its source. `memory_search` covers `MEMORY.md` and the 30 most recent logs |
| `skills/<name>/SKILL.md` | A skill with `name` and `description` frontmatter. Only names and descriptions go into the prompt; `skill_read` loads the full text when needed |
| `routines/*.md` | Recurring prompts, see [Routines, reminders and watches](#routines-reminders-and-watches) |
| `mcp.json` | MCP servers, see [MCP servers](#mcp-servers) |
| `approvals.json` | Always allow rules |

On first start, `SOUL.md`, `STYLE.md`, `MEMORY.md`, `routines/` and `skills/` are copied from `templates/` once, so a `git pull` never overwrites your edits

## Features

### Chat

- Talks only in 1:1 chats with the addresses in `ALLOWED_CONTACTS`. Groups and everyone else are ignored
- `ask_user` sends a question card: one question, or a batch of 2 to 4, each with up to 8 options and optional free text
- Live status (`Thinking...`, `Searching...`, `Working...`, `Waiting for your reply`) goes over webxdc realtime and is never stored in the chat
- Replies longer than `MAX_REPLY_CHARS` (900 by default) go back to the model to be shortened
- Sends files, images and GIFs (`send_file`, `send_gif` with a `GIPHY_API_KEY` or `KLIPY_API_KEY`) and reacts to messages
- Animated avatar packs: set `BOT_AVATAR_PACK` to an `.avatar.xdc` built with [webxdc-native/tools/bot-avatar](https://github.com/digues-me/webxdc-native/tree/main/tools/bot-avatar). The pack's `flat` image (or `poster`) also becomes the Delta Chat profile photo

### Commands

| Command | What it does |
| --- | --- |
| `/status` | Active model, loaded rules, skills and running tasks |
| `/stop` | Stops the newest background task, or the one you name |
| `/model` | Lists or switches model presets |
| `/compact` | Summarizes the conversation history, with optional instructions |
| `/approvals` | Lists or revokes Always allow rules |
| `/config` | Opens the live settings card |
| `/sync` | Restores the live status, avatar and settings cards in this chat |

### Background tasks

Long jobs (web research, multi-step scripts, media generation) run through `spawn_task`, so the chat stays free. A progress card updates in place with each step and has a Stop button

### Models

- Set `AI_PROVIDER` and `AI_MODEL`, or define named presets in `AI_MODELS` and switch with `/model` or the settings card
- `AI_FALLBACK_MODELS` lists presets to try in order when a model fails. `AI_ROUTINE_MODEL` picks the model for routines
- `MAX_TURNS` (8 by default) limits the steps in one reply. `MAX_DAILY_COST_USD` caps model spend per UTC day across chat and background runs, and `MAX_BACKGROUND_COST_USD` caps background runs alone (40% of the daily cap by default). Custom OpenAI-compatible servers count as `$0`

### Voice

Point `STT_BASE_URL` at an OpenAI-compatible speech server to transcribe voice messages. Set `VOICE_REPLIES` to `mirror` (answer voice with voice) or `always` to have minai reply with `send_voice`

### Routines, reminders and watches

One scheduler, persisted in SQLite, runs three kinds of job:

- **Routines** (`routines/*.md`) are recurring prompts, every `intervalMinutes` (15 or more) or on a `schedule` such as `daily 09:00 Europe/Madrid` or `weekdays 09:00 Europe/Madrid`. Each routine keeps one conversation, so it stays short and has continuity. A reply of exactly `NO_REPLY` stays silent. Creating, enabling, running or deleting a routine asks first; pausing runs directly
- **Reminders** (`remind`) are one-off text messages (`inSeconds`, `inMinutes` or an ISO `at`) that never call the model
- **Watches** (`watch_create`) poll any `read` tool, MCP tools included, every 15 seconds to 1 hour (30 seconds by default) and check a condition (`eq`, `neq`, `contains`, `not_contains`, `changed`). They need an expiry (2 hours by default, 24 at most), never call the model and notify once. If the tool stops being `read`, the watch pauses itself

```markdown
---
id: daily-checkin
enabled: true
schedule: weekdays 09:00 Europe/Madrid
maxTurns: 4
---
check today's notes and memory. if there is a real blocker or reminder
worth surfacing right now, send one short message or an `ask_user` card.
otherwise reply with exact `NO_REPLY`
```

The bundled `daily-checkin` and `memory-consolidation` routines start disabled. Set `BOT_TZ` for local timestamps and the default routine timezone

### MCP servers

minai connects to the MCP servers listed in `data/workspace/mcp.json` (or `MCP_CONFIG_PATH`), and can add or remove them from chat after you approve. A server's tools are `confirm` unless its entry lists them in `readTools`, or sets `trustReadOnlyHint` and the tool reports itself as read-only

### Built-in tools

- `read_note` and `save_note` (asks first) are small examples that store notes in `data/notes/`
- `read` and `bash` work inside `data/workspace/` with a minimal environment. They are on by default and `bash` runs without asking. Set `BASH_TOOL_RISK=confirm` to approve each command, or `ENABLE_LOCAL_TOOLS=false` to turn both off. Run minai inside a VM or container if you keep `bash` on `read` (see [Deploy](#deploy))

Add your own tools with a risk policy. A tool registered without one stops minai from starting

## Quick start

Needs Node.js 22.18 or newer, and an email address you use with Delta Chat

```sh
git clone https://github.com/digues-me/minai.git
cd minai
npm install
cp .env.example .env
```

In `.env`, set `ALLOWED_CONTACTS` to your own address, pick `AI_PROVIDER` and `AI_MODEL`, and add the matching API key. For a local OpenAI-compatible server (Ollama, LM Studio, vLLM), set `LOCAL_AI_BASE_URL` and `LOCAL_AI_MODEL`, then `AI_PROVIDER=local-ai` and `AI_MODEL` to the same model. To sign in with an OpenAI account instead of an API key, run `npm run login:openai`

```sh
npm run dev
```

On first start, minai creates its chatmail account from `DC_ACCOUNT_URI` and prints its address and an invite link. Open the invite in Digues or any Delta Chat client and say hello

### Profiles

| `BOT_PROFILE` | Loads |
| --- | --- |
| `personal` (default) | Everything above |
| `minimal` | Chat, approval cards, `ask_user`, background tasks and the built-in tools. No workspace files, routines or MCP |

### Tests

```sh
npm run typecheck
npm test
npm run test:smoke   # real Delta Chat round trip
```

## Deploy

- Docker: `deploy/docker/docker-compose.yml`
- Isolated worker VMs: keep minai, its keys and its approval gate outside any unrestricted VM, and send shell or browser work there over SSH. See [`deploy/t3os/README.md`](deploy/t3os/README.md) for Linux x86_64 and Apple Silicon setups

## How the repos fit

| Repo | What it is |
| --- | --- |
| [agent-chat-controls](https://github.com/digues-me/agent-chat-controls) | How an agent asks, reports and hands control to a person, for any chat app |
| [webxdc-native](https://github.com/digues-me/webxdc-native) | How those controls travel over Delta Chat as webxdc (`.xdc`) messages |
| [webxdc-native-bridge](https://github.com/digues-me/webxdc-native-bridge) | A CLI and MCP server so the agent you already use can send them |
| minai | A complete personal agent built on them |

## Credits

Made by Marc Güell Segarra in Valls with ❤️ and the help of AI ([ondori.dev](https://ondori.dev/))

Built on [pi-durable](https://github.com/earendil-works/pi) by Earendil Works, [agent-chat-controls](https://github.com/digues-me/agent-chat-controls) and [webxdc-native](https://github.com/digues-me/webxdc-native). The messaging layer is [chatmail core](https://github.com/chatmail/core) via `@deltachat/stdio-rpc-server`, by the chatmail and [Delta Chat](https://delta.chat) contributors

minai is independent and not affiliated with Delta Chat

## License

Licensed under the [MIT License](LICENSE)
