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


it("revokes old inbox cursor and work admission on reset during an outstanding page read",async()=>{
  const {io,recovery}=fixture(20);
  let release!:(keys:string[])=>void;
  io.keys.mockImplementationOnce(()=>new Promise<string[]>(done=>{release=done;}));
  const old=recovery.run(()=>true);
  recovery.reset();
  release(["015","016"]);
  expect(await old).toBe(false);
  expect(io.process).not.toHaveBeenCalled();
  expect(await recovery.run(()=>true)).toBe(true);
  expect(io.keys.mock.calls[1][0]).toBeUndefined();
  expect(io.process.mock.calls[0][0]).toBe("000");
});
it("does not advance a restarted cursor from a late old processing completion",async()=>{
  const {io,recovery}=fixture(20);
  let release!:()=>void,guard=()=>true;
  io.process.mockImplementationOnce(async(_id,active)=>{
    guard=active;await new Promise<void>(done=>{release=done;});
  });
  const old=recovery.run(()=>true);
  await Promise.resolve();
  recovery.reset();
  expect(guard()).toBe(false);
  release();expect(await old).toBe(false);
  expect(await recovery.run(()=>true)).toBe(true);
  expect(io.keys.mock.calls[1][0]).toBeUndefined();
  expect(io.process.mock.calls[1][0]).toBe("000");
});
