import { describe, expect, it } from "vitest";
import { importLocalRecordKey } from "../local-record-crypto";
import { hasProtectedReaction, prepareStoredReaction, openStoredReaction, sameReactionSnapshot, needsReactionProtection } from "../protected-reaction";
import { decodePortableHistory } from "../backup-protected-history";
import { assertExportSnapshotSafe } from "../backup-snapshot-policy";
import { normalizePortableReaction } from "../portable-reaction-policy";
import { planReactionHandoff } from "../reaction-policy";
import type { LifecycleRecord } from "../dexie-db";
const row: LifecycleRecord = {key:'["reaction","bob","m","alice"]',chatKey:"reaction::bob",messageId:"m",updatedAt:2,
  data:{reactorId:"alice",emoji:"👍",outboundPending:true,outboundEventId:"event"}};
const key = (n:number)=>importLocalRecordKey(new Uint8Array(32).fill(n));
describe("authenticated reaction content at rest",()=>{
  it("encrypts both choices and removals while retaining queue authority",async()=>{
    const k=await key(1);
    for (const emoji of ["👍",null]) {
      const original={...row,data:{...row.data,emoji}};
      const sealed=await prepareStoredReaction(original,async()=>k);
      expect(sealed.data).not.toHaveProperty("emoji");
      expect(hasProtectedReaction(sealed)).toBe(true);
      expect(sealed.data.outboundEventId).toBe("event");
      expect(await openStoredReaction(sealed,async()=>k)).toEqual(original);
      const opened=await openStoredReaction({...sealed,data:{...sealed.data,outboundPending:false}},async()=>k);
      expect(planReactionHandoff(opened,"bob","alice","m","event",emoji,2,undefined)).toBe("complete");
    }
  });
  it("rejects wrong key, revision, peer or mixed plaintext",async()=>{
    const k=await key(2), sealed=await prepareStoredReaction(row,async()=>k);
    await expect(openStoredReaction(sealed,()=>key(3))).rejects.toThrow();
    await expect(openStoredReaction({...sealed,updatedAt:3},async()=>k)).rejects.toThrow();
    await expect(openStoredReaction({...sealed,key:'["reaction","other","m","alice"]',chatKey:"reaction::other"},async()=>k)).rejects.toThrow();
    await expect(openStoredReaction({...sealed,data:{...sealed.data,emoji:"🔥"}},async()=>k)).rejects.toThrow();
    await expect(openStoredReaction(sealed,async()=>null)).rejects.toThrow();
  });
  it("opens portable history and never exports a device-only envelope",async()=>{
    const k=await key(4), sealed=await prepareStoredReaction(row,async()=>k);
    const snapshot={contacts:[],messages:[],outbox:[],blobs:[],lifecycle:[sealed]};
    expect(()=>assertExportSnapshotSafe(snapshot)).toThrow(/Device-bound/);
    const decoded=await decodePortableHistory([], [sealed],async()=>k);
    expect(decoded.lifecycle).toEqual([row]);
    expect(normalizePortableReaction(decoded.lifecycle[0]).data.outboundPending).toBe(false);
  });
  it("detects legacy candidates, exact conflicts and damaged envelopes",()=>{
    expect(needsReactionProtection(row)).toBe(true);
    expect(needsReactionProtection({...row,key:"bad"})).toBe(false);
    expect(hasProtectedReaction({data:{sealedReactionEmoji:null}})).toBe(true);
    expect(sameReactionSnapshot(row,{...row,data:{...row.data,outboundPending:false}})).toBe(false);
    expect(sameReactionSnapshot(undefined,undefined)).toBe(true);
  });
});
