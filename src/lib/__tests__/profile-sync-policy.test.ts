import { describe, expect, it, vi } from "vitest";
import { chooseProfileQueueAction, ProfileReconnectGate } from "../profile-sync-policy";

describe("profile queue compaction", () => {
  it("supersedes old and legacy queued versions only when a newer one is ready", () => {
    expect(chooseProfileQueueAction([{id:"legacy"},{id:"old",profileRevision:10}], 11))
      .toEqual({retireIds:["legacy","old"]});
  });
  it("reuses the exact pending revision instead of resealing on reconnect", () => {
    expect(chooseProfileQueueAction([{id:"same",profileRevision:12}],12))
      .toEqual({reuseId:"same",retireIds:[]});
  });
  it("never lets a slow older publication overwrite a newer queued profile", () => {
    expect(chooseProfileQueueAction([{id:"new",profileRevision:13},{id:"old",profileRevision:11}],12))
      .toEqual({reuseId:"new",retireIds:[]});
    expect(() => chooseProfileQueueAction([], NaN)).toThrow();
  });
});
describe("bounded profile reconnect publication", () => {
  it("suppresses repeated reconnects but permits new revisions and other peers", () => {
    const gate = new ProfileReconnectGate();
    expect(gate.begin("a",1,1000)).toBe(true);
    expect(gate.begin("a",1,2000)).toBe(false);
    expect(gate.begin("b",1,2000)).toBe(true);
    expect(gate.begin("a",2,3000)).toBe(true);
    gate.failed("a",1);
    expect(gate.begin("a",2,4000)).toBe(false);
    expect(gate.begin("a",2,63000)).toBe(true);
  });
  it("releases a failed revision and handles clock correction", () => {
    const gate = new ProfileReconnectGate();
    expect(gate.begin("a",1,1000)).toBe(true);
    gate.failed("a",1);
    expect(gate.begin("a",1,2000)).toBe(true);
    expect(gate.begin("a",1,500)).toBe(true);
    expect(gate.begin("a",0,500)).toBe(false);
  });
});

import { profileRetryDecision } from "../profile-sync-policy";
describe("current durable profile retry", () => {
  it("replaces outdated and legacy frames rather than shipping old private fields", () => {
    expect(profileRetryDecision(undefined,12)).toBe("replace");
    expect(profileRetryDecision(11,12)).toBe("replace");
    expect(profileRetryDecision(12,12)).toBe("send");
  });
  it("holds when authenticated current state is absent, invalid or older than queued state", () => {
    for (const revision of [undefined,null,0,NaN,-1,"12"])
      expect(profileRetryDecision(12,revision)).toBe("hold");
    expect(profileRetryDecision(13,12)).toBe("hold");
    expect(profileRetryDecision(NaN,12)).toBe("hold");
  });
});


import { ProfileBroadcastQueue } from "../profile-sync-policy";
describe("coalesced profile publication", () => {
  const profile = (updatedAt: number, userId = "owner") => ({ userId, updatedAt });
  it("runs one pass and retains only the newest pending revision", async () => {
    const seen: number[] = [];
    let finish!: () => void;
    const first = new Promise<void>(resolve => { finish = resolve; });
    const queue = new ProfileBroadcastQueue(async (value: ReturnType<typeof profile>) => {
      seen.push(value.updatedAt);
      if (value.updatedAt === 1) await first;
    });
    const a = queue.run(profile(1));
    const b = queue.run(profile(2));
    const c = queue.run(profile(4));
    expect(queue.run(profile(3))).toBe(b);
    expect(c).toBe(b);
    expect(seen).toEqual([1]);
    finish();
    await Promise.all([a,b,c]);
    expect(seen).toEqual([1,4]);
  });
  it("continues with the latest revision after a failed pass and rejects another owner", async () => {
    let fail!: (reason: Error) => void;
    const first = new Promise<void>((_,reject) => { fail = reject; });
    const seen: number[] = [];
    const queue = new ProfileBroadcastQueue(async (value: ReturnType<typeof profile>) => {
      seen.push(value.updatedAt);
      if (value.updatedAt === 1) await first;
    });
    const rejected = expect(queue.run(profile(1))).rejects.toThrow("offline");
    const latest = queue.run(profile(2));
    await expect(queue.run(profile(3,"other"))).rejects.toThrow("owner changed");
    fail(new Error("offline"));
    await Promise.all([rejected,latest]);
    expect(seen).toEqual([1,2]);
    await queue.run(profile(3));
    expect(seen).toEqual([1,2,3]);
  });
  it("compacts duplicate and older frames only when the current revision is ready", () => {
    const pending = [{id:"legacy"},{id:"old",profileRevision:10},
      {id:"current",profileRevision:11},{id:"duplicate",profileRevision:11}];
    expect(chooseProfileQueueAction(pending,11))
      .toEqual({reuseId:"current",retireIds:["legacy","old","duplicate"]});
    expect(chooseProfileQueueAction(pending,10))
      .toEqual({reuseId:"current",retireIds:[]});
  });
});

