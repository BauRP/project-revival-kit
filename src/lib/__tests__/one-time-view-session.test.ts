import { describe, expect, it } from "vitest";
import { OneTimeViewSession, oneTimeViewKind } from "../one-time-view-session";

describe("one-time viewer session", () => {
  it("supports audio, video and images but never consumes an unsupported file", () => {
    expect(oneTimeViewKind("audio/ogg", "audio")).toBe("audio");
    expect(oneTimeViewKind("video/mp4", "file")).toBe("video");
    expect(oneTimeViewKind("image/png", "image")).toBe("image");
    expect(oneTimeViewKind("application/pdf", "file")).toBeNull();
    expect(oneTimeViewKind(undefined, "image")).toBeNull();
  });
  it("cancels pending display and clears protection only after native enable finishes", async () => {
    const calls: boolean[] = [];
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let released = 0;
    const session = new OneTimeViewSession(async enabled => {
      calls.push(enabled);
      if (enabled) await pending;
    }, () => { released++; });
    const protecting = session.protect();
    await Promise.resolve();
    const releasing = session.release();
    expect(session.active).toBe(false);
    expect(() => session.assertActive()).toThrow();
    expect(calls).toEqual([true]);
    finish();
    await protecting;
    await releasing;
    await session.release();
    expect(calls).toEqual([true, false]);
    expect(released).toBe(1);
  });
  it("cleans up even when enabling native protection rejects", async () => {
    let released = false;
    const calls: boolean[] = [];
    const session = new OneTimeViewSession(async enabled => {
      calls.push(enabled);
      if (enabled) throw new Error("native unavailable");
    }, () => { released = true; });
    await expect(session.protect()).rejects.toThrow();
    await session.release();
    expect(calls).toEqual([true, false]);
    expect(released).toBe(true);
  });
});

it("cancellation invalidates the preparation signal before releasing window protection",async()=>{
  const session=new OneTimeViewSession(async()=>{},()=>{});
  await session.protect();expect(session.signal.aborted).toBe(false);
  session.cancel();expect(session.signal.aborted).toBe(true);
  await session.release();expect(session.signal.aborted).toBe(true);
});

