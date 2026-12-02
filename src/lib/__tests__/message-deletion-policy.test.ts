import { describe, expect, it } from "vitest";
import { unreferencedFileIds } from "../message-deletion-policy";
import {
  deletedMessageKey, findUnreferencedMedia, isDeletedMessageRecord, messageMediaFileId,
} from "../message-deletion-policy";
describe("local deletion and Tor replay defense", () => {
  it("retains explicit tombstones for messages even after text/media removal", () => {
    expect(deletedMessageKey("msg")).toBe('["deleted-message","msg"]');
    expect(deletedMessageKey("msg")).not.toBe(deletedMessageKey("other"));
    expect(isDeletedMessageRecord({ deleted: true })).toBe(true);
    expect(isDeletedMessageRecord({ deleted: false })).toBe(false);
    expect(() => deletedMessageKey("")).toThrow();
    expect(() => deletedMessageKey("id\\u0000")).not.toThrow();
    expect(() => deletedMessageKey("id\u0000")).toThrow();
  });
  it("removes only orphaned files, not forwarded/shared attachments", () => {
    const removed = [{ media: { fileId: "f1" } }, { media: { fileId: "f2" } },
      { media: { fileId: "f2" } }, { media: null }];
    const remaining = [{ media: { fileId: "f2" } }];
    expect(findUnreferencedMedia(removed, remaining)).toEqual(["f1"]);
    expect(messageMediaFileId({ media: { fileId: 42 } })).toBeNull();
  });
});

import { mergedDeletionIds } from "../message-deletion-policy";
describe("tombstones across a non-destructive backup merge", () => {
  it("preserves current and restored deletes for existing messages", () => {
    const ids=mergedDeletionIds([{messageId:"local",data:{deleted:true}}],
      [{messageId:"restored",data:{deleted:true}},{messageId:"ignored",data:{deleted:false}}]);
    expect([...ids].sort()).toEqual(["local","restored"]);
    expect(ids.has("ignored")).toBe(false);
  });
});

import { redactLocalMessage } from "../message-deletion-policy";
describe("delete for me removes private plaintext while keeping placeholder identity", () => {
  it("scrubs text, edit caption and attachment without losing the message ID", () => {
    const message = {
      id: "important", text: "private text", caption: "secret caption",
      media: {fileId:"secret-file"}, from:"self", to:"peer", timestamp:200,
    };
    const redacted = redactLocalMessage(message);
    expect(redacted).toEqual({
      id:"important", text:"", from:"self", to:"peer", timestamp:200,
    });
    expect(message.text).toBe("private text");
  });
});

describe("remote deletion body erasure", () => {
  it("preserves the message identity but never retains body or attached media", () => {
    const input={id:"signed",text:"private",media:{fileId:"file"},caption:"secret",timestamp:300};
    const erased=redactLocalMessage(input);
    expect(erased.id).toBe("signed");
    expect(erased.timestamp).toBe(300);
    expect(erased.text).toBe("");
    expect(erased.media).toBeUndefined();
    expect(erased.caption).toBeUndefined();
  });
});

import { unusedBackupMedia } from "../message-deletion-policy";
describe("backup resurrection of previously deleted attachments", () => {
  it("rejects media solely referenced by a tombstoned backup message", () => {
    const messages = [{ id:"erased",media:{fileId:"old-secret"} },
      {id:"alive",media:{fileId:"kept"}}];
    expect(unusedBackupMedia(messages,new Set(["erased"]))).toEqual(["old-secret"]);
  });
  it("preserves legitimately shared attachments referenced by surviving messages", () => {
    const messages = [{id:"erased",media:{fileId:"shared"}},
      {id:"alive",media:{fileId:"shared"}}];
    expect(unusedBackupMedia(messages,new Set(["erased"]))).toEqual([]);
    expect(unusedBackupMedia([messages[0]],new Set(["erased"]),[{media:{fileId:"shared"}}])).toEqual([]);
  });
});

describe("deleted-message shell does not leak unknown private data", () => {
  it("drops translations, audio transcripts, replies and newly introduced fields", () => {
    const raw = {
      id:"m",from:"alice",to:"bob",timestamp:1,status:"delivered",text:"secret",
      translatedText:"секрет", transcription:"voice secret",
      replyPreview:"quoted secret", futureSecretPayload:"hidden",
      media:{fileId:"file"},caption:"caption secret",
    };
    const shell = redactLocalMessage(raw);
    expect(shell).toEqual({
      id:"m",from:"alice",to:"bob",timestamp:1,status:"delivered",text:"",
    });
    expect(JSON.stringify(shell)).not.toContain("secret");
  });
});