import { publishProfilePeers, createProfileRecovery } from "../profile-sync-policy";

it("keeps independent peers progressing past one slow or failing peer", async () => {
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const seen: string[] = [];
  const task = publishProfilePeers(["slow","bad","c","d","e","f"], async peer => {
    seen.push(peer);
    if (peer === "slow") await slow;
    if (peer === "bad") throw new Error("unavailable");
  });
  for (let i=0;i<12;i++) await Promise.resolve();
  expect(seen).toContain("f");
  release();
  expect(await task).toBe(1);
});
it("recovers one current profile per ready epoch without overlapping old work", async () => {
  let finish!: () => void;
  const slow = new Promise<void>(resolve => {finish=resolve;});
  const seen: string[] = [];
  let oldActive: (()=>boolean)|undefined;
  const ready = createProfileRecovery(async (owner, active) => {
    seen.push(owner);
    if (seen.length === 1) { oldActive=active; await slow; }
  }, () => {});
  ready("owner");ready("owner");
  ready(null);ready("owner");
  expect(oldActive?.()).toBe(false);
  expect(seen).toEqual(["owner"]);
  finish();
  for(let i=0;i<12;i++) await Promise.resolve();
  expect(seen).toEqual(["owner","owner"]);
  ready("owner");
  expect(seen).toHaveLength(2);
});

it("retries a failed profile recovery without a reconnect and stops after success", async () => {
  vi.useFakeTimers();
  try {
    const recover = vi.fn().mockRejectedValueOnce(Error("storage unavailable")).mockResolvedValue(undefined);
    const report = vi.fn();
    const ready = createProfileRecovery(recover, report);
    ready("owner");
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4999);
    expect(recover).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(recover).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(300000);
    expect(recover).toHaveBeenCalledTimes(2);
    ready(null);
  } finally { vi.useRealTimers(); }
});
it("revokes failed recovery timers on disconnect or owner change", async () => {
  vi.useFakeTimers();
  try {
    const recover = vi.fn().mockRejectedValueOnce(Error("offline")).mockResolvedValue(undefined);
    const ready = createProfileRecovery(recover, () => {});
    ready("old");
    await vi.advanceTimersByTimeAsync(0);
    ready(null);
    ready("new");
    await vi.advanceTimersByTimeAsync(300000);
    expect(recover.mock.calls.map(call => call[0])).toEqual(["old","new"]);
    ready(null);
  } finally { vi.useRealTimers(); }
});


it("recovers a failed edit after the initial readiness pass already succeeded", async()=>{
  vi.useFakeTimers();
  try {
    const recover=vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error("busy")).mockResolvedValue(undefined);
    const ready=createProfileRecovery(recover,()=>{});
    ready("owner");
    await vi.advanceTimersByTimeAsync(0);
    ready.requestRetry("foreign");
    expect(recover).toHaveBeenCalledTimes(1);
    ready.requestRetry("owner");
    await vi.advanceTimersByTimeAsync(0);
    expect(recover).toHaveBeenCalledTimes(2);
    ready.requestRetry("owner");
    await vi.advanceTimersByTimeAsync(4999);
    expect(recover).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(recover).toHaveBeenCalledTimes(3);
    ready(null);
    ready.requestRetry("owner");
    await vi.advanceTimersByTimeAsync(300000);
    expect(recover).toHaveBeenCalledTimes(3);
  } finally {vi.useRealTimers();}
});

