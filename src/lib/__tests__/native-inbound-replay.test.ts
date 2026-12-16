import { describe, expect, it, vi } from "vitest";
import { NativeInboundReplay, type NativeInboundEntry } from "../native-inbound-replay";
import { runAccountWipe } from "../account-wipe";
const entry = (i:number): NativeInboundEntry => ({id:i.toString(16).padStart(64,"0"),frame:"sealed-"+i});
function deferred() {
  let resolve!:()=>void;
  const promise = new Promise<void>(done=>{resolve=done;});
  return {promise,resolve};
}
function fixture(rows:NativeInboundEntry[]) {
  const queue=[...rows], offsets:number[]=[], log:string[]=[];
  const io={
    pending:vi.fn(async(offset:number)=>{offsets.push(offset);return {entries:queue.slice(offset,offset+8)};}),
    commit:vi.fn(async(frame:string)=>{log.push("commit:"+frame);}),
    acknowledge:vi.fn(async(id:string)=>{log.push("ack:"+id);const at=queue.findIndex(x=>x.id===id);if(at>=0)queue.splice(at,1);}),
    reportFailure:vi.fn(),
  };
  const replay=new NativeInboundReplay(io);
  replay.start();
  return {replay,io,queue,offsets,log};
}
describe("native sealed inbox replay integration",()=>{
  it("coalesces concurrent wakes and only removes entries after commit",async()=>{
    const {replay,queue,log}=fixture([entry(1),entry(2)]);
    const first=replay.run();
    expect(replay.run()).toBe(first);
    await first;
    expect(queue).toEqual([]);
    expect(log).toEqual(["commit:sealed-1","ack:"+entry(1).id,"commit:sealed-2","ack:"+entry(2).id]);
  });
  it("retains failures and advances beyond an entire failing page",async()=>{
    const {replay,io,queue,offsets}=fixture(Array.from({length:10},(_,i)=>entry(i+1)));
    io.commit.mockImplementation(async frame=>{if(Number(frame.slice(7))<=8)throw Error("storage unavailable");});
    await replay.run();
    expect(offsets).toEqual([0,8]);
    expect(queue.map(x=>x.frame)).toEqual(Array.from({length:8},(_,i)=>"sealed-"+(i+1)));
  });
  it("keeps committed entries if native removal fails and retries idempotently",async()=>{
    const {replay,io,queue}=fixture([entry(1)]);
    io.acknowledge.mockRejectedValueOnce(Error("disk busy"));
    await replay.run();
    expect(queue).toHaveLength(1);
    await replay.run();
    expect(queue).toHaveLength(0);
    expect(io.commit).toHaveBeenCalledTimes(2);
  });
  it("does not process a page returned after stop or a superseding generation",async()=>{
    const {replay,io}=fixture([entry(1)]);
    const gate=deferred();
    io.pending.mockImplementationOnce(async()=>{await gate.promise;return {entries:[entry(1)]};});
    const old=replay.run();
    await Promise.resolve();
    replay.stop();
    await replay.run();
    replay.start();
    gate.resolve();
    await old;
    expect(io.commit).not.toHaveBeenCalled();
    await replay.run();
    expect(io.commit).toHaveBeenCalledOnce();
  });
  it("drains an active commit before destructive account steps, without starting another",async()=>{
    const {replay,io,queue}=fixture([entry(1),entry(2)]);
    const entered=deferred(), finish=deferred();
    io.commit.mockImplementationOnce(async()=>{entered.resolve();await finish.promise;});
    const work=replay.run();
    await entered.promise;
    const log:string[]=[];
    const wipe=runAccountWipe({
      stopTransport:async()=>{replay.stop();await replay.waitForIdle();},
      deleteDatabases:async()=>{log.push("database");},
      clearNativeInbound:async()=>{log.push("native");},
      eraseIdentityKeys:async()=>{log.push("keys");},
    });
    await Promise.resolve();
    expect(log).toEqual([]);
    finish.resolve();
    await work;
    await wipe;
    expect(io.acknowledge).not.toHaveBeenCalled();
    expect(io.commit).toHaveBeenCalledOnce();
    expect(queue).toHaveLength(2);
    expect(log).toEqual(["database","native","keys"]);
  });
  it("aborts a destructive sequence on a stuck native read",async()=>{
    vi.useFakeTimers();
    try {
      const {replay,io}=fixture([entry(1)]);
      const gate=deferred();
      io.pending.mockImplementationOnce(async()=>{await gate.promise;return {entries:[entry(1)]};});
      const work=replay.run();
      await Promise.resolve();
      replay.stop();
      const deletes=vi.fn(async()=>{});
      const wipe=runAccountWipe({stopTransport:()=>replay.waitForIdle(50),deleteDatabases:deletes,clearNativeInbound:deletes,eraseIdentityKeys:deletes});
      const failure=expect(wipe).rejects.toThrow(/account deletion paused/);
      await vi.advanceTimersByTimeAsync(50);
      await failure;
      expect(deletes).not.toHaveBeenCalled();
      gate.resolve();
      await work;
      expect(io.commit).not.toHaveBeenCalled();
    } finally {vi.useRealTimers();}
  });
});

