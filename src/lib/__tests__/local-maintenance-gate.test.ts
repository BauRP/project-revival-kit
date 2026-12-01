import { describe, expect, it, vi } from "vitest";
import { LocalMaintenanceGate } from "../local-maintenance-gate";

describe("local maintenance shutdown", () => {
  it("coalesces repeated work and waits for already admitted writes before deletion", async () => {
    const gate = new LocalMaintenanceGate();
    let release!: () => void;
    const task = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const first = gate.run("history", task);
    expect(gate.run("history", task)).toBe(first);
    await Promise.resolve();
    let closed = false;
    const stopping = gate.closeAndWait().then(() => { closed = true; });
    await gate.run("media", task);
    expect(closed).toBe(false);
    expect(task).toHaveBeenCalledOnce();
    release();
    await stopping;
    expect(closed).toBe(true);
    expect(gate.isClosed).toBe(true);
  });
  it("does not start work queued immediately before deletion", async () => {
    const gate = new LocalMaintenanceGate();
    const task = vi.fn(async () => {});
    const queued = gate.run("history", task);
    await gate.closeAndWait();
    await queued;
    expect(task).not.toHaveBeenCalled();
  });
  it("aborts a timed-out wipe without reopening admission", async () => {
    const gate = new LocalMaintenanceGate();
    let release!: () => void;
    const work = gate.run("history", () => new Promise<void>(resolve => { release = resolve; }));
    await Promise.resolve();
    await expect(gate.closeAndWait(1)).rejects.toThrow("account deletion aborted");
    const late = vi.fn(async () => {});
    await gate.run("media", late);
    expect(late).not.toHaveBeenCalled();
    release();
    await work;
    await gate.closeAndWait();
  });
});