import { vi } from "vitest";
it("ends a live view at its authenticated deadline and cancels preparation",async()=>{
  vi.useFakeTimers();vi.setSystemTime(1000);
  try{
    const session=new OneTimeViewSession(async()=>{},()=>{});
    const close=vi.fn();
    session.limitUntil(1500,close);
    await vi.advanceTimersByTimeAsync(499);expect(session.active).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.active).toBe(false);expect(session.signal.aborted).toBe(true);
    expect(close).toHaveBeenCalledOnce();expect(()=>session.assertActive()).toThrow();
    await session.release();expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
});
it("cannot extend an earlier one-time deadline and clears the timer on manual close",async()=>{
  vi.useFakeTimers();vi.setSystemTime(1000);
  try{
    const session=new OneTimeViewSession(async()=>{},()=>{});
    const close=vi.fn();
    session.limitUntil(1500,close);session.limitUntil(2000,close);
    await vi.advanceTimersByTimeAsync(500);expect(close).toHaveBeenCalledOnce();
    const other=new OneTimeViewSession(async()=>{},()=>{});
    other.limitUntil(2000,close);other.cancel();
    await vi.advanceTimersByTimeAsync(1000);expect(close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
});

import { publishPrivacyChange } from "../privacy-change-signal";
it("coalesces invalidation during initial view authorization and revokes before display",async()=>{
  const session=new OneTimeViewSession(async()=>{},()=>{});
  let release!:(allowed:boolean)=>void;
  const check=vi.fn().mockImplementationOnce(()=>new Promise<boolean>(resolve=>{release=resolve;}))
    .mockResolvedValue(false);
  const close=vi.fn();
  const pending=session.watchPrivacy(check,close);
  const rejected=expect(pending).rejects.toThrow();
  await Promise.resolve();publishPrivacyChange();publishPrivacyChange();
  release(true);await rejected;
  expect(check).toHaveBeenCalledTimes(2);expect(close).toHaveBeenCalledOnce();
  expect(session.active).toBe(false);publishPrivacyChange();await Promise.resolve();
  expect(check).toHaveBeenCalledTimes(2);
});
it("revokes an already authorized view if privacy reads stall and removes the watcher",async()=>{
  vi.useFakeTimers();
  try{
    const session=new OneTimeViewSession(async()=>{},()=>{});
    const close=vi.fn(),check=vi.fn().mockResolvedValueOnce(true)
      .mockImplementation(()=>new Promise<boolean>(()=>{}));
    await session.watchPrivacy(check,close);
    publishPrivacyChange();await vi.advanceTimersByTimeAsync(5000);
    expect(close).toHaveBeenCalledOnce();expect(session.active).toBe(false);
    publishPrivacyChange();await vi.advanceTimersByTimeAsync(5000);
    expect(check).toHaveBeenCalledTimes(2);expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
});


it("revokes the one-time view at the original elapsed deadline despite wall clock rollback",async()=>{
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date","performance"]});
  try{
    vi.setSystemTime(1000);
    const session=new OneTimeViewSession(async()=>{},()=>{}),close=vi.fn();
    session.limitUntil(1500,close);
    await vi.advanceTimersByTimeAsync(200);vi.setSystemTime(100);
    session.limitUntil(1500,close);
    await vi.advanceTimersByTimeAsync(299);expect(session.active).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.active).toBe(false);expect(close).toHaveBeenCalledOnce();
    expect(()=>session.assertActive()).toThrow();await session.release();
  }finally{vi.useRealTimers();}
});
it("checks forward clock changes within a bounded interval",async()=>{
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date","performance"]});
  try{
    vi.setSystemTime(1000);
    const session=new OneTimeViewSession(async()=>{},()=>{}),close=vi.fn();
    session.limitUntil(100000,close);vi.setSystemTime(101000);
    expect(()=>session.assertActive()).toThrow();
    await vi.advanceTimersByTimeAsync(30000);
    expect(close).toHaveBeenCalledOnce();expect(session.signal.aborted).toBe(true);
  }finally{vi.useRealTimers();}
});

import { ONE_TIME_PRIVACY_RECHECK_MS, ONE_TIME_PROTECTION_WAIT_MS, stopOneTimePlayback } from "../one-time-view-session";
it("revokes an active view after a missed cross-context invalidation",async()=>{
  vi.useFakeTimers();
  try{
    const session=new OneTimeViewSession(async()=>{},()=>{}),close=vi.fn();
    let allowed=true;
    await session.watchPrivacy(async()=>allowed,close);
    allowed=false;
    await vi.advanceTimersByTimeAsync(ONE_TIME_PRIVACY_RECHECK_MS);
    expect(close).toHaveBeenCalledOnce();expect(session.signal.aborted).toBe(true);
    await session.release();expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
});
it("cancels UI protection wait but preserves the native flag owner until the delayed operation settles",async()=>{
  let complete!:()=>void;
  const held=new Promise<void>(resolve=>{complete=resolve;});
  const calls:boolean[]=[];const released=vi.fn();
  const session=new OneTimeViewSession(async enabled=>{calls.push(enabled);if(enabled)await held;},released);
  const pending=session.awaitProtection();
  const rejected=expect(pending).rejects.toThrow("cancelled");
  await Promise.resolve();session.cancel();await rejected;
  const releasing=session.release();
  expect(calls).toEqual([true]);expect(released).not.toHaveBeenCalled();
  complete();await releasing;expect(calls).toEqual([true,false]);expect(released).toHaveBeenCalledOnce();
});
it("bounds a stalled native protection UI wait without pretending the flag write finished",async()=>{
  vi.useFakeTimers();
  try{
    let complete!:()=>void;
    const held=new Promise<void>(resolve=>{complete=resolve;});
    const released=vi.fn(),session=new OneTimeViewSession(async enabled=>{if(enabled)await held;},released);
    const rejected=expect(session.awaitProtection()).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(ONE_TIME_PROTECTION_WAIT_MS);await rejected;
    const cleanup=session.release();expect(released).not.toHaveBeenCalled();
    complete();await cleanup;expect(released).toHaveBeenCalledOnce();expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
});
it("stops the isolated media decoder even if a playback API fails",()=>{
  const calls:string[]=[];
  stopOneTimePlayback({pause:()=>{calls.push("pause");throw Error("detached");},
    removeAttribute:name=>{calls.push(name);},load:()=>{calls.push("load");}});
  expect(calls).toEqual(["pause","src","load"]);
});

it("rejects privacy permission returned after its elapsed deadline even if the timeout callback was delayed",async()=>{
  const now=vi.spyOn(performance,"now").mockReturnValue(1000);
  const session=new OneTimeViewSession(async()=>{},()=>{}),close=vi.fn();
  try{
    let resolve!:(allowed:boolean)=>void;
    const pending=session.watchPrivacy(()=>new Promise<boolean>(done=>{resolve=done;}),close);
    const rejected=expect(pending).rejects.toThrow();
    await Promise.resolve();
    now.mockReturnValue(1000+ONE_TIME_PRIVACY_RECHECK_MS+1);
    resolve(true);
    await rejected;
    expect(close).toHaveBeenCalledOnce();expect(session.signal.aborted).toBe(true);
  }finally{now.mockRestore();await session.release();}
});


it("never reveals a one-time attachment on a late native protection success",async()=>{
  const now=vi.spyOn(performance,"now").mockReturnValue(1000);
  const calls:boolean[]=[];
  let release!:()=>void;
  const session=new OneTimeViewSession(async enabled=>{
    calls.push(enabled);
    if(enabled)await new Promise<void>(done=>{release=done;});
  },()=>{});
  try{
    const pending=expect(session.awaitProtection()).rejects.toThrow("timed out");
    await Promise.resolve();
    now.mockReturnValue(1000+ONE_TIME_PROTECTION_WAIT_MS+1);
    release();await pending;
    expect(session.signal.aborted).toBe(true);
    expect(()=>session.assertActive()).toThrow();
    await session.release();expect(calls).toEqual([true,false]);
  }finally{now.mockRestore();await session.release();}
});
it("does not enable screen protection after its viewing lease was cancelled before native admission",async()=>{
  const calls:boolean[]=[];
  const session=new OneTimeViewSession(async enabled=>{calls.push(enabled);},()=>{});
  const pending=expect(session.protect()).rejects.toThrow("cancelled");
  session.cancel();await pending;await session.release();
  expect(calls).toEqual([false]);
});
