import { describe, expect, it } from "vitest";
import { lifecycleRowsForRestore, isIrreversiblePrivacyMarker, lifecycleRowsToPurgeForDeletedMessages } from "../backup-merge-policy";

const removed = {
  key:'["deleted-message","a"]', chatKey:"deleted-message-local",
  messageId:"a", data:{deleted:true},
};
const consumed = {
  key:"consumed-media::file", chatKey:"consumed-media",
  messageId:"file", data:{consumed:true},
};
const ordinary = {
  key:"reaction::peer::a",chatKey:"reaction::peer",
  messageId:"a",data:{emoji:"✅"},
};

describe("monotonic merge of portable backups", () => {
  it("applies restored deletions even if local DB has same lifecycle key", () => {
    expect(lifecycleRowsForRestore([removed,consumed],new Set([removed.key,consumed.key])))
      .toEqual([removed,consumed]);
  });
  it("does not overwrite newer device-specific mutable state", () => {
    expect(lifecycleRowsForRestore([ordinary],new Set([ordinary.key]))).toEqual([]);
    expect(lifecycleRowsForRestore([ordinary],new Set())).toEqual([ordinary]);
  });
  it("never treats a forged key or unconfirmed flag as an irreversible marker", () => {
    expect(isIrreversiblePrivacyMarker({...consumed,key:"other"})).toBe(false);
    expect(isIrreversiblePrivacyMarker({...consumed,data:{consumed:false}})).toBe(false);
    expect(isIrreversiblePrivacyMarker({...removed,messageId:"other"})).toBe(false);
    expect(isIrreversiblePrivacyMarker(ordinary)).toBe(false);
  });
});

describe("restore deletion erases stale mutable lifecycle state", () => {
  it("removes backed-up edits, reactions but keeps the irreversible tombstone", () => {
    const edited = {
      key:"peer::a",chatKey:"peer",messageId:"a",
      data:{editedText:"previous secret"},
    };
    const reaction = {...ordinary, key:"reaction::peer::a",data:{emoji:"👍",outboundEventId:"ev"}};
    const other = {...ordinary,key:"reaction::peer::b",messageId:"b"};
    const rows=[removed,edited,reaction,other];
    const stale = lifecycleRowsToPurgeForDeletedMessages(rows,new Set(["a"]));
    expect(stale).toEqual([edited,reaction]);
    expect(stale).not.toContain(removed);
    expect(stale).not.toContain(other);
  });
  it("retains consumed markers and unrelated messages", () => {
    const sameConsumed={...consumed,messageId:"a"};
    expect(lifecycleRowsToPurgeForDeletedMessages([sameConsumed,ordinary],new Set(["a"])))
      .toEqual([ordinary]);
    expect(lifecycleRowsToPurgeForDeletedMessages([ordinary],new Set())).toEqual([]);
  });
});

describe("restore trusts canonical current privacy marker keys only", () => {
  it("ignores mismatched local row identifiers but honors true tombstones", () => {
    const invalid = [
      { ...removed, key: "unrelated" },
      { ...removed, messageId: "other" },
      { ...consumed, key: "consumed-media::other" },
      { ...consumed, messageId: "other" },
    ];
    expect(invalid.filter(isIrreversiblePrivacyMarker)).toEqual([]);
    expect([removed, consumed].filter(isIrreversiblePrivacyMarker))
      .toEqual([removed, consumed]);
  });
});


import { backupHistoryParentIds } from "../backup-merge-policy";
describe("lifecycle-only restore checks durable message deletion", () => {
  it("includes edit-only and pin-only archives in canonical tombstone lookups", () => {
    const edit = {key:"peer::edited",chatKey:"peer",messageId:"edited",data:{editedText:"private"}};
    const pin = {key:"peer::pinned",chatKey:"peer",messageId:"pinned",data:{isPinned:true}};
    const reaction = {...ordinary,messageId:"reacted"};
    expect(backupHistoryParentIds([{id:"body"},{id:"edited"}],[edit,pin,reaction]))
      .toEqual(["body","edited","pinned","reacted"]);
    expect(backupHistoryParentIds([], [edit,pin])).toEqual(["edited","pinned"]);
  });
  it("does not confuse contact and file identifiers with message parents", () => {
    const unrelated = ["consumed-media","deleted-message-local","remote-profile",
      "removed-contact-local","history-protection-local"].map(chatKey=>({
        key:chatKey,chatKey,messageId:"not-a-message",data:{},
      }));
    expect(backupHistoryParentIds([],unrelated)).toEqual([]);
  });
});


describe("independent lifecycle namespaces survive message deletion and restore", () => {
  it("preserves contact revocation, profile and privacy state sharing a message ID", () => {
    const independent = [
      {key:'["removed-contact","a"]',chatKey:"removed-contact-local"},
      {key:"profile::a",chatKey:"remote-profile"},
      {key:"history-protection::local::a",chatKey:"history-protection-local"},
      {key:"history-protection::remote::a",chatKey:"history-protection-remote"},
    ].map(row=>({...row,messageId:"a",data:{}}));
    expect(lifecycleRowsToPurgeForDeletedMessages([...independent,ordinary],new Set(["a"]))).toEqual([ordinary]);
    expect(backupHistoryParentIds([],independent)).toEqual([]);
    const damaged = independent.map(row=>({...row,chatKey:"wrong-index"}));
    expect(lifecycleRowsToPurgeForDeletedMessages(damaged,new Set(["a"]))).toEqual([]);
    expect(backupHistoryParentIds([],damaged)).toEqual([]);
  });
  it("preserves canonical deletion and consumption keys with a damaged secondary index", () => {
    const rows=[{...removed,chatKey:"wrong-index"},{...consumed,chatKey:"wrong-index",messageId:"a"}];
    expect(lifecycleRowsToPurgeForDeletedMessages(rows,new Set(["a"]))).toEqual([]);
  });
});
