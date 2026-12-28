import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { FileCredentialStore } from "./auth.ts";

const OAUTH_PROVIDERS = {
  openai: openaiProvider,
  anthropic: anthropicProvider,
  openrouter: openrouterProvider,
} as const;

type SupportedOAuthProvider = keyof typeof OAUTH_PROVIDERS;

async function main(): Promise<void> {
  const requested = (process.argv[2]?.trim().toLowerCase() || "openai") as SupportedOAuthProvider;
  const factory = OAUTH_PROVIDERS[requested];
  if (!factory) {
    throw new Error(
      `Unsupported OAuth provider "${requested}". Supported: ${Object.keys(OAUTH_PROVIDERS).join(", ")}`,
    );
  }

  const dataDir = process.env.DATA_DIR?.trim() || "./data";
  const credentialsPath = join(dataDir, "oauth.json");
  const store = new FileCredentialStore(credentialsPath);
  const provider = factory();
  const oauth = provider.auth.oauth;
  if (!oauth) {
    throw new Error(`Provider "${provider.id}" in pi-ai does not expose OAuth login`);
  }

  const abort = new AbortController();
  const onSigInt = () => abort.abort();
  process.once("SIGINT", onSigInt);

  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const credential = await oauth.login(
      {
        signal: abort.signal,
        notify(event) {
          if (event.type === "auth_url") {
            console.log(`\nOpen this URL to sign in with ${oauth.name}:\n`);
            console.log(event.url);
            console.log("");
            if (event.instructions) console.log(event.instructions);
          } else if (event.type === "progress") {
            console.log(event.message);
          }
        },
        async prompt(req) {
          return rl.question(`${req.message}\n> `, { signal: req.signal });
        },
      },
      {
        agentName: "minai",
        getDeviceId: () => store.getDeviceId(),
      },
    );

    await store.modify(provider.id, async () => credential);
    console.log(`\nSaved ${oauth.name} credential (${provider.id}) to ${credentialsPath}`);
  } finally {
    process.off("SIGINT", onSigInt);
    rl.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
