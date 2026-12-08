import { describe, expect, it, vi } from "vitest";
import { PeerOutboxDrain } from "../peer-outbox-drain";
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
describe("independent bounded Tor peer recovery", () => {
  it("lets other peers progress while a slow peer is waiting", async () => {
    const gate = new PeerOutboxDrain(2), slow = deferred(), fastDone = deferred();
    const order: string[] = [];
    const task = gate.drain(["slow", "fast", "next"], async peer => {
      if (peer === "slow") await slow.promise;
      order.push(peer);
      if (peer === "next") fastDone.release();
    }, () => true, () => {});
    await fastDone.promise;
    expect(order).toEqual(["fast", "next"]);
    slow.release();
    await task;
    expect(order).toEqual(["fast", "next", "slow"]);
  });
  it("coalesces reconnect and polling for the same peer and caps active lanes", async () => {
    const gate = new PeerOutboxDrain(2), wait = deferred(), work = vi.fn(() => wait.promise);
    const first = gate.run("a", work, () => true);
    expect(gate.run("a", work, () => true)).toBe(first);
    const second = gate.run("b", work, () => true);
    await gate.run("c", work, () => true);
    expect(gate.activeFlights).toHaveLength(2);
    expect(work).toHaveBeenCalledTimes(2);
    wait.release();
    await Promise.all([first, second]);
    expect(gate.activeFlights).toHaveLength(0);
  });
  it("continues independent work after a peer failure and stops on cancellation", async () => {
    const gate = new PeerOutboxDrain(1), seen: string[] = [];
    let active = true;
    const error = vi.fn();
    await gate.drain(["bad", "good", "late"], async peer => {
      seen.push(peer);
      if (peer === "bad") throw new Error("network");
      active = false;
    }, () => active, error);
    expect(seen).toEqual(["bad", "good"]);
    expect(error).toHaveBeenCalledOnce();
  });
});


describe("poll recovery while reconnect lanes are occupied", () => {
  it("does not silently drop a due peer when every lane is busy", async () => {
    const gate = new PeerOutboxDrain(1), wait = deferred(), seen: string[] = [];
    const busy = gate.run("reconnect", () => wait.promise, () => true);
    const task = gate.drain(["due","due","next"], async peer => { seen.push(peer); },
      () => true, () => {});
    await Promise.resolve();
    expect(seen).toEqual([]);
    wait.release();
    await Promise.all([busy, task]);
    expect(seen).toEqual(["due","next"]);
  });
  it("rechecks cancellation after waiting for a rejected occupied lane", async () => {
    const gate = new PeerOutboxDrain(1), wait = deferred();
    let active = true;
    const busy = gate.run("reconnect", async () => { await wait.promise; throw Error("offline"); }, () => true);
    const rejected = expect(busy).rejects.toThrow("offline");
    const work = vi.fn(async () => {});
    const task = gate.drain(["due"], work, () => active, () => {});
    active = false;
    wait.release();
    await Promise.all([rejected, task]);
    expect(work).not.toHaveBeenCalled();
  });
});


it("uses free capacity for independent peers instead of waiting twice for an existing reconnect",async()=>{
  const gate=new PeerOutboxDrain(2), slow=deferred(), fast=deferred();
  const existing=gate.run("slow",()=>slow.promise,()=>true);
  const seen:string[]=[];
  const task=gate.drain(["slow","next","last"],async peer=>{
    seen.push(peer);if(peer==="last")fast.release();
  },()=>true,()=>{});
  await fast.promise;expect(seen).toEqual(["next","last"]);
  slow.release();await Promise.all([existing,task]);
  expect(gate.activeFlights).toHaveLength(0);
});
