import { describe, expect, it } from "vitest";
import { importLocalRecordKey, sealLocalRecord } from "../local-record-crypto";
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


it("authenticates immutable privacy flags and retention even for media-only messages",async()=>{
  const k=await key(7);
  const original:StoredMessage={...msg,text:"",caption:undefined,deleteAt:200,oneTimeView:true,silent:true,roundVideo:true};
  // Omit the optional caption rather than persisting an undefined property.
  delete original.caption;
  const sealed=await prepareMessageBody(original,async()=>k);
  expect(hasProtectedMessageBody(sealed)).toBe(true);
  expect(await openMessageBody(sealed,async()=>k)).toEqual(original);
  for(const patch of [{deleteAt:undefined},{deleteAt:999},{oneTimeView:false},{silent:false},{roundVideo:false}]) {
    const changed={...sealed,...patch};
    expect(sameMessageBody(sealed,changed)).toBe(false);
    await expect(openMessageBody(changed,async()=>k)).rejects.toThrow(/privacy/);
  }
  const consumed={...sealed,status:"read" as const,media:undefined,oneTimeConsumed:true};
  expect((await openMessageBody(consumed,async()=>k)).oneTimeConsumed).toBe(true);
  expect(sameMessageBody(sealed,consumed)).toBe(true);
});

it("continues to read the original five-element encrypted message format",async()=>{
  const k=await key(8);
  const original:StoredMessage={id:"legacy",from:"a",to:"b",timestamp:100,status:"delivered",text:"A"};
  const sealed=await sealLocalRecord(k,"history_message_body","legacy",JSON.stringify(["a","b",100,"QQA=",null]));
  expect(await openMessageBody({...original,text:"",sealedMessageBody:sealed},async()=>k)).toEqual(original);
});


import { needsProtectedBodyUpgrade, prepareProtectedBodyUpgrade } from "../protected-message-body";
it("authenticates a legacy body before upgrading and rejects forged format hints",async()=>{
  const k=await key(9);
  const original:StoredMessage={id:"legacy-upgrade",from:"a",to:"b",timestamp:100,status:"delivered",text:"A",oneTimeView:true};
  const old=await sealLocalRecord(k,"history_message_body",original.id,JSON.stringify(["a","b",100,"QQA=",null]));
  const row={...original,text:"",sealedMessageBody:old};
  expect(needsProtectedBodyUpgrade(row)).toBe(true);
  const updated=(await prepareProtectedBodyUpgrade(row,async()=>k))!;
  expect(needsProtectedBodyUpgrade(updated)).toBe(false);
  expect(await openMessageBody(updated,async()=>k)).toEqual(original);
  await expect(openMessageBody({...updated,oneTimeView:false},async()=>k)).rejects.toThrow(/privacy/);
  await expect(openMessageBody({...row,sealedMessageBody:{...old,bodyFormat:2}},async()=>k)).rejects.toThrow(/privacy/);
  await expect(prepareProtectedBodyUpgrade(row,async()=>await key(10))).rejects.toThrow();
  expect(await prepareProtectedBodyUpgrade(updated,async()=>k)).toBeUndefined();
});

it("rejects a plaintext downgrade between protected authentication and dispatch commit", async () => {
  const k = await key(11);
  const protectedRow = await prepareMessageBody(msg, async () => k);
  const opened = await openMessageBody(protectedRow, async () => k);
  expect(() => useAuthenticatedBody(msg, protectedRow, opened)).toThrow(/protection changed/);
  expect(() => useAuthenticatedBody({ ...msg, text: "replacement" }, protectedRow, opened)).toThrow(/protection changed/);
  expect(useAuthenticatedBody(msg, msg, msg)).toBe(msg);
  expect(useAuthenticatedBody(msg, undefined, undefined)).toBe(msg);
  expect(useAuthenticatedBody({ ...protectedRow, status: "read" }, protectedRow, opened).status).toBe("read");
});