it("honors an arrival wake while processing a short final page",async()=>{
  const {replay,io,queue,offsets}=fixture([entry(1)]);
  const entered=deferred(),finish=deferred();
  io.commit.mockImplementationOnce(async()=>{entered.resolve();await finish.promise;});
  const flight=replay.run();
  await entered.promise;
  queue.push(entry(2));
  expect(replay.wake()).toBe(flight);
  expect(replay.wake()).toBe(flight);
  finish.resolve();
  await flight;
  expect(queue).toEqual([]);
  expect(offsets).toEqual([0,0]);
});
it("cancels a requested extra pass on stop before account deletion",async()=>{
  const {replay,io,queue}=fixture([entry(1)]);
  const entered=deferred(),finish=deferred();
  io.commit.mockImplementationOnce(async()=>{entered.resolve();await finish.promise;});
  const flight=replay.run();
  await entered.promise;
  replay.wake();
  replay.stop();
  finish.resolve();
  await replay.waitForIdle();
  await flight;
  expect(io.commit).toHaveBeenCalledOnce();
  expect(io.acknowledge).not.toHaveBeenCalled();
  expect(queue).toHaveLength(1);
});

it("reaches healthy frames beyond consecutive failed pages in the same wake",async()=>{
  const {replay,io,queue,offsets}=fixture(Array.from({length:26},(_,i)=>entry(i+1)));
  io.commit.mockImplementation(async frame=>{if(Number(frame.slice(7))<=24)throw Error("unreadable");});
  await replay.run();
  expect(offsets).toEqual([0,8,16,24]);
  expect(queue).toHaveLength(24);
  expect(io.acknowledge).toHaveBeenCalledTimes(2);
});
it("bounds all-failed scans and resumes at the next page",async()=>{
  const {replay,io,queue,offsets}=fixture(Array.from({length:40},(_,i)=>entry(i+1)));
  io.commit.mockImplementation(async()=>{throw Error("storage unavailable");});
  await replay.run();
  expect(offsets).toEqual([0,8,16,24]);
  expect(queue).toHaveLength(40);
  await replay.run();
  expect(offsets.slice(4)).toEqual([32,40]);
  expect(io.acknowledge).not.toHaveBeenCalled();
});
it("honors a fresh wake after restart without reviving the old page",async()=>{
  const {replay,io,queue}=fixture([entry(1)]);
  const entered=deferred(),finish=deferred();
  io.pending.mockImplementationOnce(async()=>{entered.resolve();await finish.promise;return {entries:[entry(2)]};});
  const old=replay.run();
  await entered.promise;
  replay.stop();
  replay.start();
  expect(replay.wake()).toBe(old);
  finish.resolve();
  await old;
  expect(io.commit).toHaveBeenCalledExactlyOnceWith("sealed-1");
  expect(queue).toEqual([]);
});

it("honors a queued arrival wake after a transient native page failure",async()=>{
  const {replay,io,queue}=fixture([entry(1)]);
  const entered=deferred(),finish=deferred();
  io.pending.mockImplementationOnce(async()=>{entered.resolve();await finish.promise;throw Error("bridge unavailable");});
  const old=replay.run();
  await entered.promise;
  expect(replay.wake()).toBe(old);
  finish.resolve();
  await old;
  expect(io.reportFailure).toHaveBeenCalledOnce();
  expect(io.commit).toHaveBeenCalledExactlyOnceWith("sealed-1");
  expect(queue).toEqual([]);
});
it("does not let an old rejected bridge read discard a new generation wake",async()=>{
  const {replay,io,queue}=fixture([entry(1)]);
  const entered=deferred(),finish=deferred();
  io.pending.mockImplementationOnce(async()=>{entered.resolve();await finish.promise;throw Error("old bridge");});
  const old=replay.run();
  await entered.promise;
  replay.stop();replay.start();replay.wake();
  finish.resolve();
  await old;
  expect(io.commit).toHaveBeenCalledExactlyOnceWith("sealed-1");
  expect(queue).toEqual([]);
});
it("still reports the original page failure when no wake is queued",async()=>{
  const {replay,io}=fixture([entry(1)]);
  io.pending.mockRejectedValueOnce(Error("bridge unavailable"));
  await expect(replay.run()).rejects.toThrow("bridge unavailable");
  expect(io.acknowledge).not.toHaveBeenCalled();
});