it("coalesces edit failure requests during a running readiness scan",async()=>{
  let finish!:()=>void;
  const pending=new Promise<void>(resolve=>{finish=resolve;});
  const recover=vi.fn().mockReturnValueOnce(pending).mockResolvedValue(undefined);
  const ready=createProfileRecovery(recover,()=>{});
  ready("owner");
  ready.requestRetry("owner");
  ready.requestRetry("owner");
  expect(recover).toHaveBeenCalledTimes(1);
  finish();
  for(let i=0;i<12;i++)await Promise.resolve();
  expect(recover).toHaveBeenCalledTimes(2);
  ready(null);
});

it("allows the same revision immediately in a newly verified network session",()=>{
  const gate=new ProfileReconnectGate();
  expect(gate.begin("peer",20,1000)).toBe(true);
  expect(gate.begin("peer",20,1001)).toBe(false);
  gate.reset();expect(gate.begin("peer",20,1002)).toBe(true);
  expect(gate.begin("peer",19,1003)).toBe(false);
});
it("coalesces requests during a failed profile pass into its bounded retry",async()=>{
  vi.useFakeTimers();
  try {
    let fail!:(error:Error)=>void;
    const slow=new Promise<void>((_,reject)=>{fail=reject;});
    const recover=vi.fn().mockReturnValueOnce(slow).mockResolvedValue(undefined);
    const ready=createProfileRecovery(recover,()=>{});
    ready("owner");ready.requestRetry("owner");fail(Error("busy"));
    await vi.advanceTimersByTimeAsync(4999);expect(recover).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);expect(recover).toHaveBeenCalledTimes(2);
    ready(null);expect(vi.getTimerCount()).toBe(0);
  } finally {vi.useRealTimers();}
});

it("resumes the current profile after an unblock without inventing readiness",async()=>{
  vi.useFakeTimers();
  try {
    const recover=vi.fn().mockResolvedValue(undefined);
    const ready=createProfileRecovery(recover,()=>{});
    ready.requestCurrent();expect(recover).not.toHaveBeenCalled();
    ready("owner");await vi.advanceTimersByTimeAsync(0);
    ready.requestCurrent();await vi.advanceTimersByTimeAsync(0);
    expect(recover.mock.calls.map(call=>call[0])).toEqual(["owner","owner"]);
    ready(null);ready.requestCurrent();await vi.advanceTimersByTimeAsync(0);
    expect(recover).toHaveBeenCalledTimes(2);
  } finally {vi.useRealTimers();}
});

import { ProfileMembershipFlights } from "../profile-sync-policy";
it("revokes both queued and running profile work across remove/re-add only for that peer",()=>{
  const flights=new ProfileMembershipFlights();
  const old=flights.capture("a"),queued=flights.capture("a"),other=flights.capture("b");
  flights.invalidate("a");
  const fresh=flights.capture("a");
  expect(old.active()).toBe(false);expect(queued.active()).toBe(false);
  expect(other.active()).toBe(true);expect(fresh.active()).toBe(true);
  old.release();queued.release();flights.invalidate("a");
  expect(fresh.active()).toBe(false);expect(other.active()).toBe(true);
  fresh.release();other.release();
});
it("allows a re-added contact to receive the current revision without resetting other peers",()=>{
  const gate=new ProfileReconnectGate();
  expect(gate.begin("a",5,1000)).toBe(true);expect(gate.begin("b",5,1000)).toBe(true);
  gate.forget("a");
  expect(gate.begin("a",5,1001)).toBe(true);expect(gate.begin("b",5,1001)).toBe(false);
});

it("does not release newer same-revision admissions after session or membership replacement",()=>{
  const gate=new ProfileReconnectGate();
  const old=gate.claim("peer",5,1000)!;
  gate.reset();
  const current=gate.claim("peer",5,1001)!;
  old.failed();
  expect(gate.claim("peer",5,1002)).toBeNull();
  gate.forget("peer");
  const readded=gate.claim("peer",5,1003)!;
  current.failed();
  expect(gate.claim("peer",5,1004)).toBeNull();
  readded.failed();
  expect(gate.claim("peer",5,1005)).not.toBeNull();
});


