import { describe, expect, it, vi } from "vitest";
import { deniedByHistoryProtection } from "../history-protection-policy";
describe("history protection: local recipient enforcement", () => {
  it("blocks remote edits and delete-for-everyone while enabled", () => {
    for (const patch of [{isEdited:true},{editedText:"changed"},{deletedForEveryone:true}]) {
      expect(deniedByHistoryProtection(true, patch)).toBe(true);
      expect(deniedByHistoryProtection(false, patch)).toBe(false);
    }
  });
  it("does not block unrelated pin controls or local-only delete-for-me", () => {
    expect(deniedByHistoryProtection(true, {pinnedAt:100})).toBe(false);
    expect(deniedByHistoryProtection(true, {deletedFor:["self"]})).toBe(false);
  });
});
import { deniedByStoredHistoryProtection } from "../history-protection-policy";
describe("corrupt durable protection cannot be bypassed by remote Tor mutations", () => {
  const changed = { editedText: "delete-me" };
  const removed = { deletedForEveryone: true };
  it("allows an edit only where a valid stored state disables protection", () => {
    expect(deniedByStoredHistoryProtection(undefined, changed)).toBe(false);
    expect(deniedByStoredHistoryProtection({ data: { enabled: false, updatedAt: 1 } }, changed)).toBe(false);
    expect(deniedByStoredHistoryProtection({ data: { enabled: true, updatedAt: 1 } }, changed)).toBe(true);
  });
  it("rejects destructive remote actions if the stored protection row is damaged", () => {
    for (const value of [undefined, null, {}, { enabled: false, updatedAt: "1" }, { enabled: "false", updatedAt: 1 }]) {
      const row = { data: value };
      expect(deniedByStoredHistoryProtection(row, changed)).toBe(true);
      expect(deniedByStoredHistoryProtection(row, removed)).toBe(true);
      expect(deniedByStoredHistoryProtection(row, { pinnedAt: 22 })).toBe(false);
    }
  });
});

import { isCurrentHistoryProtectionDispatch } from "../history-protection-policy";
describe("outgoing history protection is monotonic across rapid toggles", () => {
  const row = {
    key: "history-protection::local::peer", chatKey: "history-protection-local",
    messageId: "peer", updatedAt: 12, data: { enabled: true, updatedAt: 12 },
  };
  it("accepts only the latest committed choice, not the earlier sealed frame", () => {
    expect(isCurrentHistoryProtectionDispatch(row, "peer", true, 12)).toBe(true);
    expect(isCurrentHistoryProtectionDispatch(row, "peer", false, 12)).toBe(false);
    expect(isCurrentHistoryProtectionDispatch(row, "peer", true, 11)).toBe(false);
    expect(isCurrentHistoryProtectionDispatch({...row, data: { enabled: true, updatedAt: 11 }},
      "peer", true, 12)).toBe(false);
    expect(isCurrentHistoryProtectionDispatch(undefined, "peer", true, 12)).toBe(false);
  });
});

// The durable history toggle itself is checked before queue insertion.
// Sealing the next state must finish before the old outbox entry is removed.
describe("history protection state checks after asynchronous sealing", () => {
  it("ignores an earlier timestamp even if its enable flag matches", () => {
    expect(deniedByStoredHistoryProtection(
      { data: { enabled: true, updatedAt: 10 } }, { isEdited: true }
    )).toBe(true);
  });
});


import { historyProtectionRetryDecision, chooseHistoryProtectionQueueAction } from "../history-protection-policy";
describe("retry protection choice reconciliation", () => {
  const row = { key:"history-protection::local::peer", chatKey:"history-protection-local",
    messageId:"peer", updatedAt:12, data:{enabled:true,updatedAt:12} };
  it("reuses a verified current toggle and replaces stale or legacy ciphertext", () => {
    expect(historyProtectionRetryDecision(row,"peer",{
      historyProtectionRevision:12,historyProtectionEnabled:true,
    })).toEqual({kind:"send"});
    for (const queued of [{}, {historyProtectionRevision:11,historyProtectionEnabled:false},
      {historyProtectionRevision:12,historyProtectionEnabled:false}])
      expect(historyProtectionRetryDecision(row,"peer",queued))
        .toEqual({kind:"replace",enabled:true,updatedAt:12});
  });
  it("does not ship absent, damaged or mismatched protection records", () => {
    expect(historyProtectionRetryDecision(undefined,"peer",{})).toEqual({kind:"retire"});
    for (const bad of [{...row,key:"other"}, {...row,data:{enabled:false,updatedAt:11}},
      {...row,messageId:"other"}])
      expect(historyProtectionRetryDecision(bad,"peer",{})).toEqual({kind:"hold"});
  });
  it("keeps exactly one immutable queued current event and retires obsolete versions", () => {
    const pending = [{id:"old",historyProtectionRevision:11,historyProtectionEnabled:false},
      {id:"current",historyProtectionRevision:12,historyProtectionEnabled:true},{id:"legacy"}];
    expect(chooseHistoryProtectionQueueAction(pending,true,12))
      .toEqual({reuseId:"current",retireIds:["old","legacy"]});
    expect(chooseHistoryProtectionQueueAction(pending,false,13))
      .toEqual({retireIds:["old","current","legacy"]});
  });
});


