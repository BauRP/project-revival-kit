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