it("shares an active profile revision with duplicate and older callers but publishes a newer edit",async()=>{
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const publish=vi.fn(async(value:{userId:string;updatedAt:number})=>{if(value.updatedAt===5)await held;});
  const queue=new ProfileBroadcastQueue(publish);
  const active=queue.run({userId:"owner",updatedAt:5});
  expect(queue.run({userId:"owner",updatedAt:5})).toBe(active);
  expect(queue.run({userId:"owner",updatedAt:4})).toBe(active);
  const next=queue.run({userId:"owner",updatedAt:6});
  expect(next).not.toBe(active);
  expect(queue.run({userId:"owner",updatedAt:5})).toBe(next);
  release();await Promise.all([active,next]);
  expect(publish.mock.calls.map(([value])=>value.updatedAt)).toEqual([5,6]);
});


import { LocalProfileOperations } from "../profile-sync-policy";
it("serializes profile load/migration, save and restore and recovers after a rejected operation",async()=>{
  const queue=new LocalProfileOperations();
  const seen:string[]=[];let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const load=queue.run(async()=>{seen.push("load");await held;seen.push("loaded");return 1;});
  const edit=queue.run(async()=>{seen.push("edit");throw Error("CAS conflict");});
  const failure=expect(edit).rejects.toThrow("CAS conflict");
  const restore=queue.run(async()=>{seen.push("restore");return 3;});
  await Promise.resolve();expect(seen).toEqual(["load"]);
  release();expect(await load).toBe(1);await failure;expect(await restore).toBe(3);
  expect(seen).toEqual(["load","loaded","edit","restore"]);
});

import { ProfileHydrationRetry } from "../profile-sync-policy";
it("repairs a failed remote profile summary from fresh storage and cancels removed peers",async()=>{
  vi.useFakeTimers();
  try{
    const recover=vi.fn(async(_peer:string)=>{});
    const retry=new ProfileHydrationRetry(recover);
    retry.failed("a");retry.failed("a");retry.failed("b");
    retry.forget("b");
    await vi.advanceTimersByTimeAsync(4999);expect(recover).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);expect(recover.mock.calls).toEqual([["a"]]);
    retry.failed("a");await vi.advanceTimersByTimeAsync(9999);
    expect(recover).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);expect(recover).toHaveBeenCalledTimes(2);
    retry.forget("a");expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
});

import { ReconnectPublicationScope } from "../profile-sync-policy";
it("revokes a reconnect callback captured before a slow read when the session or contact changes",()=>{
  const membership=new ProfileMembershipFlights();
  const scope=new ReconnectPublicationScope(membership);
  const offline=scope.capture("a");expect(offline.active()).toBe(false);offline.release();
  scope.setReady("self");
  const old=scope.capture("a"),independent=scope.capture("b");
  membership.invalidate("a");
  const readded=scope.capture("a");
  expect(old.active()).toBe(false);
  expect(readded.active()).toBe(true);expect(independent.active()).toBe(true);
  scope.setReady(null);scope.setReady("self");
  expect(readded.active()).toBe(false);expect(independent.active()).toBe(false);
  const fresh=scope.capture("a");
  expect(fresh.owner).toBe("self");expect(fresh.active()).toBe(true);
  old.release();readded.release();independent.release();fresh.release();
});

import { publishProfileMembershipPass } from "../profile-sync-policy";
it("revokes a waiting contact from the old publication pass without stopping unrelated peers",async()=>{
  const membership=new ProfileMembershipFlights();
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const sent:string[]=[];
  const peers=["a","b","c","d","e","f"];
  const pass=publishProfileMembershipPass(peers,membership,async(peer,active)=>{
    if(["a","b","c","d"].includes(peer))await held;
    if(active())sent.push(peer);
  },()=>true);
  membership.invalidate("e");
  release();
  expect(await pass).toBe(0);
  expect(sent.sort()).toEqual(["a","b","c","d","f"]);
  await publishProfileMembershipPass(["e"],membership,async(peer,active)=>{
    if(active())sent.push(peer);
  },()=>true);
  expect(sent.at(-1)).toBe("e");
});