import { readHistoryProtectionAuthority } from "../history-protection-policy";
it("requires canonical identity and revision on the live destructive-action boundary",()=>{
  const row={key:"history-protection::local::peer",chatKey:"history-protection-local",
    messageId:"peer",updatedAt:10,data:{enabled:false,updatedAt:10}};
  const patch={editedText:"changed"};
  expect(deniedByStoredHistoryProtection(row,patch,"peer")).toBe(false);
  for(const bad of [{...row,updatedAt:11},{...row,messageId:"other"},{...row,key:"wrong"},
    {...row,chatKey:"history-protection-remote"}]) {
    expect(()=>readHistoryProtectionAuthority(bad,"peer","local")).toThrow();
    expect(deniedByStoredHistoryProtection(bad,patch,"peer")).toBe(true);
    expect(deniedByStoredHistoryProtection(bad,{pinnedAt:10},"peer")).toBe(false);
  }
});

import { recoverHistoryProtectionPage } from "../history-protection-policy";
describe("recover committed history protection after restart",()=>{
  const row=(peer:string,enabled=true)=>({key:"history-protection::local::"+peer,
    chatKey:"history-protection-local",messageId:peer,updatedAt:12,data:{enabled,updatedAt:12}});
  it("recovers both enabled and disabled choices, skips damaged rows and self",async()=>{
    const seen:string[]=[];
    const failed=await recoverHistoryProtectionPage([row("a"),{...row("bad"),updatedAt:13},
      row("self"),row("b",false)],"self",()=>true,async(peer,state)=>{
      seen.push(peer+":"+state.enabled);
    },()=>true);
    expect(seen).toEqual(["a:true","b:false"]);
    expect(failed).toBe(2);
  });
  it("isolates a failed peer and stops starting new work after revocation",async()=>{
    let active=true;
    const seen:string[]=[];
    const failed=await recoverHistoryProtectionPage([row("a"),row("b"),row("c")],
      "self",()=>true,async(peer)=>{
        seen.push(peer);
        if(peer==="a")throw new Error("queue unavailable");
        active=false;
      },()=>active);
    expect(failed).toBe(1);
    expect(seen).toEqual(["a","b"]);
  });
});

it("recovers independent history choices without waiting for one slow peer",async()=>{
  const row=(peer:string)=>({key:"history-protection::local::"+peer,
    chatKey:"history-protection-local",messageId:peer,updatedAt:12,data:{enabled:true,updatedAt:12}});
  let finish!:()=>void;
  const slow=new Promise<void>(resolve=>{finish=resolve;});
  let fast!:()=>void;
  const fastDone=new Promise<void>(resolve=>{fast=resolve;});
  const visited:string[]=[];
  const pending=recoverHistoryProtectionPage([row("a"),row("b"),row("c")],"self",()=>true,
    async peer=>{visited.push(peer);if(peer==="a")await slow;if(peer==="c")fast();},()=>true,2);
  await fastDone;
  expect(visited).toEqual(["a","b","c"]);
  finish();expect(await pending).toBe(0);
});

import { ProfileMembershipFlights } from "../profile-sync-policy";
it("does not publish stale recovered protection after a contact is removed and re-added during a permission read",async()=>{
  const membership=new ProfileMembershipFlights();
  const row={key:"history-protection::local::peer",chatKey:"history-protection-local",
    messageId:"peer",updatedAt:12,data:{enabled:true,updatedAt:12}};
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const sent:string[]=[];
  const publish=async(peer:string)=>{
    const flight=membership.capture(peer);
    try{await held;if(flight.active())sent.push(peer);}
    finally{flight.release();}
  };
  const old=recoverHistoryProtectionPage([row],"self",()=>true,publish,()=>true);
  membership.invalidate("peer");
  release();expect(await old).toBe(0);expect(sent).toEqual([]);
  await recoverHistoryProtectionPage([row],"self",()=>true,publish,()=>true);
  expect(sent).toEqual(["peer"]);
});

