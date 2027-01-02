import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { canonicalJson } from "../src/agent.ts";
import {
  applyBotConfigAction,
  buildBotConfigEnvelope,
  buildWorkspaceConfigSnapshot,
  getBotConfigXdcBuffer,
  MAX_BOT_CONFIG_UPDATE_BYTES,
  parseIncomingBotConfigAction,
} from "../src/bot-config.ts";

describe("minai bot-config v1", () => {
  it("builds a workspace snapshot, saves documents with rev check, detects conflicts, and toggles routines", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-bot-config-"));
    try {
      mkdirSync(join(dir, "routines"), { recursive: true });
      writeFileSync(join(dir, "SOUL.md"), "Be concise.", "utf8");
      writeFileSync(join(dir, "STYLE.md"), "- casing: lowercase", "utf8");
      writeFileSync(join(dir, "RULES.md"), "User override attempt.", "utf8");
      writeFileSync(join(dir, "MEMORY.md"), "- Lives in Valls", "utf8");
      writeFileSync(
        join(dir, "routines", "daily-checkin.md"),
        "---\nid: daily-checkin\nenabled: false\nintervalMinutes: 1440\nmaxTurns: 4\n---\nCheck notes.\n",
        "utf8",
      );

      assert.ok(getBotConfigXdcBuffer().byteLength > 100);

      const snap1 = buildWorkspaceConfigSnapshot(dir, { seq: 1, title: "Minai settings" });
      assert.equal(snap1.documents.length, 3);
      assert.deepEqual(
        snap1.documents.map((d) => d.id),
        ["soul", "style", "memory"],
      );
      assert.equal(snap1.documents.some((d) => d.id === "rules"), false);
      assert.equal(snap1.routines.length, 1);
      assert.equal(snap1.routines[0]!.enabled, false);

      // Forged update_document for rules must be rejected by both parser and applier.
      const forgedRules = parseIncomingBotConfigAction(
        { v: 1, seq: 1, action: "update_document", id: "rules", baseRev: "r-00000000", content: "Hacked" },
        snap1,
      );
      assert.equal(forgedRules, null);
      const rejectedRules = await applyBotConfigAction(dir, snap1, {
        action: "update_document",
        seq: 1,
        id: "rules",
        baseRev: "r-00000000",
        content: "Hacked",
      });
      assert.equal(rejectedRules.notice, "Unknown document.");
      assert.equal(readFileSync(join(dir, "RULES.md"), "utf8"), "User override attempt.");

      // Bot-config enforces the 2 KB byte cap on STYLE.md too.
      const styleDoc = snap1.documents.find((d) => d.id === "style")!;
      const oversizedStyle = await applyBotConfigAction(dir, snap1, {
        action: "update_document",
        seq: 1,
        id: "style",
        baseRev: styleDoc.rev,
        content: "😂".repeat(512),
      });
      assert.match(oversizedStyle.notice ?? "", /2048 bytes/);
      assert.equal(readFileSync(join(dir, "STYLE.md"), "utf8"), "- casing: lowercase");

      const soulDoc = snap1.documents.find((d) => d.id === "soul")!;
      const validEdit = parseIncomingBotConfigAction(
        { v: 1, seq: 1, action: "update_document", id: "soul", baseRev: soulDoc.rev, content: "Be concise in Catalan." },
        snap1,
      );
      assert.ok(validEdit);

      const snap2 = await applyBotConfigAction(dir, snap1, validEdit);
      assert.equal(snap2.seq, 2);
      assert.equal(snap2.notice, "Saved Personality");
      assert.equal(readFileSync(join(dir, "SOUL.md"), "utf8"), "Be concise in Catalan.");

      // Stale baseRev must trigger conflict notice and keep disk content intact.
      const staleEdit = parseIncomingBotConfigAction(
        { v: 1, seq: 2, action: "update_document", id: "soul", baseRev: soulDoc.rev, content: "Overwrite!" },
        snap2,
      );
      assert.ok(staleEdit);
      const snap3 = await applyBotConfigAction(dir, snap2, staleEdit);
      assert.match(snap3.notice ?? "", /changed recently/i);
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

      // Select setting support (e.g. model switcher) with set_setting callback.
      const snapWithSetting = buildWorkspaceConfigSnapshot(dir, {
        seq: 1,
        title: "Minai settings",
        settings: [
          { id: "model", label: "Model", kind: "select", value: "gpt", options: ["gpt", "glimmer"] },
        ],
      });
      assert.equal(snapWithSetting.settings.length, 1);
      assert.equal(snapWithSetting.settings[0]!.value, "gpt");

      const setAction = parseIncomingBotConfigAction(
        { v: 1, seq: 1, action: "set_setting", id: "model", value: "glimmer" },
        snapWithSetting,
      );
      assert.ok(setAction);
      let selectedValue = "";
      const snapAfterSet = await applyBotConfigAction(dir, snapWithSetting, setAction, {
        onSetSetting: async (_id, val) => {
          selectedValue = String(val);
          return {
            notice: `Model set to ${val}`,
            settings: [
              { id: "model", label: "Model", kind: "select", value: String(val), options: ["gpt", "glimmer"] },
            ],
          };
        },
      });
      assert.equal(selectedValue, "glimmer");
      assert.equal(snapAfterSet.notice, "Model set to glimmer");
      assert.equal(snapAfterSet.settings[0]!.value, "glimmer");

      // Slash commands with dynamic options are sanitized, preserved across actions, and formatted for selfstatus.
      const snapWithCmds = buildWorkspaceConfigSnapshot(dir, {
        seq: 1,
        title: "Minai settings",
        commands: [
          {
            name: "model",
            description: "Switch active AI model",
            args: "<alias|provider/model>",
            options: ["gpt", "glimmer", "GPT"],
          },
          { name: "/invalid", description: "Should be dropped" },
          { name: "config", description: "Open bot settings" },
          { name: "CONFIG", description: "Duplicate name dropped" },
        ],
      });
      assert.equal(snapWithCmds.commands?.length, 2);
      assert.deepEqual(snapWithCmds.commands?.[0], {
        name: "model",
        description: "Switch active AI model",
        args: "<alias|provider/model>",
        options: ["gpt", "glimmer"],
      });

      const toggleWithCmds = parseIncomingBotConfigAction(
        { v: 1, seq: 1, action: "toggle_routine", id: "daily-checkin", enabled: false },
        snapWithCmds,
      );
      assert.ok(toggleWithCmds);
      const snapAfterToggleWithCmds = await applyBotConfigAction(dir, snapWithCmds, toggleWithCmds);
      assert.deepEqual(snapAfterToggleWithCmds.commands, snapWithCmds.commands);

      // Oversized commands are trimmed so the serialized envelope never exceeds 8,192 bytes.
      const hugeCommands = Array.from({ length: 20 }, (_, i) => ({
        name: `cmd_${i}`,
        description: "D".repeat(100),
        args: "A".repeat(60),
        options: Array.from({ length: 16 }, (_, j) => `opt_${i}_${j}_${"x".repeat(25)}`),
      }));
      const fittedSnap = buildWorkspaceConfigSnapshot(dir, {
        seq: 1,
        title: "Minai settings",
        commands: hugeCommands,
      });
      const fittedBytes = Buffer.byteLength(
        JSON.stringify(buildBotConfigEnvelope(fittedSnap, { isOpening: true })),
        "utf8",
      );
      assert.ok(fittedBytes <= MAX_BOT_CONFIG_UPDATE_BYTES, `expected <= 8192 bytes, got ${fittedBytes}`);

      // delete_routine is advertised via canDelete, rejects unknown IDs, deletes the file, and fires onDeleteRoutine.
      assert.equal(snapWithCmds.routines[0]?.canDelete, true);
      assert.equal(
        parseIncomingBotConfigAction(
          { v: 1, seq: 1, action: "delete_routine", id: "nonexistent" },
          snapWithCmds,
        ),
        null,
      );
      const delAction = parseIncomingBotConfigAction(
        { v: 1, seq: 1, action: "delete_routine", id: "daily-checkin" },
        snapWithCmds,
      );
      assert.ok(delAction);
      const deletedIds: string[] = [];
      const snapAfterDelete = await applyBotConfigAction(dir, snapWithCmds, delAction, {
        onDeleteRoutine: async (id) => {
          deletedIds.push(id);
        },
      });
      assert.deepEqual(deletedIds, ["daily-checkin"]);
      assert.equal(snapAfterDelete.routines.length, 0);
      assert.equal(snapAfterDelete.notice, "Deleted Daily Checkin");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports open_routine, update_routine with rev conflict checks, and revoke_permission", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-cfg-edit-"));
    try {
      mkdirSync(join(dir, "routines"), { recursive: true });
      writeFileSync(
        join(dir, "routines", "morning.md"),
        "---\nid: morning\nenabled: true\nintervalMinutes: 60\n---\nCheck inbox and summarize.\n",
      );

      const snap1 = buildWorkspaceConfigSnapshot(dir, {
        seq: 1,
        title: "El Llop settings",
        permissions: [{ id: "allow_1234", label: "Read T3 threads", grantedAt: "2026-12-28T10:00:00.000Z" }],
        routineStates: {
          morning: {
            nextAt: Date.parse("2026-12-29T08:00:00.000Z"),
            lastAt: Date.parse("2026-12-28T08:02:00.000Z"),
            runs: 7,
            lastStatus: "ok",
            failStreak: 0,
          },
        },
      });
      assert.equal(snap1.routines[0]?.canEdit, true);
      assert.equal(snap1.routines[0]?.summary, "Check inbox and summarize.");
      assert.equal(snap1.routines[0]?.runs, 7);
      assert.equal(snap1.routines[0]?.lastStatus, "ok");
      assert.equal(snap1.permissions?.[0]?.id, "allow_1234");

      // open_routine loads full prompt in routineDetail
      const openAct = parseIncomingBotConfigAction({ v: 1, seq: 1, action: "open_routine", id: "morning" }, snap1);
      assert.ok(openAct);
      const snap2 = await applyBotConfigAction(dir, snap1, openAct, {});
      assert.equal(snap2.routineDetail?.id, "morning");
      assert.equal(snap2.routineDetail?.prompt, "Check inbox and summarize.");
      assert.equal(snap2.routineDetail?.editable, true);

      // reject invalid interval < 15 minutes
      assert.equal(
        parseIncomingBotConfigAction(
          {
            v: 1,
            seq: 2,
            action: "update_routine",
            id: "morning",
            baseRev: snap2.routineDetail!.rev,
            spec: { kind: "every", minutes: 5 },
          },
          snap2,
        ),
        null,
      );

      // valid update_routine updates prompt and schedule
      const updAct = parseIncomingBotConfigAction(
        {
          v: 1,
          seq: 2,
          action: "update_routine",
          id: "morning",
          baseRev: snap2.routineDetail!.rev,
          prompt: "Check inbox, calendar, and weather.",
          spec: { kind: "daily", days: "weekdays", hour: 8, minute: 30, tz: "Europe/Madrid" },
        },
        snap2,
      );
      assert.ok(updAct);
      let updatedId = "";
      const snap3 = await applyBotConfigAction(dir, snap2, updAct, {
        onUpdateRoutine: async (def) => {
          updatedId = def.id;
        },
      });
      assert.equal(updatedId, "morning");
      assert.equal(snap3.notice, "Saved Morning");
      assert.equal(snap3.routineDetail?.prompt, "Check inbox, calendar, and weather.");
      assert.deepEqual(snap3.routines[0]?.spec, {
        kind: "daily",
        days: "weekdays",
        hour: 8,
        minute: 30,
        tz: "Europe/Madrid",
      });

      // conflict check rejects stale baseRev without overwriting
      const staleAct = parseIncomingBotConfigAction(
        {
          v: 1,
          seq: 3,
          action: "update_routine",
          id: "morning",
          baseRev: snap2.routineDetail!.rev,
          prompt: "Stale overwrite",
        },
        snap3,
      );
      assert.ok(staleAct);
      const snap4 = await applyBotConfigAction(dir, snap3, staleAct, {});
      assert.match(snap4.notice ?? "", /changed on disk/i);
      assert.equal(snap4.routineDetail?.prompt, "Check inbox, calendar, and weather.");

      // revoke_permission fires callback
      const revAct = parseIncomingBotConfigAction({ v: 1, seq: 1, action: "revoke_permission", id: "allow_1234" }, snap1);
      assert.ok(revAct);
      let revokedId = "";
      const snapRev = await applyBotConfigAction(dir, snap1, revAct, {
        onRevokePermission: async (id) => {
          revokedId = id;
          return { notice: "Revoked Read T3 threads", permissions: [] };
        },
      });
      assert.equal(revokedId, "allow_1234");
      assert.equal(snapRev.permissions, undefined);
      assert.equal(snapRev.notice, "Revoked Read T3 threads");

      // Worst-case size budget: 12 routines with long errors/summaries + 20 permissions + routineDetail <= 8,192 B
      const bigDir = mkdtempSync(join(tmpdir(), "minai-cfg-budget-"));
      try {
        mkdirSync(join(bigDir, "routines"), { recursive: true });
        const routineStates: Record<string, any> = {};
        for (let i = 0; i < 12; i += 1) {
          const id = `routine-${String(i).padStart(2, "0")}`;
          writeFileSync(
            join(bigDir, "routines", `${id}.md`),
            `---\nid: ${id}\nenabled: true\nschedule: daily 08:30 Europe/Madrid\n---\n${"Prompt summary text ".repeat(40)}\n`,
          );
          routineStates[id] = {
            nextAt: Date.parse("2026-12-29T08:30:00.000Z"),
            lastAt: Date.parse("2026-12-28T08:30:00.000Z"),
            runs: 10,
            lastStatus: "error",
            lastError: "Timeout error while contacting upstream service ".repeat(4),
            failStreak: 2,
          };
        }
        const manyPerms = Array.from({ length: 20 }, (_, i) => ({
          id: `allow_${String(i).padStart(4, "0")}`,
          label: `Allow permission number ${i} with descriptive label`,
          grantedAt: "2026-12-28T10:00:00.000Z",
        }));
        const bigSnap = buildWorkspaceConfigSnapshot(bigDir, {
          seq: 1,
          title: "El Llop settings",
          permissions: manyPerms,
          routineStates,
          routineDetailId: "routine-00",
        });
        const bigBytes = Buffer.byteLength(
          JSON.stringify(buildBotConfigEnvelope(bigSnap, { isOpening: true })),
          "utf8",
        );
        assert.ok(bigBytes <= MAX_BOT_CONFIG_UPDATE_BYTES, `expected <= 8192 bytes, got ${bigBytes}`);
      } finally {
        rmSync(bigDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps multi-time daily routine schedules <= 60 chars and omits v1 spec so card edits do not wipe times", async () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-cfg-multidaily-"));
    try {
      mkdirSync(join(dir, "routines"), { recursive: true });
      writeFileSync(
        join(dir, "routines", "cau-sync.md"),
        "---\nid: cau-sync\nenabled: true\nschedule: weekdays 09:00,10:00,11:00,12:00,13:00,14:00 Europe/Madrid\n---\nSync El Cau.\n",
      );
      const snap = buildWorkspaceConfigSnapshot(dir, { seq: 1, title: "El Llop settings" });
      assert.equal(snap.routines.length, 1);
      const r = snap.routines[0]!;
      assert.ok(r.schedule && Array.from(r.schedule).length <= 60, `got schedule "${r.schedule}"`);
      assert.equal(r.spec, undefined);

      // Editing the prompt from the card without spec preserves the multi-time schedule on disk
      const env = buildBotConfigEnvelope(snap, { isOpening: true });
      assert.equal(env.payload.routines.length, 1);
      const updated = await applyBotConfigAction(
        dir,
        snap,
        { action: "update_routine", seq: 1, id: "cau-sync", baseRev: r.rev!, prompt: "Sync El Cau v2." },
      );
      assert.equal(updated.routines[0]!.schedule, r.schedule);
      const rawAfter = readFileSync(join(dir, "routines", "cau-sync.md"), "utf8");
      assert.match(rawAfter, /schedule: weekdays 09:00,10:00,11:00,12:00,13:00,14:00 Europe\/Madrid/);
      assert.match(rawAfter, /Sync El Cau v2\./);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("canonicalJson ignores object key order so syncSlashCommands does not re-emit identical bot-config snapshots", () => {
    const fromBuilder = [
      { id: "model", label: "Model", kind: "select", value: "neon", options: ["neon", "helium"] },
      { id: "allow_1", label: "Allow", kind: "toggle", value: true, extra: undefined },
    ];
    const fromStored = [
      { id: "model", kind: "select", label: "Model", options: ["neon", "helium"], value: "neon" },
      { kind: "toggle", id: "allow_1", value: true, label: "Allow" },
    ];
    assert.equal(canonicalJson(fromBuilder), canonicalJson(fromStored));
  });
});
