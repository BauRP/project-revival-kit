import { describe, expect, it } from "vitest";
import { isValidDispatchId, shouldAckDispatch, shouldNotifyDispatch, sameOutgoingDispatchRoute, planOutgoingTextCommit } from "../dispatch-commit";
describe("durable Tor dispatch acknowledgement", () => {
  it("only ACKs accepted or already committed events", () => {
    expect(shouldAckDispatch("committed")).toBe(true);
    expect(shouldAckDispatch("duplicate")).toBe(true);
    expect(shouldAckDispatch("rejected")).toBe(false);
  });
  it("notifies the UI exactly once", () => {
    expect(shouldNotifyDispatch("committed")).toBe(true);
    expect(shouldNotifyDispatch("duplicate")).toBe(false);
    expect(shouldNotifyDispatch("rejected")).toBe(false);
  });
  it("rejects missing, oversized or control-character identifiers", () => {
    expect(isValidDispatchId("a-valid-message")).toBe(true);
    expect(isValidDispatchId("")).toBe(false);
    expect(isValidDispatchId("a".repeat(129))).toBe(false);
    expect(isValidDispatchId("newline\n")).toBe(false);
  });
});
describe("single-flight outgoing Tor routing", () => {
  it("coalesces only dispatches addressed to the same peer and event type", () => {
    const expected={peer:"sender.onion",kind:"text_message"};
    expect(sameOutgoingDispatchRoute(expected,expected)).toBe(true);
    expect(sameOutgoingDispatchRoute(expected,{...expected,peer:"other.onion"})).toBe(false);
    expect(sameOutgoingDispatchRoute(expected,{...expected,kind:"message_lifecycle"})).toBe(false);
  });
});

describe("atomic outgoing text handoff", () => {
  const msg = {id:"id",from:"self",to:"peer",timestamp:100,text:"secret",status:"pending"};
  const queued = {peer:"peer",kind:"text_message"};
  it("creates message and frame together, or repairs only an explicitly retried legacy gap", () => {
    expect(planOutgoingTextCommit(msg,undefined,undefined,false,100)).toBe("insert-both");
    expect(planOutgoingTextCommit(msg,msg,undefined,false,100)).toBe("insert-frame");
    expect(planOutgoingTextCommit(msg,msg,queued,false,100)).toBe("retry");
  });
  it("does not recreate a delivered or read dispatch", () => {
    for(const status of ["delivered","read"])
      expect(planOutgoingTextCommit(msg,{...msg,status},undefined,false,100)).toBe("delivered");
  });
  it("rejects changed content, orphaned frames and route collisions", () => {
    expect(()=>planOutgoingTextCommit(msg,{...msg,text:"changed"},queued,false,100)).toThrow();
    expect(()=>planOutgoingTextCommit(msg,undefined,queued,false,100)).toThrow();
    expect(()=>planOutgoingTextCommit(msg,msg,{...queued,peer:"wrong"},false,100)).toThrow();
    expect(()=>planOutgoingTextCommit(msg,msg,{...queued,kind:"profile_update"},false,100)).toThrow();
  });
  it("never creates a frame after deletion or expiration", () => {
    expect(()=>planOutgoingTextCommit(msg,undefined,undefined,true,100)).toThrow();
    const expired = {...msg,deleteAt:100};
    expect(()=>planOutgoingTextCommit(expired,undefined,undefined,false,100)).toThrow();
    expect(()=>planOutgoingTextCommit(msg,expired,queued,false,100)).toThrow();
  });
});

import { finishCommittedTextDispatch } from "../dispatch-commit";
describe("scheduled durable handoff", () => {
  it("returns after commit without waiting for an unavailable peer", async () => {
    let calls = 0;
    const attempt = async () => { calls++; return true; };
    expect(await finishCommittedTextDispatch(false, true, attempt, () => {})).toBe(false);
    expect(calls).toBe(0);
    expect(await finishCommittedTextDispatch(true, true, attempt, () => {})).toBe(true);
    expect(calls).toBe(0);
    expect(await finishCommittedTextDispatch(false, false, attempt, () => {})).toBe(true);
    expect(calls).toBe(1);
  });
  it("retains the durable owner when an immediate socket attempt fails", async () => {
    let failures = 0;
    expect(await finishCommittedTextDispatch(false, false, async () => { throw new Error("offline"); },
      () => { failures++; })).toBe(false);
    expect(failures).toBe(1);
  });
});

import { assertTextHandoffAllowed } from "../dispatch-commit";
it("requires the latest scheduled authority after asynchronous encryption",async()=>{
  await expect(assertTextHandoffAllowed()).resolves.toBeUndefined();
  await expect(assertTextHandoffAllowed(async()=>true)).resolves.toBeUndefined();
  await expect(assertTextHandoffAllowed(async()=>false)).rejects.toThrow("no longer authorized");
  await expect(assertTextHandoffAllowed(async()=>{throw Error("storage unavailable");})).rejects.toThrow("storage unavailable");
});


import { planLocalScheduledTextCommit } from "../dispatch-commit";
it("preserves authenticated scheduled local history on retries without overwriting collisions",()=>{
  const msg={id:"local",from:"self",to:"support",timestamp:100,text:"private",silent:true,deleteAt:500};
  expect(planLocalScheduledTextCommit(msg,undefined,false,200)).toBe("insert");
  expect(planLocalScheduledTextCommit(msg,{...msg},false,200)).toBe("existing");
  for(const existing of [{...msg,text:"other"},{...msg,timestamp:101},
    {...msg,silent:false},{...msg,deleteAt:600},{...msg,media:{id:"file"}}])
    expect(()=>planLocalScheduledTextCommit(msg,existing,false,200)).toThrow("collision");
  expect(()=>planLocalScheduledTextCommit(msg,msg,true,200)).toThrow("removed");
  expect(()=>planLocalScheduledTextCommit(msg,msg,false,500)).toThrow("expired");
});

import { assertScheduledCommitDue } from "../dispatch-commit";
it("blocks a new scheduled commit after a clock rollback but reconciles existing local history",()=>{
  const msg={id:"scheduled",from:"self",to:"support",timestamp:100,text:"private"};
  expect(()=>assertScheduledCommitDue(100,99)).toThrow("not due");
  expect(()=>assertScheduledCommitDue(100,100)).not.toThrow();
  expect(()=>assertScheduledCommitDue(100,NaN)).toThrow();
  expect(()=>planLocalScheduledTextCommit(msg,undefined,false,99)).toThrow("not due");
  expect(planLocalScheduledTextCommit(msg,msg,false,99)).toBe("existing");
});