import { VisibleHistoryProtection } from "../history-protection-policy";
it("coalesces visible protection hydration and drops obsolete initial reads",async()=>{
  const releases:Array<(state:boolean)=>void>=[],seen:boolean[]=[];
  const views=new VisibleHistoryProtection<boolean>(()=>new Promise(resolve=>releases.push(resolve)),()=>{});
  views.refresh("closed");expect(releases).toHaveLength(0);
  const stop=views.subscribe("peer",state=>seen.push(state));
  views.refresh("peer");views.refresh("peer");
  expect(releases).toHaveLength(1);
  releases[0](false);await Promise.resolve();
  expect(seen).toEqual([]);expect(releases).toHaveLength(2);
  releases[1](true);await Promise.resolve();
  expect(seen).toEqual([true]);stop();
  views.refresh("peer");expect(releases).toHaveLength(2);
});
it("never delivers an old read to a reopened chat or a removed observer",async()=>{
  const releases:Array<(state:number)=>void>=[],seen:number[]=[];
  const views=new VisibleHistoryProtection<number>(()=>new Promise(resolve=>releases.push(resolve)),()=>{});
  const stop=views.subscribe("peer",state=>seen.push(state));
  stop();
  const next=views.subscribe("peer",state=>seen.push(state));
  releases[0](1);await Promise.resolve();expect(seen).toEqual([]);
  releases[1](2);await Promise.resolve();expect(seen).toEqual([2]);
  next();
});

it("retries a temporarily unavailable visible history setting and stops retry on close",async()=>{
  vi.useFakeTimers();
  try{
    const seen:boolean[]=[];
    const read=vi.fn().mockRejectedValueOnce(Error("busy")).mockResolvedValueOnce(true)
      .mockRejectedValueOnce(Error("busy"));
    const views=new VisibleHistoryProtection<boolean>(read,()=>{});
    const stop=views.subscribe("peer",state=>seen.push(state));
    await vi.advanceTimersByTimeAsync(999);expect(seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);expect(seen).toEqual([true]);
    views.refresh("peer");await vi.advanceTimersByTimeAsync(0);
    stop();await vi.advanceTimersByTimeAsync(30000);
    expect(read).toHaveBeenCalledTimes(3);expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
});

it("revokes a waiting history publication when membership changes before its worker starts",async()=>{
  const membership=new ProfileMembershipFlights();
  const row=(peer:string)=>({key:"history-protection::local::"+peer,
    chatKey:"history-protection-local",messageId:peer,updatedAt:12,data:{enabled:true,updatedAt:12}});
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const sent:string[]=[];
  const work=recoverHistoryProtectionPage([row("a"),row("b"),row("c")],"self",()=>true,
    async(peer,_state,current)=>{
      if(peer==="a")await held;
      if(current())sent.push(peer);
    },()=>true,1,peer=>membership.capture(peer));
  membership.invalidate("b");
  release();
  expect(await work).toBe(0);
  expect(sent).toEqual(["a","c"]);
  await recoverHistoryProtectionPage([row("b")],"self",()=>true,
    async(peer,_state,current)=>{if(current())sent.push(peer);},()=>true,1,peer=>membership.capture(peer));
  expect(sent).toEqual(["a","c","b"]);
});


import { publishCurrentHistoryChoice } from "../history-protection-policy";
import { ProfileReconnectGate } from "../profile-sync-policy";
it("does not consume history publication cooldown on a blocked or obsolete choice",async()=>{
  const gate=new ProfileReconnectGate(),choice={enabled:true,updatedAt:12};
  const send=vi.fn(async()=>{});
  const claim=()=>gate.claim("peer",12,1000);
  let checks=0;
  expect(await publishCurrentHistoryChoice(choice,()=>true,async()=>++checks===1,
    async()=>choice,claim,send)).toBe(false);
  expect(await publishCurrentHistoryChoice(choice,()=>true,async()=>true,
    async()=>({...choice,enabled:false}),claim,send)).toBe(false);
  expect(await publishCurrentHistoryChoice(choice,()=>true,async()=>true,
    async()=>choice,claim,send)).toBe(true);
  expect(await publishCurrentHistoryChoice(choice,()=>true,async()=>true,
    async()=>choice,claim,send)).toBe(false);
  expect(send).toHaveBeenCalledOnce();
});
it("releases a failed sealed history publication for immediate recovery",async()=>{
  const gate=new ProfileReconnectGate(),choice={enabled:false,updatedAt:12};
  const claim=()=>gate.claim("peer",12,1000);
  const run=(publish:()=>Promise<void>)=>publishCurrentHistoryChoice(choice,()=>true,
    async()=>true,async()=>choice,claim,publish);
  await expect(run(async()=>{throw Error("queue unavailable");})).rejects.toThrow("queue unavailable");
  expect(await run(async()=>{})).toBe(true);
});
