import {
  CAPABILITIES_DEFAULT_TTL_MS,
  capabilitiesSupport,
  mergeActiveDeviceCapabilities,
  type DeviceCapabilityEntry,
} from "agent-chat-controls";
import { decodeCapabilitiesFrame } from "webxdc-native";

/**
 * Advisory per-chat, per-device capability cache fed by ephemeral `0x01`
 * `capabilities` v1 frames on each 1:1 chat's `.presence.xdc` realtime topic.
 */
export class PeerCapabilitiesCache {
  readonly #entriesByChat = new Map<number, Map<string, DeviceCapabilityEntry>>();
  readonly #lastSeqByChatSid = new Map<string, number>();
  readonly #now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.#now = now;
  }

  ingestRealtimeFrame(chatId: number, data: Uint8Array): boolean {
    const decoded = decodeCapabilitiesFrame(data);
    if (!decoded) return false;
    const seqKey = `${chatId}:${decoded.sidHex}`;
    const prev = this.#lastSeqByChatSid.get(seqKey);
    if (prev !== undefined && decoded.n <= prev) return false;

    this.#lastSeqByChatSid.set(seqKey, decoded.n);
    const nowMs = this.#now();
    const ttlMs = decoded.event.ttlMs ?? CAPABILITIES_DEFAULT_TTL_MS;
    let bySid = this.#entriesByChat.get(chatId);
    if (!bySid) {
      bySid = new Map();
      this.#entriesByChat.set(chatId, bySid);
    }
    bySid.set(decoded.sidHex, {
      deviceId: decoded.sidHex,
      controls: decoded.event.controls,
      receivedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
    });
    return true;
  }

  getControls(chatId: number): Record<string, number[]> {
    const bySid = this.#entriesByChat.get(chatId);
    if (!bySid) return {};
    const nowMs = this.#now();
    for (const [sid, entry] of bySid) {
      if (entry.expiresAtMs <= nowMs) bySid.delete(sid);
    }
    return mergeActiveDeviceCapabilities(bySid.values(), nowMs);
  }

  supports(chatId: number, type: string, version: number): boolean {
    return capabilitiesSupport(this.getControls(chatId), type, version);
  }
}