it("authenticates attachment identity and permits consumed removal without restoring media", async () => {
  const k=await key(12);
  const media={fileId:"f",id:"m1",name:"private.txt",size:8,mimeType:"text/plain",type:"file",url:"blob:old"};
  const original:StoredMessage={...msg,media,oneTimeView:true};
  const sealed=await prepareMessageBody(original,async()=>k);
  const opened=await openMessageBody(sealed,async()=>k);
  for(const patch of [{fileId:"other"},{id:"other"},{name:"renamed.txt"},{size:9},{mimeType:"image/png"},{type:"image"}]) {
    const changed={...sealed,media:{...media,...patch}};
    await expect(openMessageBody(changed,async()=>k)).rejects.toThrow(/attachment metadata/);
    expect(sameMessageBody(sealed,changed)).toBe(false);
    expect(()=>useAuthenticatedBody(changed,sealed,opened)).toThrow();
  }
  const refreshed={...sealed,media:{...media,url:""}};
  expect((await openMessageBody(refreshed,async()=>k)).media).toEqual(refreshed.media);
  expect(sameMessageBody(sealed,refreshed)).toBe(true);
  await expect(openMessageBody({...sealed,media:undefined},async()=>k)).rejects.toThrow(/attachment metadata/);
  const consumed={...sealed,media:undefined,oneTimeConsumed:true,status:"read" as const};
  expect((await openMessageBody(consumed,async()=>k)).media).toBeUndefined();
  expect(sameMessageBody(sealed,consumed)).toBe(true);
  expect(sameMessageBody(consumed,sealed)).toBe(false);
  expect(()=>useAuthenticatedBody(sealed,consumed,opened)).toThrow();
  const alreadyConsumed=await prepareMessageBody({...original,media:undefined,oneTimeConsumed:true},async()=>k);
  await expect(openMessageBody({...alreadyConsumed,oneTimeConsumed:false},async()=>k)).rejects.toThrow(/attachment metadata/);
  const portable=await decodePortableHistory([consumed],[],async()=>k);
  expect(portable.messages[0].media).toBeUndefined();
  expect(portable.messages[0].oneTimeConsumed).toBe(true);
  expect(hasProtectedMessageBody(portable.messages[0])).toBe(false);
});

it("upgrades existing format 2 ciphertext and rejects forged format 3 hints", async()=>{
  const k=await key(13);
  const source:StoredMessage={id:"v2",from:"a",to:"b",timestamp:100,text:"",status:"delivered",media:{fileId:"f"}};
  const legacy=await sealLocalRecord(k,"history_message_body",source.id,
    JSON.stringify(["a","b",100,"QQA=",null,JSON.stringify([null,false,false,false])]));
  const old={...source,sealedMessageBody:{...legacy,bodyFormat:2}};
  expect(needsProtectedBodyUpgrade(old)).toBe(true);
  expect((await openMessageBody(old,async()=>k)).text).toBe("A");
  const next=(await prepareProtectedBodyUpgrade(old,async()=>k))!;
  expect(needsProtectedBodyUpgrade(next)).toBe(false);
  expect((await openMessageBody(next,async()=>k)).text).toBe("A");
  await expect(openMessageBody({...next,media:{fileId:"different"}},async()=>k)).rejects.toThrow(/attachment metadata/);
  await expect(openMessageBody({...old,sealedMessageBody:{...legacy,bodyFormat:3}},async()=>k)).rejects.toThrow(/privacy/);
});


