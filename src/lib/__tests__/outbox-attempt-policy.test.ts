import { describe, expect, it } from "vitest";
import { shouldStopPeerDrain, textOutboxDisposition } from "../outbox-attempt-policy";
import type { StoredMessage } from "../dexie-db";

const row: StoredMessage = {
  id: "m", from: "self", to: "peer", text: "", timestamp: 1, status: "pending",
};
const frame = { id: "m", peer: "peer" };
describe("durable Tor retry eligibility", () => {
  it("retires terminal queue entries without changing history", () => {
    expect(textOutboxDisposition(undefined, frame, "self", false, 100)).toBe("retire");
    expect(textOutboxDisposition(row, frame, "self", true, 100)).toBe("retire");
    expect(textOutboxDisposition({ ...row, deleteAt: 100 }, frame, "self", false, 100)).toBe("retire");
    for (const status of ["delivered", "read"] as const)
      expect(textOutboxDisposition({ ...row, status }, frame, "self", false, 100)).toBe("retire");
    expect(row.status).toBe("pending");
  });
  it("defers on missing identity, conflicting route or damaged deadline", () => {
    expect(textOutboxDisposition(row, frame, null, false, 100)).toBe("defer");
    expect(textOutboxDisposition(row, { ...frame, peer: "other" }, "self", false, 100)).toBe("defer");
    expect(textOutboxDisposition({ ...row, deleteAt: "invalid" }, frame, "self", false, 100)).toBe("defer");
    expect(textOutboxDisposition(row, frame, "self", false, NaN)).toBe("defer");
  });
  it("keeps live pending and sent frames retryable until recipient ACK", () => {
    expect(textOutboxDisposition(row, frame, "self", false, 100)).toBe("send");
    expect(textOutboxDisposition({ ...row, status: "sent", deleteAt: 101 }, frame, "self", false, 100)).toBe("send");
  });
  it("does not let local skips block following control events", () => {
    expect(shouldStopPeerDrain("skipped")).toBe(false);
    expect(shouldStopPeerDrain("sent")).toBe(false);
    expect(shouldStopPeerDrain("failed")).toBe(true);
  });
});


import { PeerRetryWindow } from "../outbox-attempt-policy";
const queueItems = (count: number) => Array.from({length:count},(_,i)=>({id:String(i),createdAt:i}));
describe("bounded fair peer retry recovery",()=>{
  it("does not consume the socket budget for skipped local records",async()=>{
    const gate=new PeerRetryWindow(), seen:string[]=[];
    await gate.run("p",queueItems(24),()=>true,async item=>{
      seen.push(item.id); return Number(item.id)<20?"skipped":"sent";
    },()=>{});
    expect(seen).toHaveLength(24);
  });
  it("resumes beyond a full skipped window even if its last row disappeared",async()=>{
    const gate=new PeerRetryWindow(), seen:string[]=[];
    const rows=queueItems(70);
    const attempt=async(item:{id:string})=>{seen.push(item.id);return "skipped" as const;};
    await gate.run("p",rows,()=>true,attempt,()=>{});
    expect(seen).toHaveLength(64);
    await gate.run("p",rows.filter(x=>x.id!=="63"),()=>true,attempt,()=>{});
    expect(seen.slice(64)).toEqual(["64","65","66","67","68","69"]);
  });
  it("isolates record errors but stops on a real network failure",async()=>{
    const gate=new PeerRetryWindow(), seen:string[]=[];
    let failures=0;
    await gate.run("p",queueItems(5),()=>true,async item=>{
      seen.push(item.id);
      if(item.id==="0")throw Error("vault");
      return item.id==="2"?"failed":"sent";
    },()=>{failures++;});
    expect(seen).toEqual(["0","1","2"]);
    expect(failures).toBe(1);
  });
  it("does not continue after stop during a pending attempt",async()=>{
    const gate=new PeerRetryWindow(), seen:string[]=[];
    let active=true;
    await gate.run("p",queueItems(5),()=>active,async item=>{
      seen.push(item.id);active=false;return "skipped";
    },()=>{});
    expect(seen).toEqual(["0"]);
  });
});

