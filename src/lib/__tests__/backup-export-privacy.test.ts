import { describe, expect, it } from "vitest";
import { sanitizePortableExportPrivacy, withExpiredBackupMarkers, filterPrivateBackupOutbox } from "../backup-export-privacy";
import type { StoredMessage, LifecycleRecord, BlobRecord, OutboxRecord } from "../dexie-db";

const deletedFile = "once";
const ordinaryFile = "kept";
const baseMessage = (id: string, fileId: string): StoredMessage => ({
  id, from:"a.onion", to:"b.onion", text:"hello", timestamp:1,status:"read",
  media:{fileId,type:"image",name:"image.png",mimeType:"image/png",size:3,url:"blob:old-session"},
});
const blob = (fileId: string): BlobRecord => ({
  fileId, name:"image.png", mimeType:"image/png",size:3,
  data:new Blob([new Uint8Array([1,2,3])]),storedAt:1,
});
const marker = (id: string, canonical = true): LifecycleRecord => ({
  key: canonical ? `consumed-media::${id}` : "untrusted-key",
  chatKey:"consumed-media",messageId:id,data:{consumed:true},updatedAt:2,
});
describe("portable backup must not retain consumed media bytes", () => {
  it("excludes consumed Blob payloads and strips restored media previews", () => {
    const {messages,blobs} = sanitizePortableExportPrivacy(
      [baseMessage("m1",deletedFile),baseMessage("m2",ordinaryFile)],
      [marker(deletedFile)],
      [blob(deletedFile),blob(ordinaryFile)],
    );
    expect(blobs.map(x=>x.fileId)).toEqual([ordinaryFile]);
    expect(messages[0].media).toBeUndefined();
    expect(messages[0].oneTimeConsumed).toBe(true);
    expect((messages[1].media as {url:string}).url).toBe("");
  });
  it("does not archive deleted message plaintext, stale edits or orphaned media", () => {
    const erased = {
      ...baseMessage("erased", "old-secret"),
      text: "private deleted text", caption: "private caption",
      hiddenTranslation: "private translation",
    };
    const deleted: LifecycleRecord = {
      key:'["deleted-message","erased"]', chatKey:"deleted-message-local",
      messageId:"erased", data:{ deleted:true }, updatedAt:10,
    };
    const staleEdit: LifecycleRecord = {
      key:"peer::erased", chatKey:"peer", messageId:"erased",
      data:{ editedText:"private old edit" }, updatedAt:9,
    };
    const surviving = baseMessage("alive", "keep-file");
    const result = sanitizePortableExportPrivacy(
      [erased,surviving],[deleted,staleEdit],[blob("old-secret"),blob("keep-file")],
    );
    expect(result.messages.map((row) => row.id)).toEqual(["alive"]);
    expect(result.lifecycle).toEqual([deleted]);
    expect(result.blobs.map((row) => row.fileId)).toEqual(["keep-file"]);
    expect(JSON.stringify({ messages: result.messages, lifecycle: result.lifecycle }))
      .not.toContain("private");
    // Export must not mutate live IndexedDB snapshot objects.
    expect(erased.text).toBe("private deleted text");
  });
  it("retains media still referenced by another surviving message", () => {
    const deleted: LifecycleRecord = {
      key:'["deleted-message","erased"]', chatKey:"deleted-message-local",
      messageId:"erased", data:{ deleted:true }, updatedAt:10,
    };
    const result = sanitizePortableExportPrivacy(
      [baseMessage("erased","shared"),baseMessage("alive","shared")],
      [deleted], [blob("shared")],
    );
    expect(result.messages.map((row) => row.id)).toEqual(["alive"]);
    expect(result.blobs.map((row) => row.fileId)).toEqual(["shared"]);
  });
  it("refuses portable export with corrupt or mismatched irreversible rows", () => {
    const edited: LifecycleRecord = {
      key:"peer::m", chatKey:"peer", messageId:"m",
      data:{editedText:"legitimate"},updatedAt:1,
    };
    for (const bad of [
      {key:"wrong",chatKey:"deleted-message-local",messageId:"m",data:{deleted:true},updatedAt:2},
      {key:'["deleted-message","m"]',chatKey:"deleted-message-local",messageId:"m",data:{deleted:false},updatedAt:2},
      {key:"consumed-media::file",chatKey:"consumed-media",messageId:"file",data:{consumed:false},updatedAt:2},
      marker(deletedFile,false),
    ] as LifecycleRecord[]) {
      expect(() => sanitizePortableExportPrivacy(
        [baseMessage("m","media")], [bad,edited], [blob("media")],
      )).toThrow("Cannot export with corrupted privacy marker");
    }
  });
  it("preserves user media without irreversible tombstones", () => {
    const input=[baseMessage("m1",ordinaryFile)];
    const result=sanitizePortableExportPrivacy(input,[],[blob(ordinaryFile)]);
    expect(result.blobs).toHaveLength(1);
    expect(input[0].media).toBeDefined();
  });
});

