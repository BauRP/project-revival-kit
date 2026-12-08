import { describe, expect, it } from "vitest";
import { importLocalRecordKey, sealLocalRecord } from "../local-record-crypto";
import { prepareMessageBody, openMessageBody, prepareProtectedBodyUpgrade } from "../protected-message-body";
import { prepareEditPatch, openStoredEdit } from "../protected-edit-text";
import { needsMessageBodyMigration, migratedMessageBody, migratedProtectedBody, needsEditMigration, migratedEdit } from "../history-body-migration-policy";
import type { StoredMessage, LifecycleRecord } from "../dexie-db";

const message: StoredMessage = {id:"m",from:"a",to:"b",timestamp:100,status:"pending",text:"secret",caption:"caption",media:{fileId:"f"}};
const edit: LifecycleRecord = {key:"chat::m",chatKey:"chat",messageId:"m",updatedAt:100,data:{isEdited:true,editedText:"private edit"}};
const key = () => importLocalRecordKey(new Uint8Array(32).fill(17));
describe("bounded background history migration policy", () => {
  it("upgrades only actual private content, excluding empty, expired and welcome fixture", () => {
    expect(needsMessageBodyMigration(message)).toBe(true);
    expect(needsMessageBodyMigration({...message,text:"",caption:undefined,media:undefined})).toBe(false);
    expect(needsMessageBodyMigration({...message,text:"",caption:undefined})).toBe(true);
    expect(needsMessageBodyMigration({...message,deleteAt:1})).toBe(false);
    expect(needsMessageBodyMigration({id:"mock-welcome-v1",from:"TRIVO_MOCK_PEER_999",to:"self",text:"Welcome",timestamp:1,status:"delivered"})).toBe(false);
  });
  it("retains concurrent delivery and consumed-media updates on conversion", async () => {
    const k = await key();
    const prepared = await prepareMessageBody(message,async()=>k);
    const current: StoredMessage = {...message,status:"read",media:undefined,oneTimeConsumed:true};
    const next = migratedMessageBody(message,prepared,current,false)!;
    expect(next.status).toBe("read");
    expect(next.media).toBeUndefined();
    expect(next.oneTimeConsumed).toBe(true);
    expect(await openMessageBody(next,async()=>k)).toEqual(current);
    expect(needsMessageBodyMigration(next)).toBe(false);
  });
  it("does not resurrect or overwrite a deleted, expired or changed message", async () => {
    const k = await key();
    const prepared = await prepareMessageBody(message,async()=>k);
    expect(migratedMessageBody(message,prepared,undefined,false)).toBeUndefined();
    expect(migratedMessageBody(message,prepared,message,true)).toBeUndefined();
    expect(migratedMessageBody(message,prepared,{...message,deleteAt:1},false)).toBeUndefined();
    expect(migratedMessageBody(message,prepared,{...message,oneTimeView:true},false)).toBeUndefined();
    expect(migratedMessageBody(message,prepared,{...message,text:"changed"},false)).toBeUndefined();
    expect(migratedMessageBody(message,prepared,prepared,false)).toBeUndefined();
  });
  it("preserves concurrent edit pins and refuses deleted or missing parents", async () => {
    const k = await key();
    const prepared = await prepareEditPatch(edit.key,edit.data,async()=>k);
    expect(needsEditMigration(edit)).toBe(true);
    const current = {...edit,updatedAt:101,data:{...edit.data,pinnedAt:101}};
    const next = migratedEdit(edit,prepared,current,message,false)!;
    expect(await openStoredEdit(next,async()=>k)).toEqual(current);
    expect(migratedEdit(edit,prepared,current,undefined,false)).toBeUndefined();
    expect(migratedEdit(edit,prepared,current,message,true)).toBeUndefined();
    expect(migratedEdit(edit,prepared,current,{...message,deleteAt:1},false)).toBeUndefined();
    expect(migratedEdit(edit,prepared,{...current,data:{...current.data,editedText:"changed"}},message,false)).toBeUndefined();
    expect(migratedEdit(edit,prepared,{...current,data:{...current.data,deletedForEveryone:true}},message,false)).toBeUndefined();
  });
});


it("retains malformed or oversized legacy bodies without admitting them to migration", () => {
  expect(needsMessageBodyMigration({...message,text:undefined as unknown as string})).toBe(false);
  expect(needsMessageBodyMigration({...message,text:"a".repeat(200001)})).toBe(false);
  expect(needsMessageBodyMigration({...message,caption:"a".repeat(10001)})).toBe(false);
  expect(needsEditMigration({...edit,data:{...edit.data,editedText:"a".repeat(200001)}})).toBe(false);
  expect(needsMessageBodyMigration(message)).toBe(true);
});


it("upgrades legacy ciphertext without resurrecting removed media or rolling back delivery",async()=>{
  const k=await key();
  const old=await sealLocalRecord(k,"history_message_body","m",JSON.stringify(["a","b",100,"QQA=",null]));
  const snapshot:StoredMessage={...message,text:"",sealedMessageBody:old,oneTimeView:true};
  delete snapshot.caption;
  const prepared=(await prepareProtectedBodyUpgrade(snapshot,async()=>k))!;
  const current:StoredMessage={...snapshot,status:"read",media:undefined,oneTimeConsumed:true};
  const updated=migratedProtectedBody(snapshot,prepared,current,false)!;
  expect(updated.status).toBe("read");
  expect(updated.media).toBeUndefined();
  expect(updated.oneTimeConsumed).toBe(true);
  expect((await openMessageBody(updated,async()=>k)).text).toBe("A");
  expect(migratedProtectedBody(snapshot,prepared,current,true)).toBeUndefined();
  expect(migratedProtectedBody(snapshot,prepared,{...current,oneTimeView:false},false)).toBeUndefined();
  expect(migratedProtectedBody(snapshot,prepared,updated,false)).toBeUndefined();
});