it("selects only one bounded retry page and advances past thousands of skipped frames",async()=>{
  const gate=new PeerRetryWindow();
  const rows=queueItems(1000);
  const seen:string[]=[];
  const attempt=async(item:{id:string})=>{seen.push(item.id);return "skipped" as const;};
  for(let page=0;page<16;page++){
    const selection=gate.select("peer");
    for(const row of [...rows].reverse())selection.offer(row);
    expect(selection.items().length).toBeLessThanOrEqual(65);
    await gate.run("peer",selection.items(),()=>true,attempt,()=>{});
  }
  expect(seen).toEqual(rows.map(row=>row.id));
});
it("wraps when only rows before the retry cursor remain",async()=>{
  const gate=new PeerRetryWindow();
  const rows=queueItems(100);
  const first=gate.select("peer");
  for(const row of rows)first.offer(row);
  await gate.run("peer",first.items(),()=>true,async()=>"skipped",()=>{});
  const second=gate.select("peer");
  for(const row of rows.slice(0,10).reverse())second.offer(row);
  expect(second.items().map(row=>row.id)).toEqual(rows.slice(0,10).map(row=>row.id));
  expect(second.oldest?.id).toBe("0");
});


import { isTorRetryDue, TOR_RETRY_MAX_MS } from "../outbox-attempt-policy";
it("recovers plausible stranded Tor retries after a large backwards clock correction",()=>{
  const now=100_000, later=now+86_400_000;
  expect(isTorRetryDue({updatedAt:later,nextAttemptAt:later+15000},now)).toBe(true);
  expect(isTorRetryDue({updatedAt:later,nextAttemptAt:later},now)).toBe(true);
  expect(isTorRetryDue({updatedAt:now,nextAttemptAt:now+TOR_RETRY_MAX_MS},now)).toBe(false);
  expect(isTorRetryDue({updatedAt:now,nextAttemptAt:now+TOR_RETRY_MAX_MS+1},now)).toBe(false);
  expect(isTorRetryDue({updatedAt:later,nextAttemptAt:later+TOR_RETRY_MAX_MS+1},now)).toBe(false);
  expect(isTorRetryDue({updatedAt:now,nextAttemptAt:NaN},now)).toBe(false);
  expect(isTorRetryDue({updatedAt:now-100,nextAttemptAt:now},now)).toBe(true);
});

import { LocalOutboxAdmission } from "../outbox-attempt-policy";
it("defers local socket refusal for one peer without changing other peers or the durable retry clock",()=>{
  const admission=new LocalOutboxAdmission();
  expect(admission.allowed("a",0)).toBe(true);
  admission.defer("a",100);
  expect(admission.allowed("a",2099)).toBe(false);
  expect(admission.allowed("b",101)).toBe(true);
  expect(admission.allowed("a",2100)).toBe(true);
  admission.defer("a",2200);admission.clear();
  expect(admission.allowed("a",2201)).toBe(true);
  expect(admission.allowed("a",NaN)).toBe(false);
});


it("does not let an old retry page advance a reset fairness cursor after a late attempt",async()=>{
  const gate=new PeerRetryWindow(),rows=queueItems(70);
  let release!:(outcome:"skipped")=>void;
  const seen:string[]=[];
  const old=gate.run("peer",rows,()=>true,async item=>{
    seen.push(item.id);
    return item.id==="63"?new Promise<"skipped">(done=>{release=done;}):"skipped";
  },()=>{});
  for(let i=0;i<100&&!release;i++)await Promise.resolve();
  expect(seen).toHaveLength(64);
  gate.clear();release("skipped");await old;
  const next=gate.select("peer");for(const row of rows)next.offer(row);
  expect(next.items()[0].id).toBe("0");
});
