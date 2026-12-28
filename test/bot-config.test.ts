import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  applyBotConfigAction,
  buildWorkspaceConfigSnapshot,
  getBotConfigXdcBuffer,
  parseIncomingBotConfigAction,
} from "../src/bot-config.ts";

describe("minai bot-config v1", () => {
  it("builds a workspace snapshot, saves documents with rev check, detects conflicts, and toggles routines", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-bot-config-"));
    try {
      mkdirSync(join(dir, "routines"), { recursive: true });
      writeFileSync(join(dir, "SOUL.md"), "Be concise.", "utf8");
      writeFileSync(join(dir, "RULES.md"), "No filler.", "utf8");
      writeFileSync(join(dir, "MEMORY.md"), "- Lives in Valls", "utf8");
      writeFileSync(
        join(dir, "routines", "daily-checkin.md"),
        "---\nid: daily-checkin\nenabled: false\nintervalMinutes: 1440\nmaxTurns: 4\n---\nCheck notes.\n",
        "utf8",
      );

      assert.ok(getBotConfigXdcBuffer().byteLength > 100);

      const snap1 = buildWorkspaceConfigSnapshot(dir, { seq: 1, title: "Minai settings" });
      assert.equal(snap1.documents.length, 3);
      assert.equal(snap1.routines.length, 1);
      assert.equal(snap1.routines[0]!.enabled, false);

      const soulDoc = snap1.documents.find((d) => d.id === "soul")!;
      const validEdit = parseIncomingBotConfigAction(
        { v: 1, seq: 1, action: "update_document", id: "soul", baseRev: soulDoc.rev, content: "Be concise in Catalan." },
        snap1,
      );
      assert.ok(validEdit);

      const snap2 = await applyBotConfigAction(dir, snap1, validEdit);
      assert.equal(snap2.seq, 2);
      assert.equal(snap2.notice, "Saved SOUL.md");
      assert.equal(readFileSync(join(dir, "SOUL.md"), "utf8"), "Be concise in Catalan.");

      // Stale baseRev must trigger conflict notice and keep disk content intact.
      const staleEdit = parseIncomingBotConfigAction(
        { v: 1, seq: 2, action: "update_document", id: "soul", baseRev: soulDoc.rev, content: "Overwrite!" },
        snap2,
      );
      assert.ok(staleEdit);
      const snap3 = await applyBotConfigAction(dir, snap2, staleEdit);
      assert.match(snap3.notice ?? "", /Conflict/i);
      assert.equal(readFileSync(join(dir, "SOUL.md"), "utf8"), "Be concise in Catalan.");

      // Toggle routine on disk.
      const toggle = parseIncomingBotConfigAction(
        { v: 1, seq: 3, action: "toggle_routine", id: "daily-checkin", enabled: true },
        snap3,
      );
      assert.ok(toggle);
      const snap4 = await applyBotConfigAction(dir, snap3, toggle);
      assert.equal(snap4.routines[0]!.enabled, true);
      assert.match(readFileSync(join(dir, "routines", "daily-checkin.md"), "utf8"), /enabled: true/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
