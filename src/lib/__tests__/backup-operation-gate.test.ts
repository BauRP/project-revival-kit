import { describe, expect, it, vi } from "vitest";
import { BackupOperationGate } from "../backup-operation-gate";
import { runAccountWipe } from "../account-wipe";
describe("archive admission and account deletion", () => {
  it("rejects parallel memory-heavy operations and releases after failure", async () => {
    const gate=new BackupOperationGate();
    const work=gate.run(async()=>{throw Error("disk");});
    const second=vi.fn(async()=>1);
    await expect(gate.run(second)).rejects.toThrow("Another backup operation");
    await expect(work).rejects.toThrow("disk");
    expect(second).not.toHaveBeenCalled();
    await expect(gate.run(second)).resolves.toBe(1);
  });
  it("waits for a committed restore before destructive stages and closes admission",async()=>{
    const gate=new BackupOperationGate();
    let finish!:()=>void;
    const work=gate.run(()=>new Promise<void>(resolve=>{finish=resolve;}));
    await Promise.resolve();
    const erase=vi.fn(async()=>{});
    const wipe=runAccountWipe({stopTransport:()=>gate.closeAndWait(),
      deleteDatabases:erase,clearNativeInbound:erase,eraseIdentityKeys:erase});
    await Promise.resolve();
    expect(erase).not.toHaveBeenCalled();
    await expect(gate.run(async()=>1)).rejects.toThrow("Account deletion");
    finish();
    await work;await wipe;
    expect(erase).toHaveBeenCalledTimes(3);
  });
  it("stops wipe on a stuck file operation rather than erasing live storage",async()=>{
    vi.useFakeTimers();
    try {
      const gate=new BackupOperationGate();
      let finish!:()=>void;
      const work=gate.run(()=>new Promise<void>(resolve=>{finish=resolve;}));
      await Promise.resolve();
      const erase=vi.fn(async()=>{});
      const wipe=runAccountWipe({stopTransport:()=>gate.closeAndWait(50),
        deleteDatabases:erase,clearNativeInbound:erase,eraseIdentityKeys:erase});
      const failed=expect(wipe).rejects.toThrow("account deletion paused");
      await vi.advanceTimersByTimeAsync(50);
      await failed;
      expect(erase).not.toHaveBeenCalled();
      finish();await work;
    } finally {vi.useRealTimers();}
  });
});
