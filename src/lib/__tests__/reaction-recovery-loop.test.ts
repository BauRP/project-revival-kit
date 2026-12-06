import { describe, expect, it, vi } from "vitest";
import { createReactionRecoveryLoop } from "../reaction-recovery-loop";
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
describe("workspace reaction recovery", () => {
  it("waits for Tor readiness, coalesces overlapping triggers and retries", async () => {
    let finish!: () => void;
    const recover = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const loop = createReactionRecoveryLoop(recover, vi.fn());
    loop.tick();
    await flush();
    expect(recover).not.toHaveBeenCalled();
    loop.setReady(true);
    await flush();
    loop.tick(); loop.tick();
    expect(recover).toHaveBeenCalledTimes(1);
    finish();
    await flush();
    expect(recover).toHaveBeenCalledTimes(2);
    loop.stop();
    finish();
    await flush();
    expect(recover).toHaveBeenCalledTimes(2);
  });
  it("invalidates pending dispatch permission on disconnect and stop", async () => {
    let guard: () => boolean = () => false;
    const recover = vi.fn(async (active: () => boolean) => { guard = active; });
    const loop = createReactionRecoveryLoop(recover, vi.fn());
    loop.setReady(true);
    await flush();
    expect(guard()).toBe(true);
    loop.setReady(false);
    expect(guard()).toBe(false);
    loop.tick();
    await flush();
    expect(recover).toHaveBeenCalledTimes(1);
    loop.stop();
    loop.setReady(true);
    await flush();
    expect(guard()).toBe(false);
  });
  it("allows a later recovery after a rejected attempt", async () => {
    const error = vi.fn();
    const recover = vi.fn().mockRejectedValueOnce(new Error("database")).mockResolvedValue(undefined);
    const loop = createReactionRecoveryLoop(recover, error);
    loop.setReady(true);
    await flush();
    expect(error).toHaveBeenCalledTimes(1);
    loop.tick();
    await flush();
    expect(recover).toHaveBeenCalledTimes(2);
    loop.stop();
  });
});

it("does not reauthorize a pre-disconnect recovery after Tor reconnects", async () => {
  let release!: () => void;
  const guards: Array<() => boolean> = [];
  const recover = vi.fn((active: () => boolean) => {
    guards.push(active);
    return new Promise<void>(resolve => { release = resolve; });
  });
  const loop = createReactionRecoveryLoop(recover, vi.fn());
  loop.setReady(true);
  await flush();
  loop.setReady(false);
  loop.setReady(true);
  expect(guards[0]()).toBe(false);
  release();
  await flush();
  expect(guards).toHaveLength(2);
  expect(guards[0]()).toBe(false);
  expect(guards[1]()).toBe(true);
  loop.stop();
  release();
  await flush();
});


it("retries a failed durable recovery without another readiness event and cancels on disconnect",async()=>{
  vi.useFakeTimers();
  const recover=vi.fn().mockRejectedValueOnce(Error("disk busy"))
    .mockRejectedValueOnce(Error("still busy")).mockResolvedValue(undefined);
  const loop=createReactionRecoveryLoop(recover,vi.fn());
  try {
    loop.setReady(true);
    await flush();
    await vi.advanceTimersByTimeAsync(4999);
    expect(recover).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(recover).toHaveBeenCalledTimes(2);
    loop.setReady(false);
    await vi.advanceTimersByTimeAsync(60000);
    expect(recover).toHaveBeenCalledTimes(2);
    loop.setReady(true);
    await flush();
    expect(recover).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60000);
    expect(recover).toHaveBeenCalledTimes(3);
  } finally {loop.stop();vi.useRealTimers();}
});

it("backs off after a failed reaction scan even with coalesced peer wakes",async()=>{
  vi.useFakeTimers();
  let fail!:(error:Error)=>void;
  const pending=new Promise<void>((_,reject)=>{fail=reject;});
  const recover=vi.fn().mockReturnValueOnce(pending).mockResolvedValue(undefined);
  const loop=createReactionRecoveryLoop(recover,vi.fn());
  try {
    loop.setReady(true);await flush();loop.tick();loop.tick();fail(Error("disk"));
    await vi.advanceTimersByTimeAsync(4999);expect(recover).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);expect(recover).toHaveBeenCalledTimes(2);
  } finally {loop.stop();vi.useRealTimers();}
});

it("unblock and peer wakes recover without reconnect but preserve failed-scan backoff",async()=>{
  vi.useFakeTimers();
  const recover=vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error("busy")).mockResolvedValue(undefined);
  const loop=createReactionRecoveryLoop(recover,vi.fn());
  try {
    loop.wake();await flush();expect(recover).not.toHaveBeenCalled();
    loop.setReady(true);await flush();expect(recover).toHaveBeenCalledTimes(1);
    loop.wake();await flush();expect(recover).toHaveBeenCalledTimes(2);
    loop.wake();loop.wake();await vi.advanceTimersByTimeAsync(4999);
    expect(recover).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);expect(recover).toHaveBeenCalledTimes(3);
    loop.stop();loop.wake();await flush();expect(recover).toHaveBeenCalledTimes(3);
  } finally {loop.stop();vi.useRealTimers();}
});