it("continues a productive large replay without waiting for another poll",async()=>{
  vi.useFakeTimers();
  try{
    const {replay,queue,io}=fixture(Array.from({length:257},(_,i)=>entry(i+1)));
    await replay.run();
    expect(queue).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(queue).toHaveLength(0);
    expect(io.acknowledge).toHaveBeenCalledTimes(257);
    replay.stop();expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
});
it("retains a wake received during the second replay pass and cancels follow-up on stop",async()=>{
  vi.useFakeTimers();
  try{
    const {replay,queue,io}=fixture([entry(1)]);
    const first=deferred(),second=deferred(),entered=deferred();
    io.commit.mockImplementationOnce(async()=>{await first.promise;})
      .mockImplementationOnce(async()=>{entered.resolve();await second.promise;});
    const work=replay.run();await Promise.resolve();
    // Wait for first commit to start before appending the next short page.
    await vi.advanceTimersByTimeAsync(0);
    queue.push(entry(2));replay.wake();first.resolve();await entered.promise;
    queue.push(entry(3));replay.wake();second.resolve();await work;
    expect(queue).toEqual([entry(3)]);
    replay.stop();await vi.advanceTimersByTimeAsync(50);
    expect(queue).toEqual([entry(3)]);
  }finally{vi.useRealTimers();}
});

it("continues past a failed cluster after useful native inbox progress",async()=>{
  vi.useFakeTimers();
  try{
    const {replay,io,queue}=fixture(Array.from({length:41},(_,i)=>entry(i+1)));
    io.commit.mockImplementation(async frame=>{
      const id=Number(frame.slice(7));
      if(id>=2&&id<=40)throw Error("unreadable");
    });
    await replay.run();
    expect(io.acknowledge).toHaveBeenCalledTimes(1);
    expect(queue).toContainEqual(entry(41));
    await vi.advanceTimersByTimeAsync(50);
    expect(io.acknowledge).toHaveBeenCalledTimes(2);
    expect(queue).not.toContainEqual(entry(41));
    expect(queue).toHaveLength(39);
    replay.stop();
    expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
});

it("bounds an inbox snapshot without overlapping bridge reads or committing its late payload",async()=>{
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout","performance"]});
  try{
    const {replay,io,queue}=fixture([entry(1)]);
    const entered=deferred(),held=deferred();
    io.pending.mockImplementationOnce(async()=>{entered.resolve();await held.promise;return {entries:[entry(2)]};});
    const first=replay.run(),failure=expect(first).rejects.toThrow("snapshot timed out");
    await entered.promise;await vi.advanceTimersByTimeAsync(5000);await failure;
    await expect(replay.wake()).rejects.toThrow("snapshot still pending");
    expect(io.pending).toHaveBeenCalledOnce();expect(io.commit).not.toHaveBeenCalled();
    held.resolve();await vi.advanceTimersByTimeAsync(0);
    expect(io.commit).toHaveBeenCalledExactlyOnceWith("sealed-1");
    expect(queue).toEqual([]);replay.stop();expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
});

it("wakes fresh inbox recovery when the elapsed deadline wins before the timer callback",async()=>{
  let elapsed=0;
  const clock=vi.spyOn(performance,"now").mockImplementation(()=>elapsed);
  try{
    const {replay,io,queue}=fixture([entry(1)]);
    io.pending.mockImplementationOnce(async()=>{elapsed=5001;return {entries:[entry(2)]};});
    await replay.run();
    expect(io.pending).toHaveBeenCalledTimes(2);
    expect(io.commit).toHaveBeenCalledExactlyOnceWith("sealed-1");
    expect(io.reportFailure).toHaveBeenCalledOnce();
    expect(queue).toEqual([]);replay.stop();
  }finally{clock.mockRestore();}
});


it("recovers after stop/start followed by ordinary polling while the old commit is still settling",async()=>{
  const {replay,io,queue}=fixture([entry(1)]);
  const entered=deferred(),finish=deferred();
  io.commit.mockImplementationOnce(async()=>{entered.resolve();await finish.promise;});
  const old=replay.run();
  await entered.promise;
  replay.stop();replay.start();
  expect(replay.run()).toBe(old);
  finish.resolve();await old;
  expect(io.commit).toHaveBeenCalledTimes(2);
  expect(io.acknowledge).toHaveBeenCalledOnce();
  expect(queue).toEqual([]);
  replay.stop();
});
