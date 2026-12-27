# ask-bot-starter

Modular Delta Chat AI bot starter using [`webxdc-native`](https://github.com/digues-me/webxdc-native) `ask` v1 (draft) and [`@earendil-works/pi-durable`](https://github.com/earendil-works/pi).

## What it does

- Runs a Delta Chat bot (`bot: "1"`) restricted to an explicit 1:1 contact allowlist (`ALLOWED_CONTACTS`).
- Uses `pi-durable` with Node's built-in SQLite so open `.ask.xdc` cards survive restarts and wait hours without holding a process loop.
- Enforces tool approvals in code (`beforeTool` policy gate): any tool not explicitly marked `risk: "read"` parks and sends an `.ask.xdc` approval card. Only an explicit `approve` tap executes it.
- Keeps replies short and silent during tool loops: no thinking traces, no intermediate chatter, `onYield` rewrite when over `MAX_REPLY_CHARS`, and durable `afterRun` delivery.
- Supports Claude, OpenAI, Gemini, OpenRouter, and local OpenAI-compatible servers (Ollama, LM Studio, vLLM) via API key through `pi-ai`.

## Quick start

Requires Node.js >= 22.18 (uses built-in `node:sqlite` and native TypeScript).

```bash
npm install
cp .env.example .env
# Edit .env: set ALLOWED_CONTACTS and your provider API key (e.g. ANTHROPIC_API_KEY)
npm run typecheck
npm test
npm run dev
```

## Layout

- `src/main.ts` — config, startup order (`sync -> pending signals -> resume`), shutdown
- `src/deltachat.ts` — Delta Chat JSON-RPC transport, 1:1 allowlist, single send chokepoint
- `src/ask.ts` — `.ask.xdc` zip packaging, strict `reduce.js` validation, terminal echoes
- `src/agent.ts` — `pi-durable` harness, `beforeTool` approval gate, `ask_user`, `onYield`, `afterRun`
- `src/tools.ts` — modular tools (`read_note` safe read, `save_note` confirm write)
- `rules.md` — concise mobile-oriented system prompt
- `vendor/ask/v1/` — vendored `webxdc-native` reference fallback (`index.html`, `reduce.js`) and 5 conformance fixtures
- `test/` — conformance, approval gate, restart recovery, double-click, expiry, and spoofing tests

## Notes

- `ask` v1 in `webxdc-native` is currently a draft specification.
- `@earendil-works/pi-durable` is experimental; versions are pinned exactly in `package.json`. Back up `data/bot.sqlite` before upgrading.
