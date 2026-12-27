# minai

an encrypted personal AI agent you talk to over 1:1 Delta Chat / Digues, built on [pi-durable](https://github.com/earendil-works/pi) and [webxdc-native](https://github.com/digues-me/webxdc-native)

bring your own model provider (Claude, OpenAI, Gemini, OpenRouter, or local OpenAI-compatible servers), keep your soul, memory, skills, and routines in plain Markdown, and approve risky tool calls from your phone with native `ask` cards

## architecture

```mermaid
%%{init: {"flowchart": {"htmlLabels": false}}}%%
flowchart TD
  phone["📱 your phone\nDigues\nDelta Chat"]
  dc["🔒 Delta Chat\n1:1 allowlist"]
  agent["⚙️ minai\npi-durable\nnode:sqlite"]
  gate["🛡️ policy gate\nbeforeTool"]
  soul["🧠 identity\nSOUL + RULES"]
  mem["📝 memory\nMEMORY + logs"]
  skills["🧩 skills\nSKILL.md"]
  rout["⏰ routines\nNO_REPLY"]

  phone <--> dc
  dc <--> agent
  agent --> gate
  agent --> soul
  agent --> mem
  agent --> skills
  rout --> agent

  classDef cyan fill:#06b6d433,stroke:#06b6d4,stroke-width:1.5px
  classDef slate fill:#64748b2e,stroke:#94a3b8,stroke-width:1.2px
  classDef blue fill:#3b82f633,stroke:#3b82f6,stroke-width:1.5px
  classDef amber fill:#f59e0b2e,stroke:#f59e0b,stroke-width:1.5px
  classDef violet fill:#8b5cf62e,stroke:#8b5cf6,stroke-width:1.5px
  classDef green fill:#10b9812e,stroke:#10b981,stroke-width:1.5px

  class phone cyan
  class dc slate
  class agent blue
  class gate amber
  class soul,mem violet
  class skills,rout green
```

the policy gate is always installed last, so no module can bypass or rewrite an approved tool call. open `.ask.xdc` cards live in SQLite and survive process restarts

## quick start

needs Node.js 22.18+ (built-in `node:sqlite` and native TypeScript)

```bash
npm install
cp .env.example .env
# set ALLOWED_CONTACTS and your provider API key (e.g. ANTHROPIC_API_KEY or OPENAI_API_KEY)
npm run typecheck
npm test
npm run dev
```

on first run, `templates/` (`SOUL.md`, `RULES.md`, `MEMORY.md`, `routines/`) are copied into `data/workspace/` so `git pull` never overwrites your personal files

## profiles and modules

- `BOT_PROFILE=personal` (default): loads `identity`, `memory` (`memory_search`, `memory_log`, and approval-gated `memory_propose_update`), `skills` (auto-discovers `data/workspace/skills/*/SKILL.md` on demand), and `routines` (isolated conversations, silent on `NO_REPLY`)
- `BOT_PROFILE=minimal`: runs only the core chat loop, `ask_user` (single or `1/4` batches), and scoped example tools

## deploy

- Docker: `deploy/docker/docker-compose.yml`
- isolated worker VMs (`t3os` on x86_64 or Gondolin on Apple Silicon): see `deploy/t3os/README.md`
- if you already have your own agent and only want the Delta Chat / `webxdc-native` bridge, use [webxdc-native-bridge](https://github.com/digues-me/webxdc-native-bridge) instead