import { deletedLifecycleShell } from "../message-deletion-policy";
describe("local deletion lifecycle cannot retain prior plaintext", () => {
  it("whitelists tombstone fields while dropping previous edits and unknown private data", () => {
    const prior={deletedFor:["other"],deletedForEveryone:true,editedText:"SECRET",
      transcript:"SECRET AUDIO",pinnedBy:"other",remoteUpdatedAt:5};
    const shell=deletedLifecycleShell(prior,"m","self",12);
    expect(shell).toEqual({messageId:"m",deletedFor:["other","self"],
      deletedForEveryone:true,updatedAt:12,remoteUpdatedAt:5});
    expect(JSON.stringify(shell)).not.toContain("SECRET");
  });
});

import { isExpectedIncomingAttachment } from "../message-deletion-policy";
describe("late Tor media after local message deletion", () => {
  const message={from:"sender",to:"recipient",media:{fileId:"f_secret"}};
  it("only stores a received file belonging to the authenticated message", () => {
    expect(isExpectedIncomingAttachment(message,"sender","recipient","f_secret")).toBe(true);
    expect(isExpectedIncomingAttachment(message,"other","recipient","f_secret")).toBe(false);
    expect(isExpectedIncomingAttachment(message,"sender","other","f_secret")).toBe(false);
    expect(isExpectedIncomingAttachment({...message,media:undefined},"sender","recipient","f_secret")).toBe(false);
    expect(isExpectedIncomingAttachment(message,"sender","recipient","other")).toBe(false);
  });
});

// A signed message's metadata must match the chunk-assembled attachment.
import { matchesReceivedAttachmentMetadata } from "../message-deletion-policy";
describe("received Tor media cannot override signed message metadata", () => {
  const message = { from:"sender", to:"recipient", media:{
    fileId:"file", name:"image.png", mimeType:"image/png", size:1024,
  } };
  it("accepts only an exact match of file identity, MIME, name and byte size", () => {
    expect(matchesReceivedAttachmentMetadata(message,"sender","recipient","file","image.png","image/png",1024)).toBe(true);
    expect(matchesReceivedAttachmentMetadata(message,"sender","recipient","file","image.png","image/png",2048)).toBe(false);
    expect(matchesReceivedAttachmentMetadata(message,"sender","recipient","file","image.svg","image/png",1024)).toBe(false);
    expect(matchesReceivedAttachmentMetadata(message,"sender","recipient","file","image.png","text/html",1024)).toBe(false);
    expect(matchesReceivedAttachmentMetadata(message,"forged","recipient","file","image.png","image/png",1024)).toBe(false);
    expect(matchesReceivedAttachmentMetadata(message,"sender","recipient","wrong","image.png","image/png",1024)).toBe(false);
    expect(matchesReceivedAttachmentMetadata(message,"sender","recipient","file","image.png","image/png",NaN)).toBe(false);
  });
});

import { matchesIncomingChunkManifest } from "../message-deletion-policy";
describe("signed Tor chunk manifest must match its parent message", () => {
  const msg = { from:"peer", to:"self", media:{
    fileId:"f", name:"sample.bin", mimeType:"application/octet-stream",
    size: 49155,
  } };
  it("accepts the expected two-part file manifest", () => {
    expect(matchesIncomingChunkManifest(msg,"peer","self","f","sample.bin",
      "application/octet-stream",2,48*1024)).toBe(true);
  });
  it("rejects spoofed name, MIME, number of chunks and participants", () => {
    expect(matchesIncomingChunkManifest(msg,"peer","self","f","sample.bin",
      "application/octet-stream",3,48*1024)).toBe(false);
    expect(matchesIncomingChunkManifest(msg,"peer","self","f","evil.html",
      "application/octet-stream",2,48*1024)).toBe(false);
    expect(matchesIncomingChunkManifest(msg,"peer","self","f","sample.bin",
      "text/html",2,48*1024)).toBe(false);
    expect(matchesIncomingChunkManifest(msg,"peer","other","f","sample.bin",
      "application/octet-stream",2,48*1024)).toBe(false);
    expect(matchesIncomingChunkManifest(msg,"peer","self","f","sample.bin",
      "application/octet-stream",2,0)).toBe(false);
  });
});

import { mayPersistIncomingChunk } from "../message-deletion-policy";
describe("atomic Tor chunk storage authorization", () => {
  it("never permits a late chunk after message deletion", () => {
    expect(mayPersistIncomingChunk({deleted:true},undefined)).toBe(false);
    expect(mayPersistIncomingChunk(undefined,{consumed:true})).toBe(false);
    expect(mayPersistIncomingChunk({deleted:false},{consumed:false})).toBe(true);
    expect(mayPersistIncomingChunk(undefined,undefined)).toBe(true);
  });
});

