import { describe, expect, it } from "vitest";
import { importLocalRecordKey } from "../local-record-crypto";
import { prepareMessageBody, openMessageBody, sameMessageBody, useAuthenticatedBody, hasProtectedMessageBody } from "../protected-message-body";
import { duplicateMessageMatches } from "../inbound-identity";
import { redactLocalMessage } from "../message-deletion-policy";
import { decodePortableHistory } from "../backup-protected-history";
import { assertExportSnapshotSafe } from "../backup-snapshot-policy";
import type { StoredMessage } from "../dexie-db";
const msg: StoredMessage = {id:"m",from:"sender",to:"receiver",text:"private text",caption:"private caption",timestamp:100,status:"pending",media:{fileId:"f"}};
const key = (n:number) => importLocalRecordKey(new Uint8Array(32).fill(n));
describe("local message body protection",()=>{
  it("seals text and caption without changing routing, expiry or media references",async()=>{
    const k=await key(1);
    const original: StoredMessage={...msg,deleteAt:200,oneTimeView:true};
    const sealed=await prepareMessageBody(original,async()=>k);
    expect(JSON.stringify(sealed)).not.toContain("private");
    expect(sealed.media).toEqual(original.media);
    expect(sealed.deleteAt).toBe(200);
    expect(await openMessageBody(sealed,async()=>k)).toEqual(original);
  });
  it("round trips the maximum UTF-16 text including control and surrogate code units",async()=>{
    const k=await key(2);
    const original={...msg,text:"\u0000\ud800".repeat(100000),caption:"\udfff".repeat(10000)};
    expect(await openMessageBody(await prepareMessageBody(original,async()=>k),async()=>k)).toEqual(original);
  });
  it("rejects wrong keys, substituted identity and malformed or mixed bodies",async()=>{
    const k=await key(3), wrong=await key(4);
    const sealed=await prepareMessageBody(msg,async()=>k);
    await expect(openMessageBody(sealed,async()=>wrong)).rejects.toThrow();
    await expect(openMessageBody({...sealed,from:"another"},async()=>k)).rejects.toThrow();
    await expect(openMessageBody({...sealed,id:"other"},async()=>k)).rejects.toThrow();
    await expect(openMessageBody({...sealed,text:"forged"},async()=>k)).rejects.toThrow();
    expect(hasProtectedMessageBody({sealedMessageBody:null})).toBe(true);
    await expect(openMessageBody({...sealed,sealedMessageBody:null},async()=>k)).rejects.toThrow();
  });
  it("allows authenticated duplicates and ACK advances but refuses changed body snapshots",async()=>{
    const k=await key(5);
    const sealed=await prepareMessageBody(msg,async()=>k);
    const opened=await openMessageBody(sealed,async()=>k);
    const current={...sealed,status:"delivered" as const};
    expect(duplicateMessageMatches(useAuthenticatedBody(current,sealed,opened),msg)).toBe(true);
    expect(useAuthenticatedBody(current,sealed,opened).status).toBe("delivered");
    const changed=await prepareMessageBody({...msg,text:"new"},async()=>k);
    expect(sameMessageBody(changed,sealed)).toBe(false);
    expect(()=>useAuthenticatedBody(changed,sealed,opened)).toThrow();
    expect(hasProtectedMessageBody(redactLocalMessage(sealed))).toBe(false);
  });
  it("exports portable plaintext only and retains legacy web compatibility",async()=>{
    const k=await key(6);
    const sealed=await prepareMessageBody(msg,async()=>k);
    const snapshot={contacts:[],messages:[sealed],lifecycle:[],blobs:[],outbox:[]};
    expect(()=>assertExportSnapshotSafe(snapshot)).toThrow();
    expect((await decodePortableHistory([sealed],[],async()=>k)).messages).toEqual([msg]);
    expect(await prepareMessageBody(msg,async()=>null)).toEqual(msg);
  });
});
