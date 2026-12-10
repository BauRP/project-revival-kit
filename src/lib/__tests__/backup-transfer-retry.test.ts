import { expect, it } from "vitest";
import { encryptedArchiveFingerprint } from "../backup-transfer-retry";
it("binds retry to exact archive content, including range boundaries",()=>{
  const prefix="a".repeat(512*1024-1);
  const archive=prefix+"😀end";
  const digest=encryptedArchiveFingerprint(archive);
  expect(encryptedArchiveFingerprint(archive)).toBe(digest);
  expect(encryptedArchiveFingerprint(prefix+"😁end")).not.toBe(digest);
  expect(encryptedArchiveFingerprint(archive+" ")).not.toBe(digest);
  expect(encryptedArchiveFingerprint("different")).not.toBe(digest);
  expect(()=>encryptedArchiveFingerprint("")).toThrow();
});

import {readTransferCheckpoint,transferIdentityFingerprint} from "../backup-transfer-retry";
it("validates a bounded checkpoint and binds both original public keys",()=>{
  const identity={signing:{publicKey:"sign"},exchange:{publicKey:"exchange"}};
  const original=transferIdentityFingerprint(identity);
  const row={version:1,archive:encryptedArchiveFingerprint("archive"),original,phase:"prepared"};
  expect(readTransferCheckpoint(row)).toEqual(row);
  expect(readTransferCheckpoint(undefined)).toBeUndefined();
  expect(transferIdentityFingerprint({...identity,exchange:{publicKey:"changed"}})).not.toBe(original);
  for(const value of [null,{}, {...row,password:"private"}, {...row,phase:"unknown"}, {...row,archive:"short"}])
    expect(()=>readTransferCheckpoint(value)).toThrow();
});


import { resumeCommittedTransfer, type TransferCheckpoint } from "../backup-transfer-retry";
it("resumes only unfinished committed recovery stages, including after a checkpoint write failure",async()=>{
  const initial:TransferCheckpoint={version:1,archive:encryptedArchiveFingerprint("archive"),original:encryptedArchiveFingerprint("identity"),phase:"committed"};
  let durable=initial;
  const seen:string[]=[];
  const actions={preferences:async()=>{seen.push("preferences");},expiry:async()=>{seen.push("expiry");},
    profile:async()=>{seen.push("profile");},organization:async()=>{seen.push("organization");}};
  let fail=true;
  const persist=async(expected:TransferCheckpoint,next:TransferCheckpoint)=>{
    expect(expected).toEqual(durable);
    if(fail&&next.nextStep==="organization")throw Error("disk");
    durable=next;
  };
  await expect(resumeCommittedTransfer(initial,actions,persist)).rejects.toThrow("disk");
  expect(durable.nextStep).toBe("profile");
  fail=false;
  expect((await resumeCommittedTransfer(durable,actions,persist)).nextStep).toBe("complete");
  expect(seen).toEqual(["preferences","expiry","profile","profile","organization"]);
  await resumeCommittedTransfer(durable,actions,persist);
  expect(seen).toHaveLength(5);
  await expect(resumeCommittedTransfer({...initial,phase:"prepared"},actions,persist)).rejects.toThrow();
});
it("rejects recovery stages on uncommitted or damaged checkpoints",()=>{
  const row={version:1,archive:encryptedArchiveFingerprint("archive"),original:encryptedArchiveFingerprint("identity"),phase:"committed"};
  expect(readTransferCheckpoint({...row,nextStep:"expiry"})?.nextStep).toBe("expiry");
  for(const value of [{...row,phase:"prepared",nextStep:"complete"},{...row,nextStep:"unknown"},{...row,nextStep:null},{...row,nextStep:undefined}])
    expect(()=>readTransferCheckpoint(value)).toThrow();
});

import { assertCurrentTransferCheckpoint, transferRecoveryStage } from "../backup-transfer-retry";
it("does not begin the next recovery stage after its durable checkpoint is revoked",async()=>{
  const row:TransferCheckpoint={version:1,archive:encryptedArchiveFingerprint("archive"),original:encryptedArchiveFingerprint("identity"),phase:"committed"};
  let durable:TransferCheckpoint|undefined=row;
  const seen:string[]=[];
  const actions={preferences:async()=>{seen.push("preferences");},expiry:async()=>{seen.push("expiry");},
    profile:async()=>{seen.push("profile");},organization:async()=>{seen.push("organization");}};
  await expect(resumeCommittedTransfer(row,actions,async(_expected,next)=>{
    durable=next.nextStep==="expiry"?undefined:next;
  },async expected=>assertCurrentTransferCheckpoint(expected,durable))).rejects.toThrow("checkpoint changed");
  expect(seen).toEqual(["preferences"]);
  expect(transferRecoveryStage({...row,phase:"prepared"})).toBe("history");
  expect(transferRecoveryStage(row)).toBe("preferences");
  expect(transferRecoveryStage({...row,nextStep:"complete"})).toBe("complete");
  expect(transferRecoveryStage(undefined)).toBeUndefined();
});