describe("disappearing messages in portable archives", () => {
  const expired = { ...baseMessage("expired", "secret"), deleteAt: 100 };
  const live = { ...baseMessage("live", "live-file"), deleteAt: 101 };
  const reaction: LifecycleRecord = {
    key: "reaction-row", chatKey: "reaction::peer", messageId: "expired",
    data: { outboundEventId: "reaction-event", emoji: "👍" }, updatedAt: 90,
  };
  const queued = (id: string, kind: OutboxRecord["kind"]): OutboxRecord => ({
    id, kind, peer: "peer", frame: "sealed", status: "pending", attempts: 0,
    nextAttemptAt: 100, createdAt: 1, updatedAt: 1,
  });
  it("omits expired plaintext, edits, reactions and unshared binary at exact deadline", () => {
    const edit: LifecycleRecord = {
      key: "edit", chatKey: "chat", messageId: "expired",
      data: { editedText: "private edit" }, updatedAt: 90,
    };
    const result = sanitizePortableExportPrivacy([expired, live], [edit, reaction],
      [blob("secret"), blob("live-file")], 100);
    expect(result.messages.map(m => m.id)).toEqual(["live"]);
    expect(result.blobs.map(b => b.fileId)).toEqual(["live-file"]);
    expect(result.lifecycle).toEqual([{
      key: '["deleted-message","expired"]', chatKey: "deleted-message-local",
      messageId: "expired", data: { deleted: true, deletedAt: 100 }, updatedAt: 100,
    }]);
    expect(expired.text).toBe("hello");
  });
  it("preserves shared media and existing canonical deletion markers", () => {
    const markers = withExpiredBackupMarkers([expired], [], 100);
    const result = sanitizePortableExportPrivacy(
      [expired, baseMessage("survivor", "secret")], markers, [blob("secret")], 200);
    expect(result.lifecycle).toEqual(markers);
    expect(result.blobs).toHaveLength(1);
    expect(result.messages.map(m => m.id)).toEqual(["survivor"]);
  });
  it("removes only expired/deleted message and reaction frames from new archives", () => {
    const safe = sanitizePortableExportPrivacy([expired, live], [reaction], [], 100);
    const frames = [queued("expired", "text_message"), queued("reaction-event", "message_reaction"),
      queued("live", "text_message"), queued("other", "profile_update")];
    expect(filterPrivateBackupOutbox(frames, [reaction], safe.lifecycle)).toEqual(frames.slice(2));
  });
  it("creates portable markers for restore without mutating source rows", () => {
    const original: LifecycleRecord[] = [reaction];
    const marked = withExpiredBackupMarkers([expired, live], original, 100);
    expect(marked).toHaveLength(2);
    expect(original).toEqual([reaction]);
    expect(withExpiredBackupMarkers([expired, live], marked, 100)).toEqual(marked);
    expect(() => withExpiredBackupMarkers([expired], [], NaN)).toThrow();
  });
});

it("does not export security keys disguised as ordinary lifecycle rows", () => {
  for (const key of ['["deleted-message","m"]', "consumed-media::file",
    '["removed-contact","peer"]', '["reaction","peer","m","peer"]', "profile::peer"]) {
    const row: LifecycleRecord = {key,chatKey:"ordinary",messageId:"m",updatedAt:2,data:{}};
    expect(() => sanitizePortableExportPrivacy([baseMessage("m","file")],[row],[]))
      .toThrow("Cannot export with corrupted privacy marker");
  }
});

import { withConsumedBackupMarkers } from "../backup-export-privacy";
it("upgrades legacy consumed flags to a canonical portable marker and excludes all shared copies",()=>{
  const consumed: StoredMessage={...baseMessage("old","used"),oneTimeConsumed:true};
  const shared=baseMessage("shared","used"),live=baseMessage("live","other");
  const result=sanitizePortableExportPrivacy([consumed,shared,live],[],[blob("used"),blob("other")],100);
  expect(result.lifecycle).toEqual([{key:"consumed-media::used",chatKey:"consumed-media",messageId:"used",data:{consumed:true,consumedAt:100},updatedAt:100}]);
  expect(result.blobs.map(b=>b.fileId)).toEqual(["other"]);
  expect(result.messages.slice(0,2).every(m=>m.oneTimeConsumed===true && m.media===undefined)).toBe(true);
  expect(consumed.media).toBeDefined();
  expect(withConsumedBackupMarkers([consumed],result.lifecycle,200)).toEqual(result.lifecycle);
  expect(withConsumedBackupMarkers([live],[],100)).toEqual([]);
});

import { createRemovedContactMarker } from "../contact-removal-policy";
import { onionFromPublicKey } from "../onion-id";
it("does not copy obsolete encrypted profile announcements for removed contacts into new archives",()=>{
  const peer=onionFromPublicKey(new Uint8Array(32).fill(1));
  const other=onionFromPublicKey(new Uint8Array(32).fill(2));
  const marker=createRemovedContactMarker(peer,100);
  const frame:OutboxRecord={id:"profile",peer,kind:"profile_update",frame:"sealed",status:"pending",attempts:0,nextAttemptAt:100,createdAt:1,updatedAt:1};
  const otherFrame={...frame,id:"other",peer:other};
  const deletion:OutboxRecord={...frame,id:"delete",kind:"message_lifecycle"};
  expect(filterPrivateBackupOutbox([frame,otherFrame,deletion],[marker],[marker])).toEqual([otherFrame,deletion]);
});
