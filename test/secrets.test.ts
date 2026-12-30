import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sealSecretValues } from "webxdc-native";
import {
  hostMatchesAllowed,
  isSensitiveLocalPath,
  normalizeVaultName,
  SecretManager,
} from "../src/secrets.ts";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "minai-secrets-test-"));
}

test("SecretManager: zero-leak sealed submit stays in memory, enforces host binding, and cleans up on task end", async () => {
  const dir = makeTempDir();
  const mgr = new SecretManager({ secretsDir: dir, backend: "local" });
  try {
    const created = mgr.createCardRequest({
      title: "Staging login",
      prompt: "Enter staging credentials",
      url: "https://staging.example.org/login",
      allowedHosts: ["staging.example.org"],
      retention: "task",
      fields: [
        { id: "email", label: "Email", kind: "text", autocomplete: "username" },
        { id: "password", label: "Password", kind: "secret", autocomplete: "password" },
      ],
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;

    const privRef = created.privateKey;
    mgr.registerPendingCard({
      cardId: "secret:t1",
      chatId: 42,
      msgId: 100,
      snapshot: created.snapshot,
      privateKey: created.privateKey,
      retention: "task",
      allowedHosts: ["staging.example.org"],
      ttlMs: 3600_000,
      taskId: "task-123",
      expiresAtMs: Date.now() + 600_000,
    });

    const canaryPassword = "canary-super-secret-value-991";
    const sealed = sealSecretValues(created.snapshot.handoff_pk, {
      email: "marc@example.org",
      password: canaryPassword,
    });

    const result = await mgr.handleClientAction(42, 100, {
      v: 1,
      action: "submit",
      sealed,
    });
    assert.equal(result.status, "received");
    if (result.status !== "received") return;

    // Ephemeral private key wiped to all zeroes immediately.
    assert.equal(privRef.every((b) => b === 0), true);
    assert.equal(result.terminalSnapshot.state, "received");
    assert.equal(result.terminalSnapshot.seq, 2);
    assert.ok(result.ref.startsWith("secret://"));
    assert.deepEqual(result.fieldIds.sort(), ["email", "password"]);
    assert.deepEqual(result.allowedHosts, ["staging.example.org"]);

    // ZERO plaintext secret files written to disk!
    assert.equal(existsSync(join(dir, "ephemeral")), false);
    assert.deepEqual(readdirSync(dir), []);

    // In-process resolution succeeds for bound host and FAILS CLOSED for attacker host.
    const okVal = await mgr.resolveFieldForSink(result.ref, "password", {
      sink: "browser",
      host: "https://staging.example.org",
    });
    assert.equal(okVal, canaryPassword);

    await assert.rejects(
      () =>
        mgr.resolveFieldForSink(result.ref, "password", {
          sink: "http",
          host: "https://evil.attacker.example/steal",
        }),
      /not authorized/,
    );

    // Output scrubber redacts raw, base64, and URL-encoded forms of the canary.
    const b64 = Buffer.from(canaryPassword, "utf8").toString("base64");
    const leaked = `raw=${canaryPassword} b64=${b64} url=${encodeURIComponent(canaryPassword)}`;
    const scrubbed = mgr.scrubText(leaked);
    assert.equal(scrubbed.includes(canaryPassword), false);
    assert.equal(scrubbed.includes(b64), false);
    assert.equal(mgr.containsLiveSecret(leaked), true);

    // Replaying the same submit is ignored.
    const replay = await mgr.handleClientAction(42, 100, { v: 1, action: "submit", sealed });
    assert.equal(replay.status, "ignored");

    // Task cleanup removes the in-memory handle immediately.
    assert.equal(mgr.cleanupTask("task-123"), 1);
    await assert.rejects(
      () => mgr.resolveFieldForSink(result.ref, "password", { sink: "bash" }),
      /not found or expired/,
    );
  } finally {
    mgr.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SecretManager: local AES-256-GCM vault encrypts at rest, interpolates inline for allowed hosts, and blocks sensitive paths", async () => {
  const dir = makeTempDir();
  const mgr = new SecretManager({ secretsDir: dir, backend: "local" });
  try {
    const created = mgr.createCardRequest({
      title: "GitHub API",
      prompt: "Save GitHub token to vault",
      allowedHosts: ["api.github.com"],
      retention: "vault",
      fields: [{ id: "token", label: "Token", kind: "secret" }],
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;

    mgr.registerPendingCard({
      cardId: "secret:v1",
      chatId: 42,
      msgId: 101,
      snapshot: created.snapshot,
      privateKey: created.privateKey,
      retention: "vault",
      allowedHosts: ["api.github.com"],
      vaultName: "github-api",
      ttlMs: 60_000,
      expiresAtMs: Date.now() + 600_000,
    });

    const sealed = sealSecretValues(created.snapshot.handoff_pk, { token: "ghp_secret_987654" });
    const res = await mgr.handleClientAction(42, 101, { v: 1, action: "submit", sealed });
    assert.equal(res.status, "received");
    if (res.status !== "received") return;
    assert.equal(res.vaultName, "github-api");

    // Encrypted vault on disk does NOT contain the plaintext token.
    const rawVault = readFileSync(join(dir, "vault.enc"));
    assert.equal(rawVault.includes(Buffer.from("ghp_secret_987654")), false);

    // Inline interpolation works for bound HTTPS host and rejects unbound host.
    const header = await mgr.interpolateForSink("Bearer {{secret:github-api.token}}", {
      sink: "http",
      host: "https://api.github.com/user",
    });
    assert.equal(header, "Bearer ghp_secret_987654");

    await assert.rejects(
      () =>
        mgr.interpolateForSink("Bearer {{secret:github-api.token}}", {
          sink: "http",
          host: "https://evil.example/hook",
        }),
      /not authorized/,
    );

    // checkAvailable reports metadata without leaking values.
    const avail = await mgr.checkAvailable("github-api", "https://api.github.com");
    assert.deepEqual(avail, {
      available: true,
      fields: ["token"],
      allowedHosts: ["api.github.com"],
      hostAllowed: true,
    });

    // Sensitive path guard blocks vault, .env, bot.sqlite, and ~/.config/op.
    assert.equal(isSensitiveLocalPath(join(dir, "vault.enc"), dir), true);
    assert.equal(isSensitiveLocalPath(join(dir, "vault.key"), dir), true);
    assert.equal(isSensitiveLocalPath("/app/.env", "/app/data"), true);
    assert.equal(isSensitiveLocalPath("/app/data/bot.sqlite", "/app/data"), true);
    assert.equal(isSensitiveLocalPath("/app/data/workspace/notes.md", "/app/data"), false);

    // Host matching helper
    assert.equal(hostMatchesAllowed(["api.github.com"], "https://api.github.com/repos"), true);
    assert.equal(hostMatchesAllowed(["api.github.com"], "https://evil.github.com/repos"), false);

    // Delete from vault
    assert.equal(await mgr.deleteFromVault("github-api"), true);
    assert.equal((await mgr.listVault()).length, 0);
  } finally {
    mgr.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SecretManager: failed unseal rotates handoff key, emits retry open snapshot, and strips CLI flags", async () => {
  const dir = makeTempDir();
  const mgr = new SecretManager({ secretsDir: dir, backend: "local" });
  try {
    const created = mgr.createCardRequest({
      title: "API Key",
      prompt: "Enter API key",
      allowedHosts: ["api.example.org"],
      fields: [{ id: "key", label: "Key", kind: "secret" }],
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;

    const firstPk = created.snapshot.handoff_pk;
    const firstPriv = created.privateKey;
    mgr.registerPendingCard({
      cardId: "secret:r1",
      chatId: 42,
      msgId: 103,
      snapshot: created.snapshot,
      privateKey: created.privateKey,
      retention: "ephemeral",
      allowedHosts: ["api.example.org"],
      ttlMs: 60_000,
      expiresAtMs: Date.now() + 600_000,
    });

    const badRes = await mgr.handleClientAction(42, 103, {
      v: 1,
      action: "submit",
      sealed: "AQ" + "A".repeat(72),
    });
    assert.equal(badRes.status, "retry");
    if (badRes.status !== "retry") return;
    assert.equal(badRes.retrySnapshot.seq, 2);
    assert.equal(badRes.retrySnapshot.state, "open");
    assert.ok(badRes.retrySnapshot.error);
    assert.notEqual(badRes.retrySnapshot.handoff_pk, firstPk);
    assert.equal(firstPriv.every((b) => b === 0), true);

    const sealed = sealSecretValues(badRes.retrySnapshot.handoff_pk, { key: "sk-recovered" });
    const okRes = await mgr.handleClientAction(42, 103, { v: 1, action: "submit", sealed });
    assert.equal(okRes.status, "received");
    if (okRes.status !== "received") return;
    assert.equal(okRes.terminalSnapshot.seq, 3);
    const val = await mgr.resolveFieldForSink(okRes.ref, "key", {
      sink: "http",
      host: "https://api.example.org/v1",
    });
    assert.equal(val, "sk-recovered");

    assert.equal(normalizeVaultName("--debug-key"), "debug-key");
  } finally {
    mgr.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
