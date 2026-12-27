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

minai is an AI agent that connects directly to Delta Chat through its own RPC transport and uses the [webxdc-native](https://github.com/digues-me/webxdc-native) protocol (`ask` v1, draft) for question and approval cards. Cards render natively in [Digues](https://github.com/digues-me/digues-ios) (builds with `ask` v1 support) and fall back to an interactive WebXDC app in [Parla](https://github.com/trufae/parla) and [Delta Chat](https://delta.chat)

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

```mermaid
%%{init: {"flowchart": {"htmlLabels": false}}}%%
flowchart LR
  you["📱 you\nDigues / Parla / Delta Chat"]
  bot["⚙️ minai\npi-durable"]
  gate{"🛡️ policy\ngate"}
  card["🗳️ approval\ncard"]
  tool["🧩 tool\nruns"]

  you -- "1:1 chat" --> bot
  bot -- "tool call" --> gate
  gate -- "read" --> tool
  gate -- "confirm" --> card
  card -- "approve" --> tool
  card -. "tap" .- you
  tool --> bot
  bot -- "reply" --> you

  classDef cyan fill:#06b6d433,stroke:#06b6d4,stroke-width:1.5px
  classDef blue fill:#3b82f633,stroke:#3b82f6,stroke-width:1.5px
  classDef amber fill:#f59e0b2e,stroke:#f59e0b,stroke-width:1.5px
  classDef violet fill:#8b5cf62e,stroke:#8b5cf6,stroke-width:1.5px
  classDef green fill:#10b9812e,stroke:#10b981,stroke-width:1.5px

  class you cyan
  class bot blue
  class gate amber
  class card violet
  class tool green
```

Every registered tool must declare a risk policy (`read` or `confirm`) or startup fails. At runtime, the policy gate lets `read` tools run right away (`memory_log` appends to daily notes under `read`; `ask_user` sends a question card directly) and parks any `confirm` or undeclared tool behind a `.ask.xdc` approval card showing exactly what it wants to do. If you approve, it runs. If you deny, or the card expires (one hour by default), it is blocked and the agent is told so

The gate is installed last, after every module, so no other hook can change the arguments you approved. Cards you tap while minai is offline are delivered on startup, before any conversation resumes, so they don't expire by mistake

## Features

### 💬 Chat

- Talks only in 1:1 chats with the addresses in `ALLOWED_CONTACTS`. Groups and everyone else are ignored
- Replies longer than `MAX_REPLY_CHARS` (900 by default) are sent back to the model to be rewritten shorter
- `ask_user` sends a native question card: one question, or a batch of 2 to 4, each with up to 8 options and optional free text
- `MAX_TURNS` limits how many steps one reply can take, and `MAX_DAILY_COST_USD` caps model spend per chat each UTC day

### 🧠 Identity and memory

The `personal` profile reads your workspace in `data/workspace/`:

| File | What it does |
| --- | --- |
| `SOUL.md`, `RULES.md` | Persona and rules, loaded into the system prompt (up to 4 KB each) |
| `MEMORY.md` | Long-term facts, always in the prompt, capped at 4 KB |
| `memory/YYYY-MM-DD.md` | Daily logs that minai appends to, each line timestamped and tagged with its source |

`memory_search` searches `MEMORY.md` and the 30 most recent daily logs. Adding a fact to `MEMORY.md` goes through `memory_propose_update`, which always asks for your approval first

### 🧩 Skills

Put a skill folder at `data/workspace/skills/<name>/SKILL.md` with a `name` and `description` in its frontmatter. Only the list of names and descriptions goes into the prompt. minai loads the full instructions with `skill_read` when it needs them

### ⏰ Routines

Each Markdown file in `data/workspace/routines/` is a scheduled prompt:

```markdown
---
id: daily-checkin
enabled: true
intervalMinutes: 1440
maxTurns: 4
---
check today's notes and memory. if there is a real blocker or reminder
worth surfacing right now, send one short message or an `ask_user` card.
otherwise reply with exact `NO_REPLY`
```

Each run gets its own conversation, and a routine never overlaps with its previous run. A reply of exactly `NO_REPLY` sends nothing, so routines stay quiet unless they have something to say. The bundled `daily-checkin` routine starts disabled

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

The files in `templates/` (`SOUL.md`, `RULES.md`, `MEMORY.md`, `routines/`) are copied into `data/workspace/` once, so a `git pull` never overwrites your edits

### Profiles

| `BOT_PROFILE` | Loads |
| --- | --- |
| `personal` (default) | Chat, approval cards, identity, memory, skills and routines |
| `minimal` | Chat, `ask_user` and the two starter tools |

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

Built on [pi-durable](https://github.com/earendil-works/pi) by Earendil Works and [webxdc-native](https://github.com/digues-me/webxdc-native). The messaging layer is [chatmail core](https://github.com/chatmail/core) via `@deltachat/stdio-rpc-server`, by the chatmail and [Delta Chat](https://delta.chat) contributors

minai is independent and not affiliated with Delta Chat

## License

Licensed under the [MIT License](LICENSE)
