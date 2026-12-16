import { describe, expect, it } from "vitest";
import { planReactionHandoff } from "../reaction-policy";
const row = { key: JSON.stringify(["reaction","peer","m","self"]), chatKey:"reaction::peer",
  messageId:"m", updatedAt:10, data:{reactorId:"self",outboundEventId:"event",outboundPending:true,emoji:"👍"} };
const frame = {id:"event",peer:"peer",kind:"message_reaction"};
const plan = (r: typeof row | undefined = row, q?: typeof frame) =>
  planReactionHandoff(r,"peer","self","m","event","👍",10,q);
describe("atomic reaction handoff decisions", () => {
  it("inserts a new intent and reuses existing ciphertext after an old interrupted handoff", () => {
    expect(plan(row)).toBe("insert");
    expect(plan(row,frame)).toBe("reuse");
  });
  it("never generates a second frame after durable handoff and ACK", () => {
    const committed = {...row,data:{...row.data,outboundPending:false}};
    expect(plan(committed,frame)).toBe("reuse");
    expect(plan(committed)).toBe("complete");
  });
  it("rejects replaced reactions, mismatched actor, timestamp, emoji and frame routes", () => {
    expect(()=>plan({...row,data:{...row.data,outboundEventId:"new"}})).toThrow();
    expect(()=>plan({...row,data:{...row.data,reactorId:"other"}})).toThrow();
    expect(()=>plan({...row,updatedAt:11})).toThrow();
    expect(()=>plan({...row,data:{...row.data,emoji:"❤️"}})).toThrow();
    expect(()=>plan(row,{...frame,peer:"other"})).toThrow();
    expect(()=>plan(row,{...frame,kind:"profile_update"})).toThrow();
  });
});


import { recoverReactionBatches } from "../reaction-policy";
describe("bounded restart reaction recovery", () => {
  it("uses four lanes and continues past a failed intent", async () => {
    let running = 0, peak = 0, errors = 0;
    const seen: number[] = [];
    const count = await recoverReactionBatches([1,2,3,4,5,6,7,8], () => true, async key => {
      running++;
      peak = Math.max(peak,running);
      seen.push(key);
      await Promise.resolve();
      running--;
      if (key === 3) throw Error("bad row");
      return key !== 5;
    }, () => { errors++; });
    expect(peak).toBe(4);
    expect(seen).toEqual([1,2,3,4,5,6,7,8]);
    expect(count).toBe(6);
    expect(errors).toBe(1);
  });
  it("does not start more intents after recovery admission is revoked", async () => {
    let active = true;
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const seen: number[] = [];
    const pending = recoverReactionBatches([1,2,3,4,5,6], () => active, async key => {
      seen.push(key);
      await wait;
      return false;
    }, () => {});
    expect(seen).toEqual([1,2,3,4]);
    active = false;
    release();
    expect(await pending).toBe(0);
    expect(seen).toEqual([1,2,3,4]);
  });
});

import { recoverPagedReactionIntents } from "../reaction-policy";
it("recovers bounded reaction pages and stops on revoked readiness",async()=>{
  const keys=Array.from({length:130},(_,i)=>JSON.stringify(["reaction","peer",String(i).padStart(3,"0"),"self"]));
  const reads:string[]=[];
  const seen:string[]=[];
  const read=async(after:string)=>{reads.push(after);return keys.filter(key=>key>after).slice(0,128);};
  expect(await recoverPagedReactionIntents(read,()=>true,async key=>{seen.push(key);return true;},()=>{})).toBe(130);
  expect(reads).toEqual(['["reaction",',keys[127]]);
  expect(seen).toEqual(keys);
  let active=true;
  expect(await recoverPagedReactionIntents(async()=>{active=false;return keys.slice(0,128);},()=>active,async()=>{throw Error("stale");},()=>{})).toBe(0);
});
it("rejects non-advancing or foreign reaction recovery pages",async()=>{
  const key='["reaction","peer","id","self"]';
  await expect(recoverPagedReactionIntents(async()=>[key,key],()=>true,async()=>true,()=>{})).rejects.toThrow();
  await expect(recoverPagedReactionIntents(async()=>["foreign"],()=>true,async()=>true,()=>{})).rejects.toThrow();
});


import { ProfileMembershipFlights } from "../profile-sync-policy";
it("revokes waiting and running reaction recovery on membership change without blocking independent peers",async()=>{
  const membership=new ProfileMembershipFlights();
  const peers=["a","b","c","d","e","f"];
  const keys=peers.map(peer=>JSON.stringify(["reaction",peer,"m","self"]));
  const sent:string[]=[];
  let release!:()=>void;
  const held=new Promise<void>(done=>{release=done;});
  const task=recoverPagedReactionIntents(async()=>keys,()=>true,async(key,current)=>{
    await held;
    if(!current())return false;
    sent.push(JSON.parse(key)[1]);return true;
  },()=>{},key=>membership.capture(JSON.parse(key)[1]));
  await Promise.resolve();
  membership.invalidate("a");membership.invalidate("e");
  release();
  expect(await task).toBe(4);
  expect(sent.sort()).toEqual(["b","c","d","f"]);
  expect(await recoverPagedReactionIntents(async()=>[keys[4]],()=>true,async(_key,current)=>current(),
    ()=>{},key=>membership.capture(JSON.parse(key)[1]))).toBe(1);
});
