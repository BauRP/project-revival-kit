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
