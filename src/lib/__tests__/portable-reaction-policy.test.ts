import { describe, expect, it } from "vitest";
import { normalizePortableReaction, portableReactionHistory, portableReactionHasLiveParent } from "../portable-reaction-policy";
import { validateBackupStructure } from "../backup-validation";
import { lifecycleRowsForRestore } from "../backup-merge-policy";
import type { LifecycleRecord, StoredMessage } from "../dexie-db";
const parent: StoredMessage = {id:"m",from:"alice",to:"bob",text:"hello",timestamp:1,status:"read"};
const reaction: LifecycleRecord = {key:'["reaction","bob","m","alice"]',chatKey:"reaction::bob",messageId:"m",updatedAt:2,
  data:{reactorId:"alice",emoji:"👍",outboundPending:true,outboundEventId:"old-event"}};
describe("portable reaction history cannot dispatch stale events",()=>{
  it("keeps historical emoji and revision but removes all dispatch authority",()=>{
    const inert=normalizePortableReaction(reaction);
    expect(inert.data).toEqual({reactorId:"alice",emoji:"👍",outboundPending:false});
    expect(inert.updatedAt).toBe(2);
    expect(normalizePortableReaction({...reaction,data:{...reaction.data,emoji:null}}).data.emoji).toBeNull();
    expect(reaction.data.outboundPending).toBe(true);
  });
  it("requires the actual live parent and its participants, not an archive claim",()=>{
    expect(portableReactionHasLiveParent(reaction,parent,false,10)).toBe(true);
    expect(portableReactionHasLiveParent(reaction,parent,true,10)).toBe(false);
    expect(portableReactionHasLiveParent(reaction,{...parent,deleteAt:9},false,10)).toBe(false);
    expect(portableReactionHasLiveParent(reaction,{...parent,from:"other",to:"bob"},false,10)).toBe(false);
    expect(portableReactionHistory([reaction],[],10)).toEqual([]);
    expect(portableReactionHistory([reaction],[parent],10)).toEqual([normalizePortableReaction(reaction)]);
  });
  it("preserves existing live reaction state instead of restoring an old choice",()=>{
    expect(lifecycleRowsForRestore([normalizePortableReaction(reaction)],new Set([reaction.key]))).toEqual([]);
  });
  it("validates canonical reaction rows before backup import starts",()=>{
    const dump={schemaVersion:3,createdAt:1,contacts:[],messages:[parent],outbox:[],blobs:[]};
    expect(()=>validateBackupStructure({...dump,lifecycle:[reaction]})).not.toThrow();
    for(const bad of [{...reaction,key:"foreign"},{...reaction,updatedAt:0},
      {...reaction,data:{...reaction.data,emoji:""}},{...reaction,data:{...reaction.data,reactorId:"other"}}])
      expect(()=>validateBackupStructure({...dump,lifecycle:[bad]})).toThrow("Invalid portable reaction");
  });
});