import { hasAuthorizedAttachmentParent } from "../message-deletion-policy";
describe("incoming shared attachments after independent message deletion", () => {
  const parents = [{ id: "deleted" }, { id: "alive" }, { id: "not-checked" }];
  it("accepts a second live signed parent without reviving the deleted one", async () => {
    const checked: string[] = [];
    const ok = await hasAuthorizedAttachmentParent(parents, async (parent) => {
      checked.push(parent.id);
      return mayPersistIncomingChunk(
        parent.id === "deleted" ? { deleted: true } : undefined,
        undefined,
      );
    });
    expect(ok).toBe(true);
    expect(checked).toEqual(["deleted", "alive"]);
  });
  it("rejects empty, all-deleted, and globally consumed media", async () => {
    expect(await hasAuthorizedAttachmentParent([], async () => true)).toBe(false);
    expect(await hasAuthorizedAttachmentParent(parents, async () => false)).toBe(false);
    expect(await hasAuthorizedAttachmentParent(parents, async () =>
      mayPersistIncomingChunk(undefined, { consumed: true }))).toBe(false);
  });
  it("propagates storage failures instead of treating unreadable tombstones as live", async () => {
    await expect(hasAuthorizedAttachmentParent(parents, async () => {
      throw new Error("IndexedDB transaction failed");
    })).rejects.toThrow("IndexedDB transaction failed");
  });
});


describe("memory bounded deletion and shared media preservation", () => {
  it("does not delete a Blob still shared with any surviving message", () => {
    expect(unreferencedFileIds(["shared","unique","unique",null],
      new Set(["shared"]))).toEqual(["unique"]);
    expect(unreferencedFileIds(["shared"], new Set(["shared"]))).toEqual([]);
  });
  it("handles deleted messages with no file without allocating other history", () => {
    expect(unreferencedFileIds([null,null], new Set())).toEqual([]);
  });
});

// Chunking is a pure operation; the database write itself is still atomic.
import { boundedRecordBatches } from "../message-deletion-policy";
describe("large chat deletion batches", () => {
  it("covers each ID exactly once without unbounded query lists", () => {
    const ids = Array.from({ length: 701 }, (_, i) => "m" + i);
    const batches = [...boundedRecordBatches(ids)];
    expect(batches.map((x) => x.length)).toEqual([256,256,189]);
    expect(batches.flat()).toEqual(ids);
  });
  it("rejects unsafe batch sizes", () => {
    expect(() => [...boundedRecordBatches([1],0)]).toThrow();
    expect(() => [...boundedRecordBatches([1],1025)]).toThrow();
  });
});

import { mayShareOutgoingAttachment } from "../message-deletion-policy";

describe("outgoing Tor attachment access after privacy events", () => {
  const message = { id: "m", from: "self", to: "peer", media: { fileId: "shared" } };
  const allow = (row: typeof message | undefined, deletion?: unknown,
    consumed?: unknown, revoked?: unknown) =>
    mayShareOutgoingAttachment(row, "self", "peer", "shared",
      deletion, consumed, revoked);
  it("requires a live signed sender-to-recipient reference", () => {
    expect(allow(message)).toBe(true);
    expect(allow(undefined)).toBe(false);
    expect(allow({ ...message, to: "unrelated" })).toBe(false);
    expect(allow({ ...message, from: "other" })).toBe(false);
    expect(allow({ ...message, media: { fileId: "unrelated" } })).toBe(false);
  });
  it("never resends a deleted, consumed or revoked attachment", () => {
    expect(allow(message, { data: { deleted: true } })).toBe(false);
    expect(allow(message, undefined, { data: { consumed: true } })).toBe(false);
    expect(allow(message, undefined, undefined, { data: { removed: true } })).toBe(false);
    expect(allow(message, undefined, undefined, { data: "corrupt" })).toBe(false);
    expect(allow(message, { data: "damaged" })).toBe(false);
    expect(allow(message, undefined, { data: "damaged" })).toBe(false);
    expect(allow(message)).toBe(true);
  });
});

import { mayPersistIncomingChunkFromRows } from "../message-deletion-policy";
describe("late signed media after irreversible removal", () => {
  it("refuses any existing deletion or consumed row including corrupt records", () => {
    expect(mayPersistIncomingChunkFromRows(undefined, undefined)).toBe(true);
    expect(mayPersistIncomingChunkFromRows({ data: { deleted: true } }, undefined)).toBe(false);
    expect(mayPersistIncomingChunkFromRows(undefined, { data: { consumed: true } })).toBe(false);
    expect(mayPersistIncomingChunkFromRows({ data: { deleted: false } }, undefined)).toBe(false);
    expect(mayPersistIncomingChunkFromRows(undefined, { data: "damaged" })).toBe(false);
  });
});

