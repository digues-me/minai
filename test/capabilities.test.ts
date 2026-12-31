import test from "node:test";
import assert from "node:assert/strict";
import { encodeCapabilitiesFrame } from "webxdc-native";
import { PeerCapabilitiesCache } from "../src/capabilities.ts";

test("PeerCapabilitiesCache tracks per-chat per-device capabilities with monotonic n and TTL", () => {
  let nowMs = 5_000;
  const cache = new PeerCapabilitiesCache(() => nowMs);
  const sid1 = "11111111111111111111111111111111";
  const sid2 = "22222222222222222222222222222222";

  assert.equal(
    cache.ingestRealtimeFrame(
      10,
      encodeCapabilitiesFrame(sid1, 0, { v: 1, t: "capabilities", controls: { ask: [1], secret: [1], html: [1] }, ttlMs: 120_000 }),
    ),
    true,
  );
  // Stale/duplicate n ignored
  assert.equal(
    cache.ingestRealtimeFrame(
      10,
      encodeCapabilitiesFrame(sid1, 0, { v: 1, t: "capabilities", controls: { ask: [1] }, ttlMs: 120_000 }),
    ),
    false,
  );
  // Second device in same chat
  assert.equal(
    cache.ingestRealtimeFrame(
      10,
      encodeCapabilitiesFrame(sid2, 0, { v: 1, t: "capabilities", controls: { form: [1] }, ttlMs: 60_000 }),
    ),
    true,
  );

  assert.equal(cache.supports(10, "secret", 1), true);
  assert.equal(cache.supports(10, "form", 1), true);
  assert.equal(cache.supports(99, "secret", 1), false);

  nowMs += 70_000;
  assert.equal(cache.supports(10, "form", 1), false);
  assert.equal(cache.supports(10, "secret", 1), true);
});
