import { describe, expect, it, vi } from "vitest";
import { RawInboxRecovery } from "../raw-inbox-recovery";

function fixture(count: number) {
  const pending=Array.from({length:count},(_,i)=>String(i).padStart(3,"0"));
  const io={
    keys:vi.fn(async(after:string|undefined,limit:number)=>pending.filter(x=>after===undefined||x>after).slice(0,limit)),
    process:vi.fn(async(id:string,_active:()=>boolean)=>{const i=pending.indexOf(id);if(i>=0)pending.splice(i,1);}),
    report:vi.fn(),
  };
  return {pending,io,recovery:new RawInboxRecovery(io)};
}
describe("live encrypted inbox recovery",()=>{
  it("advances past retained failures and retries them on a later sweep",async()=>{
    const {pending,io,recovery}=fixture(18);
    io.process.mockRejectedValueOnce(Error("vault unavailable"));
    await recovery.run(()=>true);
    expect(pending).toEqual(["000","016","017"]);
    await recovery.run(()=>true);
    expect(pending).toEqual(["000"]);
    await recovery.run(()=>true);
    expect(pending).toEqual([]);
    expect(io.report).toHaveBeenCalledOnce();
  });
  it("does not process keys returned after shutdown",async()=>{
    const {io,recovery}=fixture(2);
    let active=true;
    io.keys.mockImplementationOnce(async()=>{active=false;return ["000","001"];});
    await recovery.run(()=>active);
    expect(io.process).not.toHaveBeenCalled();
  });
  it("restarts from the first key after explicit reset",async()=>{
    const {io,recovery}=fixture(20);
    io.process.mockRejectedValueOnce(Error("retained"));
    await recovery.run(()=>true);
    recovery.reset();
    await recovery.run(()=>true);
    expect(io.keys.mock.calls[1][0]).toBeUndefined();
  });
});

it("signals productive full pages for immediate bounded continuation, but backs off failed pages",async()=>{
  const {pending,io,recovery}=fixture(34);
  expect(await recovery.run(()=>true)).toBe(true);
  expect(pending).toHaveLength(18);
  io.process.mockRejectedValue(Error("vault unavailable"));
  expect(await recovery.run(()=>true)).toBe(false);
  expect(pending).toHaveLength(18);
  io.process.mockImplementation(async id=>{const i=pending.indexOf(id);if(i>=0)pending.splice(i,1);});
  expect(await recovery.run(()=>true)).toBe(false);
  expect(pending).toHaveLength(16);
  expect(await recovery.run(()=>true)).toBe(true);
  expect(pending).toHaveLength(0);
  expect(await recovery.run(()=>true)).toBe(false);
});