import { hasStoredDeletedMessageMarker, isCanonicalDeletedMarkerRow } from "../message-deletion-policy";
describe("corrupted stored deletion markers fail closed during legacy restore", () => {
  it("never turns a present row with deleted:false into permission to resend", () => {
    expect(hasStoredDeletedMessageMarker(undefined)).toBe(false);
    expect(hasStoredDeletedMessageMarker({ data: { deleted: false } })).toBe(true);
    expect(hasStoredDeletedMessageMarker({ data: null })).toBe(true);
  });
  it("matches canonical local marker keys without trusting a damaged payload", () => {
    expect(isCanonicalDeletedMarkerRow({
      key: deletedMessageKey("m1"), chatKey: "deleted-message-local",
      messageId: "m1", data: { deleted: false },
    })).toBe(true);
    expect(isCanonicalDeletedMarkerRow({
      key: deletedMessageKey("m1"), chatKey: "deleted-message-local",
      messageId: "m2", data: { deleted: true },
    })).toBe(false);
  });
});

describe("restore file retention after batch deletion without loading messages", () => {
  it("keeps a file shared by a living chat but removes deleted-only blobs", () => {
    const removed = ["orphan-file", "shared-file", "shared-file"];
    const referencedAfterDeletion = new Set(["shared-file"]);
    expect(unreferencedFileIds(removed, referencedAfterDeletion)).toEqual(["orphan-file"]);
    expect(unreferencedFileIds(removed, new Set())).toEqual(["orphan-file", "shared-file"]);
  });
});

import { mayRedactLocalMessageForChat, mayConsumeOneTimeMedia } from "../message-deletion-policy";
describe("chat-scoped delete-for-me cannot erase an unrelated chat", () => {
  const original = { from: "me", to: "friend" };
  it("permits only the actual conversation or absent delayed Tor message", () => {
    expect(mayRedactLocalMessageForChat(original, "me", "friend")).toBe(true);
    expect(mayRedactLocalMessageForChat(original, "friend", "me")).toBe(true);
    expect(mayRedactLocalMessageForChat(undefined, "me", "friend")).toBe(true);
    expect(mayRedactLocalMessageForChat(original, "me", "stranger")).toBe(false);
    expect(mayRedactLocalMessageForChat(original, "stranger", "friend")).toBe(false);
    expect(mayRedactLocalMessageForChat(original, "me", "me")).toBe(false);
  });
});
describe("one-time attachment consumption is bound to its signed conversation", () => {
  const m = { from: "author", to: "recipient",
    media: { fileId: "file" }, oneTimeView: true, oneTimeConsumed: false };
  it("rejects cross-chat consumption and already opened files", () => {
    expect(mayConsumeOneTimeMedia(m, "file", "author")).toBe(true);
    expect(mayConsumeOneTimeMedia(m, "file", "recipient")).toBe(true);
    expect(mayConsumeOneTimeMedia(m, "file", "unrelated")).toBe(false);
    expect(mayConsumeOneTimeMedia(m, "other", "author")).toBe(false);
    expect(mayConsumeOneTimeMedia({ ...m, oneTimeConsumed: true }, "file")).toBe(false);
    expect(mayConsumeOneTimeMedia({ ...m, oneTimeView: false }, "file")).toBe(false);
    expect(mayConsumeOneTimeMedia(undefined, "file")).toBe(false);
  });
});

describe("deleted parent cannot consume and reopen a one-time attachment", () => {
  const msg={from:"sender",to:"recipient",media:{fileId:"attachment"},
    oneTimeView:true,oneTimeConsumed:false};
  it("rejects any present deletion row in the same consume transaction", () => {
    expect(mayConsumeOneTimeMedia(msg,"attachment","recipient")).toBe(true);
    expect(mayConsumeOneTimeMedia(msg,"attachment","recipient",
      { data: { deleted: true } })).toBe(false);
    expect(mayConsumeOneTimeMedia(msg,"attachment","recipient",
      { data: { deleted: false } })).toBe(false);
    expect(mayConsumeOneTimeMedia(msg,"attachment","recipient",
      { data: "corrupt" })).toBe(false);
  });
});


it("does not authorize opening a single-use file with corrupted consumption state", () => {
  const msg={from:"sender",to:"recipient",media:{fileId:"file"},oneTimeView:true};
  expect(mayConsumeOneTimeMedia(msg,"file","recipient")).toBe(true);
  for (const value of [null, "false", 0, {}, true])
    expect(mayConsumeOneTimeMedia({...msg,oneTimeConsumed:value},"file","recipient")).toBe(false);
});
