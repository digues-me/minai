# isolated worker VMs (`t3os` and Gondolin)

keep `minai` (the Delta Chat account, SQLite state, API keys, and approval gate) outside any unrestricted worker VM

## `t3os` VM (x86_64)

- `t3os` (https://github.com/pingdotgg/t3os) turns an x86_64 Ubuntu 26.04 machine or VM into a worker box with passwordless `sudo` and virtual displays/Chrome
- do not run `minai` or store your API keys inside `t3os`
- run `minai` locally or in `deploy/docker/`, and send shell or browser work to the `t3os` VM over SSH (for example with `@earendil-works/pi-env` or a scoped SSH tool with `risk: "confirm"`)

## Apple Silicon (`arm64`)

- `t3os` does not run on ARM64
- for local micro-VMs on Apple Silicon, look at Gondolin (https://github.com/earendil-works/gondolin), which runs Linux micro-VMs on Apple Silicon with outbound domain filtering and secret isolation
