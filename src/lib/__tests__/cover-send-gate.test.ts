import { describe, expect, it, vi } from "vitest";
import { CoverSendGate } from "../cover-send-gate";
describe("optional cover traffic single flight", () => {
  it("does not overlap timer and manual sends or restore a stopped permission", async () => {
    let release!: (value:boolean) => void;
    let active = () => false;
    const gate = new CoverSendGate(() => true);
    const send = vi.fn((guard: () => boolean) => {
      active = guard;
      return new Promise<boolean>(resolve => { release = resolve; });
    });
    const first = gate.send(send);
    expect(active()).toBe(true);
    expect(await gate.send(send)).toBe(false);
    gate.stop();
    expect(active()).toBe(false);
    expect(await gate.send(send)).toBe(false);
    release(false);
    await first;
    expect(await gate.send(async guard => guard())).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("rechecks privacy permission during asynchronous preparation", async () => {
    let enabled = true;
    const gate = new CoverSendGate(() => enabled);
    expect(await gate.send(async active => {
      enabled = false;
      return active();
    })).toBe(false);
    const send = vi.fn(async () => true);
    expect(await gate.send(send)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
  it("releases a rejected send so the next timer can try again", async () => {
    const gate = new CoverSendGate(() => true);
    await expect(gate.send(async () => { throw Error("bridge"); })).rejects.toThrow("bridge");
    expect(await gate.send(async () => true)).toBe(true);
  });
});