it("does not commit migration over concurrent attachment substitution or consumption rollback",async()=>{
  const k=await key();
  const prepared=await prepareMessageBody(message,async()=>k);
  expect(migratedMessageBody(message,prepared,{...message,media:{fileId:"replacement"}},false)).toBeUndefined();
  const consumed:StoredMessage={...message,media:undefined,oneTimeConsumed:true};
  const consumedPrepared=await prepareMessageBody(consumed,async()=>k);
  expect(migratedMessageBody(consumed,consumedPrepared,message,false)).toBeUndefined();
  const old=await sealLocalRecord(k,"history_message_body","m",JSON.stringify(["a","b",100,"QQA=",null,JSON.stringify([null,false,false,false])]));
  const snapshot:StoredMessage={...message,text:"",sealedMessageBody:{...old,bodyFormat:2}};
  delete snapshot.caption;
  const upgraded=(await prepareProtectedBodyUpgrade(snapshot,async()=>k))!;
  expect(migratedProtectedBody(snapshot,upgraded,{...snapshot,media:{fileId:"replacement"}},false)).toBeUndefined();
  const live={...snapshot,status:"read" as const,media:undefined,oneTimeConsumed:true};
  const next=migratedProtectedBody(snapshot,upgraded,live,false)!;
  expect((await openMessageBody(next,async()=>k)).oneTimeConsumed).toBe(true);
});

import { authenticateHistoryMigrationParent, sameHistoryMigrationParent, editMigrationParentMatches } from "../history-body-migration-policy";
it("authenticates the exact parent outside the migration transaction and preserves delivery advances",async()=>{
  const k=await key();
  const stored=await prepareMessageBody(message,async()=>k);
  const snapshot=await authenticateHistoryMigrationParent(stored,"m",row=>openMessageBody(row,async()=>k));
  expect(sameHistoryMigrationParent(snapshot,{...stored,status:"read"},"m")).toBe(true);
  expect(sameHistoryMigrationParent(snapshot,{...stored,media:{fileId:"other"}},"m")).toBe(false);
  expect(sameHistoryMigrationParent(snapshot,{...stored,deleteAt:1},"m")).toBe(false);
  expect(sameHistoryMigrationParent(snapshot,undefined,"m")).toBe(false);
  const damaged={...stored,text:"mixed plaintext"};
  await expect(authenticateHistoryMigrationParent(damaged,"m",row=>openMessageBody(row,async()=>k))).rejects.toThrow();
  expect(await authenticateHistoryMigrationParent(stored,"another")).toBeUndefined();
  expect(editMigrationParentMatches({...edit,chatKey:"a__b",key:"a__b::m"},stored)).toBe(true);
  expect(editMigrationParentMatches(edit,stored)).toBe(false);
});

import {sameLifecycleReadSnapshot,mayExposeLifecycleSnapshot} from "../history-body-migration-policy";
it("never exposes an edit after its exact parent or revision changes",()=>{
  const row:LifecycleRecord={...edit,chatKey:"a__b",key:"a__b::m",data:{...edit.data,pinnedAt:undefined}};
  expect(sameLifecycleReadSnapshot(row,structuredClone(row))).toBe(true);
  expect(mayExposeLifecycleSnapshot(row,structuredClone(row),message,{...message,status:"read"},undefined)).toBe(true);
  expect(mayExposeLifecycleSnapshot(row,{...row,updatedAt:101},message,message,undefined)).toBe(false);
  expect(mayExposeLifecycleSnapshot(row,{...row,data:{isEdited:true,editedText:"new"}},message,message,undefined)).toBe(false);
  expect(mayExposeLifecycleSnapshot(row,row,message,{...message,to:"other"},undefined)).toBe(false);
  expect(mayExposeLifecycleSnapshot(row,row,message,message,{})).toBe(false);
  expect(mayExposeLifecycleSnapshot(row,row,message,undefined,undefined)).toBe(false);
  expect(mayExposeLifecycleSnapshot(edit,edit,message,message,undefined)).toBe(false);
});


it("seals blank privacy-sensitive and consumed rows during normal write and legacy migration",async()=>{
  const k=await key();
  const blank:StoredMessage={id:"blank",from:"a",to:"b",text:"",timestamp:100,status:"read"};
  expect(needsMessageBodyMigration(blank)).toBe(false);
  for(const flags of [{oneTimeConsumed:true},{oneTimeView:true},{silent:true},{roundVideo:true},{deleteAt:Date.now()+60000}]){
    const row={...blank,...flags};
    expect(needsMessageBodyMigration(row)).toBe(true);
    const prepared=await prepareMessageBody(row,async()=>k);
    expect(await openMessageBody(prepared,async()=>k)).toEqual(row);
    const migrated=migratedMessageBody(row,prepared,row,false)!;
    expect(await openMessageBody(migrated,async()=>k)).toEqual(row);
    expect(needsMessageBodyMigration(migrated)).toBe(false);
  }
  const consumed={...blank,oneTimeConsumed:true};
  const sealed=await prepareMessageBody(consumed,async()=>k);
  await expect(openMessageBody({...sealed,oneTimeConsumed:false},async()=>k)).rejects.toThrow();
});
