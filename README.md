# minai

personal ai agent you talk to over encrypted 1:1 Delta Chat (Digues or Parla), built on [pi-durable](https://github.com/earendil-works/pi) and [webxdc-native](https://github.com/digues-me/webxdc-native)

use any model provider (Claude, OpenAI, Gemini, OpenRouter, or a local OpenAI-compatible server). your persona, memory, skills, and routines live in plain Markdown files, and risky tool calls open an approval card on your phone

## architecture

```mermaid
%%{init: {"flowchart": {"htmlLabels": false}}}%%
flowchart TD
  phone["📱 your device\nDigues / Parla\nDelta Chat"]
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

the policy gate runs last, so no module can skip or alter an approved tool call. open `.ask.xdc` cards are stored in SQLite and survive restarts

## quick start

needs Node.js 22.18+

```bash
npm install
cp .env.example .env
# set ALLOWED_CONTACTS and your provider API key (ANTHROPIC_API_KEY, OPENAI_API_KEY, etc)
npm run typecheck
npm test
npm run dev
```

on first run, `templates/` (`SOUL.md`, `RULES.md`, `MEMORY.md`, `routines/`) are copied into `data/workspace/` so `git pull` never overwrites your own files

## profiles

- `BOT_PROFILE=personal` (default): loads `identity`, `memory`, `skills` (`data/workspace/skills/*/SKILL.md`), and `routines` (isolated runs, silent on `NO_REPLY`)
- `BOT_PROFILE=minimal`: runs only the chat loop, `ask_user` (single or `1/4` batches), and two small example tools

## deploy

- docker: `deploy/docker/docker-compose.yml`
- isolated worker VMs (`t3os` on x86_64 or Gondolin on Apple Silicon): see `deploy/t3os/README.md`
- if you already have your own agent and just want the Delta Chat / `webxdc-native` bridge, use [webxdc-native-bridge](https://github.com/digues-me/webxdc-native-bridge) instead
