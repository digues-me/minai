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
  Chat with it from <a href="https://github.com/digues-me/digues-ios">Digues</a>, <a href="https://github.com/trufae/parla">Parla</a>, or any <a href="https://delta.chat">Delta Chat</a> client, and approve risky actions with a tap
</p>

<p align="center">
  <sub>Node.js 22.18+ &nbsp;·&nbsp; TypeScript &nbsp;·&nbsp; pi-durable &nbsp;·&nbsp; MIT</sub>
</p>

<p align="center">
  <a href="#about">About</a> &nbsp;·&nbsp;
  <a href="#how-a-turn-works">How it works</a> &nbsp;·&nbsp;
  <a href="#features">Features</a> &nbsp;·&nbsp;
  <a href="#quick-start">Quick start</a> &nbsp;·&nbsp;
  <a href="#deploy">Deploy</a> &nbsp;·&nbsp;
  <a href="#credits">Credits</a>
</p>

## About

minai is an AI agent that connects directly to Delta Chat through its own RPC transport and uses [chat-primitives](https://github.com/digues-me/chat-primitives) over the [webxdc-native](https://github.com/digues-me/webxdc-native) transport binding (`ask` v1, `assistant-task` v1, `bot-config` v1, `presence` v1 over `webxdc_realtime`, and `bot-avatar` v1) for question/approval cards, background task progress, live settings, activity status, and animated state avatars. All five render natively in [Digues](https://github.com/digues-me/digues-ios), with automatic WebXDC `index.html` fallback in [Parla](https://github.com/trufae/parla) and [Delta Chat](https://delta.chat)

Already have an AI agent (Claude Code, Codex, Hermes, OpenClaw) and only need the Delta Chat bridge? Use [webxdc-native-bridge](https://github.com/digues-me/webxdc-native-bridge) instead

It works with Claude, OpenAI, Gemini, OpenRouter or any local OpenAI-compatible server. Its persona, memory, skills and routines are plain Markdown files you can open and edit. Any tool call that is not marked `read` stops and sends you an approval card, and nothing runs until you tap it

It is built on [pi-durable](https://github.com/earendil-works/pi), so conversations, open cards and pending approvals are stored in SQLite and survive restarts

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
> In Pyrenean folklore, [*minairons*](https://en.wikipedia.org/wiki/Minair%C3%B3) are tiny, tireless sprites kept inside a small tube (*canut*). Open it and they burst out asking for work, and they never stop until you give them some. Minai is one of them, and the mascot of [Digues](https://github.com/digues-me/digues-ios), which means "say" in [Catalan](https://en.wikipedia.org/wiki/Catalan_language). The story is retold in [Pep Coll](https://en.wikipedia.org/wiki/Pep_Coll)'s novel [*Què farem, què direm?*](https://ca.wikipedia.org/wiki/Qu%C3%A8_farem,_qu%C3%A8_direm%3F)

## How a turn works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/turn-flow-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/turn-flow-light.svg">
    <img src="assets/turn-flow-light.svg" width="820" alt="Your device chats 1:1 with minai; read tools run directly, confirm tools send an approval card and run once approved">
  </picture>
</p>

Every registered tool must declare a risk policy (`read` or `confirm`) or startup fails. At runtime, the policy gate lets `read` tools run right away (`memory_log` appends to daily notes under `read`; `ask_user` sends a question card directly) and parks any `confirm` or undeclared tool behind a `.ask.xdc` approval card showing exactly what it wants to do. If you approve, it runs. If you deny, or the card expires (one hour by default), it is blocked and the agent is told so

The gate is installed last, after every module, so no other hook can change the arguments you approved. Cards you tap while minai is offline are delivered on startup, before any conversation resumes, so they don't expire by mistake

## Features

### 💬 Chat

- Talks only in 1:1 chats with the addresses in `ALLOWED_CONTACTS`. Groups and everyone else are ignored
- Replies longer than `MAX_REPLY_CHARS` (900 by default) are sent back to the model to be rewritten shorter
- `ask_user` sends a native question card: one question, or a batch of 2 to 4, each with up to 8 options and optional free text
- Live `presence` v1 over `webxdc_realtime` (Iroh): automatically shows `Thinking…`, `Searching…`, `Working…`, `Waiting for your reply`, and `Done` using ephemeral realtime frames over a one-time 3 KB `.presence.xdc` anchor per chat (with startup warm-join and retransmit bursts)
- Animated `bot-avatar` v1 packs (`.avatar.xdc`, supporting transparent HEVC+Alpha `.mov` / VP9+Alpha `.webm`, Lottie `.tgs`/`.json`, and WebP/PNG): set `BOT_AVATAR_PACK` (build packs with the shared model-agnostic builder in [webxdc-native/tools/bot-avatar](https://github.com/digues-me/webxdc-native/tree/main/tools/bot-avatar)); publishing a pack also syncs Delta Chat's `selfavatar` from its `flat` image when present (falling back to `poster`)
- `MAX_TURNS` limits how many steps one reply can take, and `MAX_DAILY_COST_USD` caps model spend per conversation each UTC day (built-in provider pricing; custom OpenAI-compatible servers report `$0`)

### 🧠 Identity and memory

The `personal` profile reads your workspace in `data/workspace/`:

| File | What it does |
| --- | --- |
| `SOUL.md` | Editable persona and voice, loaded into the system prompt (up to 4 KB) |
| `STYLE.md` | Adaptive writing style profile (casing, punctuation, expressions, emojis), updated quietly as minai learns how you write and editable in bot-config (up to 2 KB) |
| `MEMORY.md` | Long-term facts, always in the prompt, capped at 4 KB |
| `memory/YYYY-MM-DD.md` | Daily logs that minai appends to, each line timestamped and tagged with its source |

Core operational rules live in the built-in `templates/RULES.md` system prompt and cannot be modified by users or the bot.

`memory_search` searches `MEMORY.md` and the 30 most recent daily logs. Adding a fact to `MEMORY.md` goes through `memory_propose_update`, which always asks for your approval first

### 🧩 Skills

Put a skill folder at `data/workspace/skills/<name>/SKILL.md` with a `name` and `description` in its frontmatter. Only the list of names and descriptions goes into the prompt. minai loads the full instructions with `skill_read` when it needs them

### ⏰ Routines, reminders, and watches

minai has one SQLite-persisted scheduler covering three primitives:

- **Routines** (`data/workspace/routines/*.md`): recurring LLM prompts (`intervalMinutes` >= 15, or `schedule: daily 09:00 Europe/Madrid` / `weekdays 09:00 Europe/Madrid`), reusing one conversation per routine ID so they stay bounded and keep continuity. A reply of exact `NO_REPLY` stays silent. Creating, enabling, running, or deleting a routine requires an approval card; pausing runs directly.
- **Reminders** (`remind`): one-shot plain text reminders (`inSeconds`, `inMinutes`, or ISO `at`) delivered directly with 0 LLM tokens.
- **Watches** (`watch_create`): short-cadence polling (15s–3600s, default 30s) of any read-only tool (including read-only MCP tools) with a condition (`eq`, `neq`, `contains`, `not_contains`, `changed`) and mandatory expiry (default 2h, max 24h). Polling uses 0 LLM tokens and notifies once on match; if the probe tool's risk ever flips away from `read`, the watch auto-pauses.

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

Spend is capped globally across interactive and background runs (`MAX_DAILY_COST_USD`, plus `MAX_BACKGROUND_COST_USD` defaulting to 40% of the daily cap). Set `BOT_TZ` for local clock prefixes and default routine timezones. The bundled `daily-checkin` routine starts disabled

### 🔧 Starter tools

minai ships two small example tools that store notes in `data/notes/`: `read_note` (read-only) and `save_note` (needs approval). There is no shell or general filesystem tool. Add your own tools with a risk policy; any tool registered without a policy makes startup fail

## Quick start

Needs Node.js 22.18 or newer, and an email address you use with Delta Chat

```sh
git clone https://github.com/digues-me/minai.git
cd minai
npm install
cp .env.example .env
```

In `.env`, set `ALLOWED_CONTACTS` to your own address, pick `AI_PROVIDER` and `AI_MODEL`, and add the matching API key. For a local server (Ollama, LM Studio, vLLM), set `AI_BASE_URL` and `AI_API_KEY` instead

```sh
npm run dev
```

On first start, minai creates its chatmail account from `DC_ACCOUNT_URI` and prints its address and an invite link. Open the invite in Digues, Parla, or any Delta Chat client and say hello

The files in `templates/` (`SOUL.md`, `STYLE.md`, `MEMORY.md`, `routines/`, `skills/`) are copied into `data/workspace/` once, so a `git pull` never overwrites your edits (`templates/RULES.md` is always loaded directly as the locked system prompt)

### Profiles

| `BOT_PROFILE` | Loads |
| --- | --- |
| `personal` (default) | Chat, approval cards, `set_bot_avatar_pack`, identity, memory, skills and routines |
| `minimal` | Chat, `ask_user`, `set_bot_avatar_pack` and the two starter tools |

### Tests

```sh
npm run typecheck
npm test
npm run test:smoke   # real Delta Chat round trip
```

## Deploy

- Docker: `deploy/docker/docker-compose.yml`
- Isolated worker VMs: keep minai, its keys and its approval gate outside any unrestricted VM, and send shell or browser work there over SSH. See [`deploy/t3os/README.md`](deploy/t3os/README.md) for `t3os` on x86_64 and Gondolin on Apple Silicon

## Credits

Made by Marc Güell Segarra in Valls with ❤️ and the help of AI ([ondori.dev](https://ondori.dev/))

Built on [pi-durable](https://github.com/earendil-works/pi) by Earendil Works, [chat-primitives](https://github.com/digues-me/chat-primitives), and [webxdc-native](https://github.com/digues-me/webxdc-native). The messaging layer is [chatmail core](https://github.com/chatmail/core) via `@deltachat/stdio-rpc-server`, by the chatmail and [Delta Chat](https://delta.chat) contributors

minai is independent and not affiliated with Delta Chat

## License

Licensed under the [MIT License](LICENSE)