import { AttachmentParentProofs } from "../protected-message-body";
it("reuses only the exact authenticated attachment parent and rejects corrupted replacements",async()=>{
  const k=await key(14);
  const original=await prepareMessageBody(msg,async()=>k);
  let calls=0;
  const proofs=new AttachmentParentProofs(async row=>{calls++;return openMessageBody(row,async()=>k);});
  expect(await proofs.authenticate(original)).toBe(true);
  expect(await proofs.authenticate({...original,status:"read"})).toBe(true);
  expect(calls).toBe(1);
  const changed={...original,media:{fileId:"other"}};
  expect(proofs.matches(changed)).toBe(false);
  expect(await proofs.authenticate(changed)).toBe(false);
  expect(proofs.matches(changed)).toBe(false);
  expect(proofs.matches(original)).toBe(true);
  const consumed={...original,media:undefined,oneTimeConsumed:true};
  expect(proofs.matches(consumed)).toBe(false);
  expect(await proofs.authenticate(consumed)).toBe(true);
  expect(proofs.matches(original)).toBe(false);
});


import { preserveConsumedMediaOnWrite } from "../one-time-policy";
it("keeps protected text readable when the canonical consumption marker clears a late attachment",async()=>{
  const k=await key(15);
  const sealed=await prepareMessageBody(msg,async()=>k);
  const consumed=preserveConsumedMediaOnWrite(sealed,undefined,{data:"damaged marker"});
  const opened=await openMessageBody(consumed,async()=>k);
  expect(opened.text).toBe(msg.text);
  expect(opened.media).toBeUndefined();
  expect(opened.oneTimeConsumed).toBe(true);
  expect(sameMessageBody(consumed,sealed)).toBe(false);
});

it("never authorizes mutations of an authenticated attachment parent object",async()=>{
  const k=await key(16);
  const row=await prepareMessageBody({...msg,media:{fileId:"original"}},async()=>k);
  const proofs=new AttachmentParentProofs(value=>openMessageBody(value,async()=>k));
  expect(await proofs.authenticate(row)).toBe(true);
  (row.media as {fileId:string}).fileId="replacement";
  expect(proofs.matches(row)).toBe(false);
  expect(await proofs.authenticate(row)).toBe(false);
  const next=await prepareMessageBody({...msg,media:{fileId:"another"}},async()=>k);
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const pending=new AttachmentParentProofs(async value=>{await gate;return openMessageBody(value,async()=>k);});
  const work=pending.authenticate(next);
  (next.media as {fileId:string}).fileId="late-change";release();
  expect(await work).toBe(false);expect(pending.matches(next)).toBe(false);
});


import { matchesAuthenticatedExpiry } from "../protected-message-body";
it("requires the authenticated protected expiry snapshot at deletion commit",async()=>{
  const k=await key(23),original={...msg,deleteAt:200};
  const sealed=await prepareMessageBody(original,async()=>k);
  await openMessageBody(sealed,async()=>k);
  expect(matchesAuthenticatedExpiry(sealed,sealed,true)).toBe(true);
  expect(matchesAuthenticatedExpiry({...sealed,status:"read"},sealed,true)).toBe(true);
  expect(matchesAuthenticatedExpiry({...sealed,deleteAt:100},sealed,true)).toBe(false);
  expect(matchesAuthenticatedExpiry(original,sealed,true)).toBe(false);
  expect(matchesAuthenticatedExpiry(sealed,undefined,true)).toBe(false);
  expect(matchesAuthenticatedExpiry(original,undefined,false)).toBe(true);
});

import { matchesRestoredReactionParent } from "../protected-message-body";
it("requires exact authenticated parent for restored reaction and permits delivery advancement",async()=>{
  const k=await key(24),source={...msg,deleteAt:500};
  const sealed=await prepareMessageBody(source,async()=>k);
  await openMessageBody(sealed,async()=>k);
  expect(matchesRestoredReactionParent({...sealed,status:"read"},sealed)).toBe(true);
  expect(matchesRestoredReactionParent({...sealed,deleteAt:700},sealed)).toBe(false);
  expect(matchesRestoredReactionParent({...sealed,to:"different"},sealed)).toBe(false);
  expect(matchesRestoredReactionParent(source,sealed)).toBe(false);
  expect(matchesRestoredReactionParent(sealed,undefined)).toBe(false);
});
