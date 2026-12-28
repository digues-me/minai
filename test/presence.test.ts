import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildPresenceEvent,
  encodeControlFrame,
  FRAME_TYPE_CONTROL,
  REALTIME_HEADER_BYTES,
} from "../src/presence.ts";

describe("minai presence v1 framing", () => {
  it("encodes valid presence events with a 21-byte header", () => {
    const built = buildPresenceEvent({
      kind: "thinking",
      label: "Reading notes...",
      ttlMs: 10000,
    });
    assert.equal(built.ok, true);
    if (!built.ok) return;
    const frame = encodeControlFrame("abcdef0123456789abcdef0123456789", 7, built.event);
    assert.equal(frame[0], FRAME_TYPE_CONTROL);
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    assert.equal(view.getUint32(17, false), 7);
    const decoded = JSON.parse(new TextDecoder().decode(frame.subarray(REALTIME_HEADER_BYTES)));
    assert.deepEqual(decoded, {
      v: 1,
      t: "presence",
      kind: "thinking",
      label: "Reading notes...",
      ttlMs: 10000,
    });
  });

  it("rejects out-of-range ttlMs and unknown kinds", () => {
    assert.equal(buildPresenceEvent({ kind: "invalid" }).ok, false);
    assert.equal(buildPresenceEvent({ kind: "thinking", ttlMs: 999 }).ok, false);
    assert.equal(buildPresenceEvent({ kind: "thinking", ttlMs: 15001 }).ok, false);
  });
});
