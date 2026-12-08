import { describe, expect, it, vi } from "vitest";
import { TransportStartup, waitForTransportTasks } from "../transport-startup";
import { runAccountWipe } from "../account-wipe";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
describe("Tor startup and destructive stop coordination", () => {
  it("coalesces concurrent startup and permits retry after a settled failure", async () => {
    const gate = new TransportStartup();
    const work = vi.fn(async () => "owner");
    const first = gate.run(work);
    expect(gate.run(work)).toBe(first);
    await expect(first).resolves.toBe("owner");
    expect(work).toHaveBeenCalledOnce();
    await expect(gate.run(async () => { throw Error("bridge"); })).rejects.toThrow("bridge");
    await expect(gate.run(work)).resolves.toBe("owner");
  });
  it("does not begin deferred startup after cancellation", async () => {
    const gate = new TransportStartup();
    const work = vi.fn(async () => "owner");
    const task = gate.run(work);
    gate.cancel();
    await expect(task).rejects.toThrow("cancelled");
    expect(work).not.toHaveBeenCalled();
  });
  it("does not stop the native service or erase databases before a late native start settles", async () => {
    const gate = new TransportStartup(), entered = deferred(), release = deferred();
    const events: string[] = [];
    const start = gate.run(async active => {
      entered.resolve();
      await release.promise;
      events.push("native start settled");
      expect(active()).toBe(false);
      return "owner";
    });
    const cancelled = expect(start).rejects.toThrow("cancelled");
    await entered.promise;
    const wipe = runAccountWipe({
      stopTransport: async () => { gate.cancel(); await gate.waitForIdle(); events.push("native stop"); },
      deleteDatabases: async () => { events.push("database"); },
      clearNativeInbound: async () => { events.push("inbox"); },
      eraseIdentityKeys: async () => { events.push("keys"); },
    });
    await Promise.resolve();
    expect(events).toEqual([]);
    release.resolve();
    await cancelled;
    await wipe;
    expect(events).toEqual(["native start settled","native stop","database","inbox","keys"]);
  });
  it("aborts account deletion on timeout without erasing any store", async () => {
    vi.useFakeTimers();
    try {
      const gate = new TransportStartup(), release = deferred();
      const task = gate.run(async () => { await release.promise; return "owner"; });
      const cancelled = expect(task).rejects.toThrow("cancelled");
      await Promise.resolve();
      gate.cancel();
      const erase = vi.fn(async () => {});
      const wipe = runAccountWipe({
        stopTransport: () => gate.waitForIdle(25),
        deleteDatabases: erase, clearNativeInbound: erase, eraseIdentityKeys: erase,
      });
      const failure = expect(wipe).rejects.toThrow("shutdown paused");
      await vi.advanceTimersByTimeAsync(25);
      await failure;
      expect(erase).not.toHaveBeenCalled();
      release.resolve();
      await cancelled;
      await gate.waitForIdle();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it("waits for all tracked operations even when one rejects", async () => {
    const release = deferred();
    let finished = false;
    const idle = waitForTransportTasks([Promise.reject(Error("failed")), release.promise])
      .then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    release.resolve();
    await idle;
    expect(finished).toBe(true);
  });
});


import { TransportObservationEpoch } from "../transport-startup";
describe("transport observation revocation", () => {
  it("invalidates pending observations permanently even after new activity", () => {
    const epoch = new TransportObservationEpoch();
    const old = epoch.capture();
    expect(old()).toBe(true);
    epoch.invalidate();
    const fresh = epoch.capture();
    expect(old()).toBe(false);
    expect(fresh()).toBe(true);
    epoch.invalidate();
    expect(fresh()).toBe(false);
    expect(old()).toBe(false);
  });
});

import { ForegroundTorRestart } from "../transport-startup";
it("restarts only requested foreground transport after sustained native absence and backs off",()=>{
  const gate=new ForegroundTorRestart();
  expect(gate.observe(true,true,false,0)).toBe(false);gate.enable();
  expect(gate.observe(true,false,false,1000)).toBe(false);
  expect(gate.observe(true,true,true,5000)).toBe(false);
  expect(gate.observe(true,true,false,10000)).toBe(false);
  expect(gate.observe(true,true,false,14999)).toBe(false);
  expect(gate.observe(true,true,false,15000)).toBe(true);
  expect(gate.observe(true,true,false,20000)).toBe(false);
  expect(gate.observe(true,true,false,44999)).toBe(false);
  expect(gate.observe(true,true,false,45000)).toBe(true);
  gate.healthy();expect(gate.observe(true,true,false,50000)).toBe(false);
  expect(gate.observe(false,true,false,55000)).toBe(false);
  expect(gate.observe(true,true,false,60000)).toBe(false);
  expect(gate.observe(true,true,false,65000)).toBe(true);
  gate.disable();expect(gate.observe(true,true,false,500000)).toBe(false);
});

import { TransportRecoveryTasks } from "../transport-startup";
it("tracks independently started inbox recovery through destructive shutdown",async()=>{
  const tasks=new TransportRecoveryTasks(), entered=deferred(),release=deferred();
  let permitted=true;const events:string[]=[];
  const work=tasks.run(async active=>{entered.resolve();await release.promise;
    expect(active()).toBe(false);events.push("old commit settled");return 1;},()=>permitted,0);
  await entered.promise;
  const wipe=runAccountWipe({stopTransport:async()=>{permitted=false;tasks.invalidate();await tasks.waitForIdle();},
    deleteDatabases:async()=>{events.push("delete");},clearNativeInbound:async()=>{},eraseIdentityKeys:async()=>{}});
  expect(await tasks.run(async()=>{throw Error("late recovery");},()=>permitted,0)).toBe(0);
  expect(events).toEqual([]);release.resolve();await work;await wipe;
  expect(events).toEqual(["old commit settled","delete"]);
  expect(tasks.activeFlights).toEqual([]);
});
it("invalidates queued recovery even if transport starts again before it executes",async()=>{
  const tasks=new TransportRecoveryTasks();const work=vi.fn(async()=>1);
  const old=tasks.run(work,()=>true,0);tasks.invalidate();
  const next=tasks.run(work,()=>true,0);
  expect(await old).toBe(0);expect(await next).toBe(1);expect(work).toHaveBeenCalledOnce();
});

import { watchTransportResume } from "../transport-startup";
it("wakes a live hidden WebView on network return and removes wake listeners on stop",()=>{
  const doc=Object.assign(new EventTarget(),{hidden:true}),page=new EventTarget();
  const wake=vi.fn(),stop=watchTransportResume(doc,page,wake);
  doc.dispatchEvent(new Event("visibilitychange"));
  page.dispatchEvent(new Event("pageshow"));
  expect(wake).not.toHaveBeenCalled();
  page.dispatchEvent(new Event("online"));
  expect(wake).toHaveBeenCalledExactlyOnceWith("network");
  doc.hidden=false;doc.dispatchEvent(new Event("visibilitychange"));
  page.dispatchEvent(new Event("pageshow"));
  expect(wake.mock.calls).toEqual([["network"],["foreground"],["foreground"]]);
  stop();page.dispatchEvent(new Event("online"));doc.dispatchEvent(new Event("visibilitychange"));
  expect(wake).toHaveBeenCalledTimes(3);
});


import { PeerProbeFlights } from "../transport-startup";
it("shares a live peer probe and never reuses revoked evidence or exceeds capacity",async()=>{
  const gate=new PeerProbeFlights(1);
  let finish!:(value:boolean)=>void;
  const held=new Promise<boolean>(resolve=>{finish=resolve;});
  const work=vi.fn(()=>held), fresh=vi.fn(async()=>true);
  let oldActive=true;
  const first=gate.run("a",()=>oldActive,work);
  expect(gate.run("a",()=>true,work)).toBe(first);
  expect(await gate.run("b",()=>true,fresh)).toBe(false);
  oldActive=false;
  expect(await gate.run("a",()=>true,fresh)).toBe(false);
  finish(true);expect(await first).toBe(false);
  expect(await gate.run("a",()=>true,fresh)).toBe(true);
  expect(work).toHaveBeenCalledOnce();expect(fresh).toHaveBeenCalledOnce();
});
