import { beforeEach, describe, expect, it, vi } from "vitest";
const db=vi.hoisted(()=>({
  message:vi.fn(),queued:vi.fn(),marker:vi.fn(),add:vi.fn(),transaction:vi.fn(),
}));
vi.mock("../dexie-db",()=>({dxdb:{
  messages:{get:db.message},outbox:{get:db.queued},
  lifecycle:{get:db.marker,add:db.add},transaction:db.transaction,
}}));
import { reserveScheduledCancellation } from "../scheduled-cancellation";
import { planOutgoingTextCommit } from "../dispatch-commit";
beforeEach(()=>{
  vi.resetAllMocks();
  db.transaction.mockImplementation(async (_mode,_tables,work)=>work());
  db.message.mockResolvedValue(undefined);
  db.queued.mockResolvedValue(undefined);
  db.marker.mockResolvedValue(undefined);
  db.add.mockResolvedValue(undefined);
});
describe("scheduled cancellation durable admission",()=>{
  it("commits the existing canonical deletion marker before schedule cleanup",async()=>{
    expect(await reserveScheduledCancellation("schedule",()=>true)).toBe("cancelled");
    expect(db.transaction.mock.calls[0][0]).toBe("rw");
    expect(db.transaction.mock.calls[0][1]).toHaveLength(3);
    expect(db.add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      key:JSON.stringify(["deleted-message","schedule"]),chatKey:"deleted-message-local",
      messageId:"schedule",data:expect.objectContaining({deleted:true}),
    }));
    expect(()=>planOutgoingTextCommit({
      id:"schedule",from:"self",to:"peer",timestamp:100,text:"hello",
    },undefined,undefined,true,100)).toThrow("removed");
  });
  it("cannot cancel an already handed-off record or an orphaned frame",async()=>{
    db.message.mockResolvedValueOnce({id:"schedule"});
    expect(await reserveScheduledCancellation("schedule",()=>true)).toBe("handed-off");
    db.queued.mockResolvedValueOnce({id:"schedule"});
    expect(await reserveScheduledCancellation("schedule",()=>true)).toBe("handed-off");
    expect(db.add).not.toHaveBeenCalled();
  });
  it("retains a previously committed marker and fails if the transaction cannot save",async()=>{
    db.marker.mockResolvedValueOnce({});
    expect(await reserveScheduledCancellation("schedule",()=>true)).toBe("cancelled");
    expect(db.add).not.toHaveBeenCalled();
    db.add.mockRejectedValueOnce(new Error("disk full"));
    await expect(reserveScheduledCancellation("schedule",()=>true)).rejects.toThrow("disk full");
    await expect(reserveScheduledCancellation("schedule",()=>false)).rejects.toThrow("interrupted");
  });
});

it("does not reserve an expired/cancelled ID after another window already committed it",async()=>{
  db.message.mockResolvedValueOnce({id:"expired",status:"delivered"});
  expect(await reserveScheduledCancellation("expired",()=>true)).toBe("handed-off");
  expect(db.add).not.toHaveBeenCalled();
  db.marker.mockResolvedValueOnce({data:{deleted:true}});
  expect(await reserveScheduledCancellation("expired",()=>true)).toBe("cancelled");
  expect(db.add).not.toHaveBeenCalled();
});

import { ScheduledRuntimeAdmission } from "../scheduled-policy";
it("does not reserve a cancellation marker when transfer revokes runtime during durable reads",async()=>{
  const runtime=new ScheduledRuntimeAdmission();
  runtime.start();
  db.message.mockImplementationOnce(async()=>{runtime.revoke();return undefined;});
  await expect(reserveScheduledCancellation("expired",()=>runtime.active)).rejects.toThrow("interrupted");
  expect(db.add).not.toHaveBeenCalled();
});
