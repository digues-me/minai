import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { C } from "@deltachat/jsonrpc-client";
import { evaluateChatMembership, type ChatMembershipSnapshot } from "../src/deltachat.ts";

const SELF = C.DC_CONTACT_ID_SELF;
const MARC = 10;
const MARC_ALT = 11;
const OUTSIDER = 99;

const ALLOWED = new Set(["marc@example.org", "marc2@example.org"]);
const ADDRS: Record<number, string> = {
  [MARC]: "Marc@Example.org",
  [MARC_ALT]: "marc2@example.org",
  [OUTSIDER]: "stranger@evil.org",
};
const addrOf = (id: number) => ADDRS[id];

function baseChat(overrides: Partial<ChatMembershipSnapshot>): ChatMembershipSnapshot {
  return {
    chatType: "Group",
    selfInGroup: true,
    contactIds: [SELF, MARC],
    pastContactIds: [],
    isContactRequest: false,
    isDeviceChat: false,
    isSelfTalk: false,
    name: "Comptabilitat",
    ...overrides,
  };
}

describe("evaluateChatMembership", () => {
  it("allows 1:1 Single chat with an allowlisted contact", () => {
    const res = evaluateChatMembership(
      baseChat({ chatType: "Single", contactIds: [MARC], selfInGroup: false, name: "Marc" }),
      addrOf,
      ALLOWED,
    );
    assert.deepEqual(res, {
      kind: "single",
      contactId: MARC,
      addr: "marc@example.org",
      chatName: "Marc",
    });
  });

  it("rejects 1:1 Single chat with an outsider", () => {
    const res = evaluateChatMembership(
      baseChat({ chatType: "Single", contactIds: [OUTSIDER], selfInGroup: false }),
      addrOf,
      ALLOWED,
    );
    assert.equal(res, null);
  });

  it("allows a private 2-member Group containing strictly SELF + one allowlisted peer", () => {
    const res = evaluateChatMembership(baseChat({}), addrOf, ALLOWED);
    assert.deepEqual(res, {
      kind: "topic",
      contactId: MARC,
      addr: "marc@example.org",
      chatName: "Comptabilitat",
    });
  });

  it("rejects a Group containing a 3rd outsider contact", () => {
    const res = evaluateChatMembership(
      baseChat({ contactIds: [SELF, MARC, OUTSIDER] }),
      addrOf,
      ALLOWED,
    );
    assert.equal(res, null);
  });

  it("rejects a Group containing 2 allowlisted contacts + SELF (strictly 2 members)", () => {
    const res = evaluateChatMembership(
      baseChat({ contactIds: [SELF, MARC, MARC_ALT] }),
      addrOf,
      ALLOWED,
    );
    assert.equal(res, null);
  });

  it("permanently quarantines a Group if an outsider was ever in pastContactIds", () => {
    const res = evaluateChatMembership(
      baseChat({ contactIds: [SELF, MARC], pastContactIds: [OUTSIDER] }),
      addrOf,
      ALLOWED,
    );
    assert.equal(res, null);
  });

  it("allows a Group when pastContactIds only contains allowlisted contacts or SELF", () => {
    const res = evaluateChatMembership(
      baseChat({ contactIds: [SELF, MARC], pastContactIds: [SELF, MARC] }),
      addrOf,
      ALLOWED,
    );
    assert.equal(res?.kind, "topic");
  });

  it("rejects a Group when selfInGroup is false or SELF is missing", () => {
    assert.equal(evaluateChatMembership(baseChat({ selfInGroup: false }), addrOf, ALLOWED), null);
    assert.equal(evaluateChatMembership(baseChat({ contactIds: [MARC] }), addrOf, ALLOWED), null);
  });

  it("rejects contact requests, device chats, self-talk, and broadcasts", () => {
    assert.equal(evaluateChatMembership(baseChat({ isContactRequest: true }), addrOf, ALLOWED), null);
    assert.equal(evaluateChatMembership(baseChat({ isDeviceChat: true }), addrOf, ALLOWED), null);
    assert.equal(evaluateChatMembership(baseChat({ isSelfTalk: true }), addrOf, ALLOWED), null);
    assert.equal(evaluateChatMembership(baseChat({ chatType: "OutBroadcast" }), addrOf, ALLOWED), null);
    assert.equal(evaluateChatMembership(baseChat({ chatType: "InBroadcast" }), addrOf, ALLOWED), null);
  });
});
