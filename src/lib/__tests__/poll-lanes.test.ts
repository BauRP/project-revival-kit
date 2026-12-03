import { describe, expect, it, vi } from "vitest";
import { PollLanes } from "../poll-lanes";

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

describe("independent Tor maintenance lanes", () => {
  it("keeps status and incoming replay responsive during a slow outgoing attempt", async () => {
    const lanes = new PollLanes(vi.fn());
    let release!: () => void;
    const outgoing = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const status = vi.fn(async () => {});
    const inbound = vi.fn(async () => {});
    lanes.start();
    lanes.run("outbound", outgoing);
    lanes.run("outbound", outgoing);
    lanes.run("status", status);
    lanes.run("inbound", inbound);
    await flush();
    expect(outgoing).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledTimes(1);
    expect(inbound).toHaveBeenCalledTimes(1);
    lanes.run("status", status);
    await flush();
    expect(status).toHaveBeenCalledTimes(2);
    release();
    await flush();
    lanes.stop();
  });
  it("invalidates old work across a restart without overlapping a lane", async () => {
    const lanes = new PollLanes(vi.fn());
    let guard = () => false;
    let release!: () => void;
    lanes.start();
    lanes.run("outbound", active => {
      guard = active;
      return new Promise<void>(resolve => { release = resolve; });
    });
    await flush();
    expect(guard()).toBe(true);
    lanes.stop();
    lanes.start();
    expect(guard()).toBe(false);
    const next = vi.fn(async () => {});
    lanes.run("outbound", next);
    await flush();
    expect(next).not.toHaveBeenCalled();
    release();
    await flush();
    lanes.run("outbound", next);
    await flush();
    expect(next).toHaveBeenCalledTimes(1);
    lanes.stop();
  });
  it("does not start deferred work after stop and recovers rejected lanes", async () => {
    const report = vi.fn();
    const lanes = new PollLanes(report);
    const work = vi.fn(async () => {});
    lanes.start();
    lanes.run("status", work);
    lanes.stop();
    await flush();
    expect(work).not.toHaveBeenCalled();
    lanes.start();
    lanes.run("status", async () => { throw new Error("bridge"); });
    await flush();
    expect(report).toHaveBeenCalledWith("status");
    lanes.run("status", work);
    await flush();
    expect(work).toHaveBeenCalledTimes(1);
    lanes.stop();
  });
});

it("waits for an already started outgoing operation before database removal", async () => {
  const lanes = new PollLanes(vi.fn());
  let finish!: () => void;
  lanes.start();
  lanes.run("outbound", () => new Promise<void>(resolve => { finish = resolve; }));
  await flush();
  lanes.stop();
  let settled = false;
  const idle = lanes.waitForIdle().then(() => { settled = true; });
  await flush();
  expect(settled).toBe(false);
  finish();
  await idle;
  expect(settled).toBe(true);
});


it("keeps media retries independent of a slow message drain and includes them in shutdown", async () => {
  const lanes = new PollLanes(vi.fn());
  let finishText!: () => void, finishMedia!: () => void;
  const media = vi.fn(() => new Promise<void>(resolve => { finishMedia = resolve; }));
  lanes.start();
  lanes.run("outbound", () => new Promise<void>(resolve => { finishText = resolve; }));
  lanes.run("media", media);
  lanes.run("media", media);
  await flush();
  expect(media).toHaveBeenCalledTimes(1);
  lanes.stop();
  let settled = false;
  const idle = lanes.waitForIdle().then(() => { settled = true; });
  finishText();
  await flush();
  expect(settled).toBe(false);
  finishMedia();
  await idle;
  expect(settled).toBe(true);
});


it("coalesces explicit wakes into one follow-up without accumulating periodic polls", async () => {
  const lanes = new PollLanes(vi.fn());
  let release!: () => void;
  const first = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
  const next = vi.fn(async () => {});
  lanes.start();
  lanes.run("outbound", first);
  await flush();
  for (let i=0;i<20;i++) {
    lanes.run("outbound", next);
    lanes.wake("outbound", next);
  }
  expect(next).not.toHaveBeenCalled();
  release();
  await flush();
  expect(next).toHaveBeenCalledTimes(1);
  lanes.stop();
});

it("discards old explicit wakes on stop and allows only a fresh generation wake", async () => {
  const lanes=new PollLanes(vi.fn());
  let finish!:()=>void;
  lanes.start();
  lanes.run("outbound",()=>new Promise<void>(resolve=>{finish=resolve;}));
  await flush();
  const old=vi.fn(async()=>{}), fresh=vi.fn(async()=>{});
  lanes.wake("outbound",old);
  lanes.stop();
  lanes.start();
  lanes.wake("outbound",fresh);
  finish();
  await flush();
  expect(old).not.toHaveBeenCalled();
  expect(fresh).toHaveBeenCalledTimes(1);
  lanes.stop();
});

it("never starts a queued wake during account shutdown even if the old work fails",async()=>{
  const lanes=new PollLanes(vi.fn());
  let reject!: (reason:unknown)=>void;
  lanes.start();
  lanes.run("inbound",()=>new Promise<void>((_,fail)=>{reject=fail;}));
  await flush();
  const next=vi.fn(async()=>{});
  lanes.wake("inbound",next);
  lanes.stop();
  const idle=lanes.waitForIdle();
  reject(new Error("bridge unavailable"));
  await idle;
  expect(next).not.toHaveBeenCalled();
});
