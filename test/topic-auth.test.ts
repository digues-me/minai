import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { C } from "@deltachat/jsonrpc-client";
import { evaluateChatMembership, type ChatMembershipSnapshot } from "../src/deltachat.ts";

const SELF = C.DC_CONTACT_ID_SELF;
const MARC = 10;
const MARTA = 12;
const OUTSIDER = 99;

const ALLOWED = new Set(["marc@example.org"]);
const ADDRS: Record<number, string> = {
  [MARC]: "Marc@Example.org",
  [MARTA]: "marta@example.org",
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
    name: "Casa",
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
      ownerContactIds: [MARC],
      approvedGuestContactIds: [],
      pendingGuestContactIds: [],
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

  it("allows a private 2-member Group containing SELF + owner", () => {
    const res = evaluateChatMembership(baseChat({}), addrOf, ALLOWED);
    assert.deepEqual(res, {
      kind: "topic",
      contactId: MARC,
      addr: "marc@example.org",
      chatName: "Casa",
      ownerContactIds: [MARC],
      approvedGuestContactIds: [],
      pendingGuestContactIds: [],
    });
  });

  it("marks an unapproved 3rd member (e.g. Marta before approval) as pendingGuest while keeping owner active", () => {
    const res = evaluateChatMembership(
      baseChat({ contactIds: [SELF, MARC, MARTA] }),
      addrOf,
      ALLOWED,
    );
    assert.ok(res);
    assert.deepEqual(res.ownerContactIds, [MARC]);
    assert.deepEqual(res.approvedGuestContactIds, []);
    assert.deepEqual(res.pendingGuestContactIds, [MARTA]);
  });

  it("allows an approved guest (e.g. Marta after owner approval) in the group", () => {
    const res = evaluateChatMembership(
      baseChat({ contactIds: [SELF, MARC, MARTA] }),
      addrOf,
      ALLOWED,
      new Set(["marta@example.org"]),
    );
    assert.ok(res);
    assert.deepEqual(res.ownerContactIds, [MARC]);
    assert.deepEqual(res.approvedGuestContactIds, [MARTA]);
    assert.deepEqual(res.pendingGuestContactIds, []);
  });

  it("rejects a Group that does NOT contain any allowlisted owner (stranger-only group)", () => {
    const res = evaluateChatMembership(
      baseChat({ contactIds: [SELF, OUTSIDER] }),
      addrOf,
      ALLOWED,
    );
    assert.equal(res, null);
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
