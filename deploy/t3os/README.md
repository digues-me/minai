# Optional isolated worker targets (`t3os` and Gondolin)

Keep the bot brain (Delta Chat account, SQLite state, API keys, and the `beforeTool` approval gate) **outside** any unrestricted worker VM.

## Using a `t3os` VM (x86_64)

- `t3os` (https://github.com/pingdotgg/t3os) turns an x86_64 Ubuntu 26.04 machine or VM into an agent worker box with passwordless `sudo` and dynamic virtual displays/Chrome.
- Do **not** run `ask-bot-starter` or store your API keys inside `t3os`.
- Instead, run `ask-bot-starter` locally or in `deploy/docker/`, and execute heavy shell/browser tasks on the `t3os` VM over SSH (e.g. via `@earendil-works/pi-env` or a scoped SSH tool with `risk: "confirm"`).

## Apple Silicon Macs (`arm64`)

- `t3os` does not support ARM64.
- For local micro-VM isolation on Apple Silicon, evaluate **Gondolin** (https://github.com/earendil-works/gondolin), which runs Linux micro-VMs natively on Apple Silicon with outbound domain filtering and secret isolation.
