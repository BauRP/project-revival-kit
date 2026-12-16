import { describe, expect, it, vi } from "vitest";
import { MAX_SEALED_SCHEDULED_TEXT_LENGTH, nextScheduledRetry, scheduledWakeAt, validateScheduledItem, validateStoredScheduledItem, type ScheduledRetryState, sameScheduledIdentity, sameScheduledState } from "../scheduled-policy";
describe("durable scheduled message identity", () => {
  const original: ScheduledRetryState & {id:string;text:string}={id:"msg",text:"hi",scheduledAt:1000,attempts:0};
  it("never rewrites scheduledAt when Tor is unavailable",()=>{
    const first=nextScheduledRetry(original,2000);
    expect(first.scheduledAt).toBe(1000);
    expect(first.nextAttemptAt).toBe(32000);
    const second=nextScheduledRetry(first,32000);
    expect(second.scheduledAt).toBe(1000);
    expect(second.nextAttemptAt).toBe(92000);
    expect(scheduledWakeAt(second)).toBe(92000);
  });
  it("accepts legacy scheduled items without retry fields",()=>{
    expect(scheduledWakeAt(original)).toBe(1000);
  });
  it("caps retry delay at one hour",()=>{
    const recent=nextScheduledRetry({...original,attempts:800},5000);
    expect(recent.nextAttemptAt).toBe(3605000);
  });
});
describe("scheduled cancellation and retry identity", () => {
  const item = {id:"id",chatId:"peer",text:"hello",createdAt:5,scheduledAt:100};
  it("cannot retry a deleted schedule or a newer schedule using its old ID",()=>{
    expect(sameScheduledIdentity(item,undefined)).toBe(false);
    expect(sameScheduledIdentity(item,{...item,createdAt:6})).toBe(false);
    expect(sameScheduledIdentity(item,{...item,text:"changed"})).toBe(false);
    expect(sameScheduledIdentity(item,item)).toBe(true);
  });
});

import { canScheduleRecipient } from "../scheduled-policy";
import { onionFromPublicKey } from "../onion-id";
describe("scheduled Tor recipient validation", () => {
  it("refuses invalid addresses before saving a durable message", () => {
    for (const peer of ["", "friend", "alice.onion", "https://host", "evil/path"])
      expect(canScheduleRecipient(peer)).toBe(false);
    expect(canScheduleRecipient("TRIVO_MOCK_PEER_999")).toBe(true);
    const genuine = onionFromPublicKey(new Uint8Array(32));
    expect(canScheduleRecipient(genuine)).toBe(true);
    expect(canScheduleRecipient("https://" + genuine)).toBe(false);
    expect(canScheduleRecipient(genuine.toUpperCase())).toBe(false);
    expect(canScheduleRecipient(genuine + "/")).toBe(false);
  });
});

describe("scheduled Tor retry after system clock correction", () => {
  it("does not wait days after an old retry was created under a wrong clock", () => {
    const now = 1_800_000_000_000;
    const pending = {scheduledAt:now-10_000,
      nextAttemptAt:now+24*60*60_000,attempts:2};
    expect(scheduledWakeAt(pending,now)).toBe(now);
  });
  it("never sends a not-yet-due scheduled message early", () => {
    const now = 1_800_000_000_000;
    const pending = {scheduledAt:now+2*24*60*60_000,
      nextAttemptAt:now+3*24*60*60_000,attempts:1};
    expect(scheduledWakeAt(pending,now)).toBe(pending.scheduledAt);
  });
  it("keeps ordinary bounded backoff and immutable scheduledAt", () => {
    const now = 1_800_000_000_000;
    const pending={scheduledAt:now-1000,nextAttemptAt:now+30_000,attempts:1};
    expect(scheduledWakeAt(pending,now)).toBe(now+30_000);
    expect(pending.scheduledAt).toBe(now-1000);
  });
});


describe("persisted scheduled ciphertext and retry validation", () => {
  const original = {
    id: "s-1", chatId: "peer", text: "plain", silent: false,
    scheduledAt: 1000, createdAt: 500, attempts: 0,
  };
  it("accepts large ciphertext without relaxing the outgoing plaintext ceiling", () => {
    const sealed = { ...original, text: "TRIVO-SCHEDULED-V1:" + "A".repeat(270_000) };
    expect(() => validateStoredScheduledItem(sealed, true)).not.toThrow();
    expect(() => validateScheduledItem(sealed)).toThrow();
    const largest = "TRIVO-SCHEDULED-V1:" + "A".repeat(16) + "." +
      "A".repeat(4 * Math.ceil((new TextEncoder().encode("漢".repeat(200_000)).length + 16) / 3));
    expect(largest.length).toBe(MAX_SEALED_SCHEDULED_TEXT_LENGTH);
    expect(() => validateStoredScheduledItem({ ...sealed, text: largest }, true)).not.toThrow();
    expect(() => validateStoredScheduledItem({ ...sealed, text: largest + "A" }, true)).toThrow();
    expect(() => validateScheduledItem({ ...original, text: "漢".repeat(200_001) })).toThrow();
  });
  it("refuses corrupt retry metadata before an async delivery", () => {
    for (const wrong of [
      {...original,attempts:-1}, {...original,attempts:NaN},
      {...original,nextAttemptAt:-5}, {...original,createdAt:0},
      {...original,text:""},
    ]) expect(() => validateStoredScheduledItem(wrong, false)).toThrow();
  });
});

describe("scheduled IndexedDB compare-and-write safety", () => {
  const old = {
    id: "schedule-1", chatId: "TRIVO_MOCK_PEER_999",
    text: "keystore-ciphertext", silent: false, scheduledAt: 1000,
    createdAt: 900, attempts: 1, nextAttemptAt: 32000,
  };
  it("rejects a cancelled or replaced schedule before a late delete", () => {
    expect(sameScheduledState(old, undefined)).toBe(false);
    expect(sameScheduledState(old, { ...old, createdAt: 901 })).toBe(false);
    expect(sameScheduledState(old, { ...old, text: "new protected content" })).toBe(false);
    expect(sameScheduledState(old, { ...old, silent: true })).toBe(false);
  });
  it("rejects concurrent retry changes before late retry or legacy encryption", () => {
    expect(sameScheduledState(old, old)).toBe(true);
    expect(sameScheduledState(old, { ...old, attempts: 2 })).toBe(false);
    expect(sameScheduledState(old, { ...old, nextAttemptAt: 65000 })).toBe(false);
    expect(sameScheduledState(old, { ...old, nextAttemptAt: undefined })).toBe(false);
  });
  it("supports unchanged legacy items without retry metadata", () => {
    const legacy = { ...old, attempts: undefined, nextAttemptAt: undefined };
    expect(sameScheduledState(legacy, { ...legacy })).toBe(true);
    expect(sameScheduledState(legacy, { ...legacy, attempts: 0 })).toBe(false);
  });
});

describe("scheduled Keystore migration conflicts", () => {
  it("requires an unchanged encrypted source before replacing a legacy entry", () => {
    const initial = {
      id: "legacy", chatId: "TRIVO_MOCK_PEER_999", text: "old plaintext",
      silent: false, scheduledAt: 1000, createdAt: 999,
    };
    expect(sameScheduledState(initial, initial)).toBe(true);
    expect(sameScheduledState(initial, undefined)).toBe(false);
    expect(sameScheduledState(initial, { ...initial, text: "newer plaintext" })).toBe(false);
    expect(sameScheduledState(initial, { ...initial, text: "TRIVO-SCHEDULED-V1:sealed" })).toBe(false);
  });
});

describe("durable retry never writes invalid timestamps", () => {
  const item = { scheduledAt: 1000, attempts: 1 };
  it("refuses a damaged system clock rather than persisting NaN", () => {
    for (const bad of [NaN, Infinity, 0, -1, Number.MAX_SAFE_INTEGER]) {
      expect(() => nextScheduledRetry(item, bad)).toThrow();
    }
    expect(() => nextScheduledRetry({ ...item, attempts: NaN }, 2000)).toThrow();
    expect(() => nextScheduledRetry({ ...item, scheduledAt: -1 }, 2000)).toThrow();
  });
  it("keeps ordinary retries backward-compatible", () => {
    expect(nextScheduledRetry(item, 2000)).toMatchObject({
      scheduledAt: 1000, attempts: 2, nextAttemptAt: 62000,
    });
  });
});

import { retainDueScheduled, nextBlockedScheduledCheck } from "../scheduled-policy";

describe("bounded due-message dispatch after wake", () => {
  it("retains only the earliest 64 due rows from a large encrypted queue", () => {
    const now = 10_000;
    const due: Array<{id:string;scheduledAt:number}> = [];
    for (let i = 200; i >= 0; i--) {
      retainDueScheduled(due, { id: "m"+String(i).padStart(3,"0"), scheduledAt: i+1 }, now);
    }
    expect(due).toHaveLength(64);
    expect(due[0].id).toBe("m000");
    expect(due[63].id).toBe("m063");
    retainDueScheduled(due, {id:"tomorrow",scheduledAt:now+100}, now);
    expect(due).toHaveLength(64);
  });
  it("respects retry backoff, overdue resumption, and deterministic order", () => {
    const now = 1_800_000_000_000;
    const due: Array<{id:string;scheduledAt:number;attempts?:number;nextAttemptAt?:number}> = [];
    retainDueScheduled(due, {id:"later",scheduledAt:now-500,
      attempts:1,nextAttemptAt:now+10_000}, now);
    retainDueScheduled(due, {id:"b",scheduledAt:now-100}, now);
    retainDueScheduled(due, {id:"a",scheduledAt:now-100}, now);
    retainDueScheduled(due, {id:"overdue",scheduledAt:now-1000,
      attempts:2,nextAttemptAt:now+86_400_000}, now);
    // An obsolete future retry wakes at 'now', after earlier due messages.
    expect(due.map(x => x.id)).toEqual(["a","b","overdue"]);
  });
  it("does not release a not-yet-due retry early", () => {
    const now = 1_800_000_000_000;
    const due: Array<{id:string;scheduledAt:number;attempts:number;nextAttemptAt:number}> = [];
    retainDueScheduled(due, {id:"not-yet",scheduledAt:now-1,
      attempts:1,nextAttemptAt:now+60_000}, now);
    expect(due).toHaveLength(0);
    retainDueScheduled(due, {id:"ready",scheduledAt:now-1,
      attempts:1,nextAttemptAt:now}, now);
    expect(due.map(x => x.id)).toEqual(["ready"]);
  });
  it("refuses invalid batch bounds instead of an infinite queue", () => {
    for (const limit of [0,-1,1.5,257,Infinity]) {
      expect(() => retainDueScheduled([], {id:"m",scheduledAt:1},100,limit)).toThrow();
    }
  });
});

describe("blocked scheduled messages are paused without false send failures", () => {
  it("keeps attempt count, identity and original due time", () => {
    const item = {
      id: "id", scheduledAt: 1000, attempts: 3,
      nextAttemptAt: 2100,
    };
    const next = nextBlockedScheduledCheck(item, 2200);
    expect(next).toMatchObject({
      id: "id", scheduledAt: 1000, attempts: 3, nextAttemptAt: 62200,
    });
    expect(item.nextAttemptAt).toBe(2100);
  });

  it("keeps a future scheduledAt and never dispatches early", () => {
    const item = { scheduledAt: 300_000, attempts: 0 };
    expect(nextBlockedScheduledCheck(item, 1000).nextAttemptAt).toBe(300_000);
  });

  it("rejects corrupt retry times instead of creating a busy loop", () => {
    for (const now of [0, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
      expect(() => nextBlockedScheduledCheck({ scheduledAt: 1000 }, now)).toThrow();
    }
    expect(() => nextBlockedScheduledCheck({
      scheduledAt: 1000, attempts: NaN,
    }, 2000)).toThrow();
  });
});


import { classifyScheduledRow } from "../scheduled-policy";
describe("independent protected schedule eligibility", () => {
  const valid = { id:"s", chatId:onionFromPublicKey(new Uint8Array(32)),
    text:"TRIVO-SCHEDULED-V1:V2.iv.cipher", silent:false, createdAt:100, scheduledAt:200 };
  it("allows only bound Android rows into delivery", () => {
    expect(classifyScheduledRow(valid,true)).toBe("ready");
    expect(classifyScheduledRow({...valid,text:"legacy"},true)).toBe("migration");
    expect(classifyScheduledRow({...valid,text:"TRIVO-SCHEDULED-V1:iv.cipher"},true)).toBe("migration");
    expect(classifyScheduledRow(valid,false)).toBe("invalid");
    expect(classifyScheduledRow({...valid,text:"hello"},false)).toBe("ready");
  });
  it("keeps malformed or unrelated rows outside the dispatch scan", () => {
    for (const row of [null, [], {}, {...valid,attempts:-1}, {...valid,chatId:"invalid"},
      {...valid,scheduledAt:NaN}, {...valid,text:42}, {...valid,silent:"false"}])
      expect(classifyScheduledRow(row,true)).toBe("invalid");
  });
  it("retains independent valid due rows in the existing bounded selector", () => {
    const rows = [{...valid,id:"bad",scheduledAt:NaN},{...valid,id:"legacy",text:"old"},
      {...valid,id:"due"},{...valid,id:"future",scheduledAt:999}];
    const due: Array<typeof valid> = [];
    for (const row of rows) if (classifyScheduledRow(row,true)==="ready")
      retainDueScheduled(due,row,300);
    expect(due.map(row=>row.id)).toEqual(["due"]);
  });
});

import { scheduledListEntry, matchesScheduledSelection } from "../scheduled-policy";
describe("private scheduled message management", () => {
  const peer = onionFromPublicKey(new Uint8Array(32));
  const row = {id:"s1",chatId:peer,text:"private ciphertext",createdAt:100,scheduledAt:200,silent:false,attempts:0};
  it("returns only metadata belonging to the requested chat", () => {
    expect(scheduledListEntry(row,peer)).toEqual({id:"s1",chatId:peer,createdAt:100,scheduledAt:200,silent:false});
    expect(scheduledListEntry(row,onionFromPublicKey(new Uint8Array(32).fill(1)))).toBeNull();
    expect(scheduledListEntry({...row,scheduledAt:NaN},peer)).toBeNull();
  });
  it("does not cancel a different or replaced schedule", () => {
    const selection = scheduledListEntry(row,peer)!;
    expect(matchesScheduledSelection(selection,{...row,attempts:2})).toBe(true);
    expect(matchesScheduledSelection(selection,{...row,createdAt:101})).toBe(false);
    expect(matchesScheduledSelection(selection,{...row,scheduledAt:201})).toBe(false);
    expect(matchesScheduledSelection(selection,{...row,id:"other"})).toBe(false);
    expect(matchesScheduledSelection(selection,undefined)).toBe(false);
  });
});

import { scheduledRetentionExpired } from "../scheduled-policy";
describe("immutable scheduled retention", () => {
  const row = { id:"retained",chatId:onionFromPublicKey(new Uint8Array(32)),text:"private",silent:false,createdAt:50,scheduledAt:100,deleteAt:200 };
  it("validates the original deadline and never extends it on retry", () => {
    validateScheduledItem(row);
    expect(nextScheduledRetry(row,150).deleteAt).toBe(200);
    expect(scheduledRetentionExpired(row,199)).toBe(false);
    expect(scheduledRetentionExpired(row,200)).toBe(true);
    expect(scheduledRetentionExpired({...row,deleteAt:undefined},500)).toBe(false);
    for (const deleteAt of [100,99,NaN,Infinity,0]) expect(()=>validateScheduledItem({...row,deleteAt})).toThrow(/retention/);
  });
  it("protects deadline in compare-and-swap and queue selection", () => {
    expect(sameScheduledState(row,{...row,deleteAt:201})).toBe(false);
    expect(sameScheduledState(row,{...row,deleteAt:undefined})).toBe(false);
    const entry=scheduledListEntry(row,row.chatId)!;
    expect(entry.deleteAt).toBe(200);
    expect(matchesScheduledSelection(entry,{...row,deleteAt:201})).toBe(false);
  });
});

import { describeScheduledEntry } from "../scheduled-policy";
describe("metadata-only scheduled status", () => {
  const peer = onionFromPublicKey(new Uint8Array(32));
  const row = { id:"state",chatId:peer,text:"TRIVO-SCHEDULED-V1:V2.iv.cipher",
    createdAt:100,scheduledAt:200,silent:false };
  it("distinguishes future, due, waiting and retry without exposing content", () => {
    expect(describeScheduledEntry(row,peer,true,150)?.state).toBe("scheduled");
    expect(describeScheduledEntry(row,peer,true,200)?.state).toBe("due");
    expect(describeScheduledEntry({...row,nextAttemptAt:300},peer,true,250))
      .toMatchObject({state:"waiting",retryAt:300});
    const retry=describeScheduledEntry({...row,nextAttemptAt:300,attempts:2},peer,true,250);
    expect(retry).toMatchObject({state:"retry",retryAt:300});
    expect(retry).not.toHaveProperty("text");
  });
  it("distinguishes expired, invalid, legacy and unrelated schedules", () => {
    expect(describeScheduledEntry({...row,deleteAt:300},peer,true,300)?.state).toBe("expired");
    expect(describeScheduledEntry({...row,text:"legacy"},peer,true,250)?.state).toBe("repair");
    expect(describeScheduledEntry({...row,attempts:-1},peer,true,250)?.state).toBe("repair");
    expect(describeScheduledEntry(row,onionFromPublicKey(new Uint8Array(32).fill(1)),true,250)).toBeNull();
  });
});


import { scheduledMaintenanceWakeAt, nextScheduledExpiryRetry } from "../scheduled-policy";
describe("scheduled expiry maintenance independent of delivery retries", () => {
  const row = {id:"expiring",chatId:onionFromPublicKey(new Uint8Array(32)),text:"private",silent:false,
    createdAt:50,scheduledAt:100,deleteAt:200,attempts:3,nextAttemptAt:3600000};
  it("wakes at expiry despite a blocked or failed delivery backoff", () => {
    expect(scheduledMaintenanceWakeAt(row,199)).toBe(200);
    const due: Array<typeof row> = [];
    retainDueScheduled(due,row,199);
    expect(due).toHaveLength(0);
    retainDueScheduled(due,row,200);
    expect(due).toEqual([row]);
    expect(scheduledWakeAt(row,200)).toBe(3600000);
  });
  it("backs off a failed cleanup without changing the delivery attempt or deadline", () => {
    const retry = nextScheduledExpiryRetry(row,200);
    expect(retry).toMatchObject({...row,expiryRetryAt:60200});
    expect(scheduledMaintenanceWakeAt(retry,201)).toBe(60200);
    expect(scheduledMaintenanceWakeAt(retry,60200)).toBe(60200);
    expect(sameScheduledState(row,retry)).toBe(false);
    expect(()=>nextScheduledExpiryRetry(row,199)).toThrow();
    expect(()=>validateStoredScheduledItem({...row,expiryRetryAt:199},false)).toThrow();
    expect(()=>validateStoredScheduledItem({...row,deleteAt:undefined,expiryRetryAt:60200},false)).toThrow();
  });
  it("recovers a stale cleanup retry after a clock correction without early expiry", () => {
    const retry = {...row,expiryRetryAt:10000000};
    expect(scheduledMaintenanceWakeAt(retry,200)).toBe(200);
    expect(scheduledMaintenanceWakeAt({...retry,nextAttemptAt:100},150)).toBe(150);
    expect(scheduledMaintenanceWakeAt({...row,deleteAt:undefined},199)).toBe(scheduledWakeAt(row,199));
  });
});

 it("recovers a blocked zero-attempt schedule after a backwards clock correction", () => {
  const now = 1_800_000_000_000;
  expect(scheduledWakeAt({scheduledAt:now-1000,attempts:0,nextAttemptAt:now+86_400_000},now)).toBe(now);
  expect(scheduledWakeAt({scheduledAt:now+120_000,attempts:0,nextAttemptAt:now+86_400_000},now)).toBe(now+120_000);
});
it("does not display a schedule with an expiry-cleanup retry as sendable after clock correction", () => {
  const peer=onionFromPublicKey(new Uint8Array(32));
  const row={id:"expiry-retry",chatId:peer,text:"private",createdAt:50,scheduledAt:100,
    deleteAt:200,expiryRetryAt:60200,silent:false};
  expect(describeScheduledEntry(row,peer,false,150)?.state).toBe("expired");
});


import { ScheduledWriteCooldown } from "../scheduled-policy";
it("isolates a failed retry write without blocking independent schedules or a new generation",()=>{
  const cooldown=new ScheduledWriteCooldown(2,30000);
  const item={id:"a",createdAt:1}, other={id:"b",createdAt:2};
  cooldown.defer(item,100);
  expect(cooldown.remaining(item,110)).toBe(29990);
  expect(cooldown.remaining(other,110)).toBe(0);
  expect(cooldown.remaining({...item,createdAt:3},110)).toBe(0);
  expect(cooldown.remaining(item,30100)).toBe(0);
  cooldown.defer(item,30200);
  cooldown.clear();
  expect(cooldown.remaining(item,30201)).toBe(0);
});


import { scheduledHandoffDisposition } from "../scheduled-policy";
describe("crash recovery of the durable scheduled handoff",()=>{
  const schedule={id:"schedule",chatId:"bob",text:"hello",scheduledAt:100,silent:true,deleteAt:500};
  const message={id:"schedule",from:"alice",to:"bob",text:"hello",timestamp:100,silent:true,deleteAt:500,status:"pending"};
  const queued={id:"schedule",peer:"bob",kind:"text_message"};
  it("recognizes the exact committed outbox or acknowledged history without resending",()=>{
    expect(scheduledHandoffDisposition(schedule,"alice",message,queued,false)).toBe("committed");
    for(const status of ["delivered","read"])
      expect(scheduledHandoffDisposition(schedule,"alice",{...message,status},undefined,false)).toBe("committed");
    expect(scheduledHandoffDisposition(schedule,"alice",message,undefined,false)).toBe("pending");
    expect(scheduledHandoffDisposition(schedule,"alice",undefined,undefined,false)).toBe("pending");
  });
  it("rejects unrelated message IDs, routes and private content; deletion is authoritative",()=>{
    for(const changed of [{...message,from:"other"},{...message,text:"changed"},{...message,deleteAt:600},
      {...message,silent:false},{...message,media:{fileId:"other"}}])
      expect(scheduledHandoffDisposition(schedule,"alice",changed,queued,false)).toBe("conflict");
    expect(scheduledHandoffDisposition(schedule,"alice",message,{...queued,kind:"profile_update"},false)).toBe("conflict");
    expect(scheduledHandoffDisposition(schedule,"alice",undefined,queued,false)).toBe("conflict");
    expect(scheduledHandoffDisposition(schedule,"alice",undefined,queued,true)).toBe("deleted");
  });
});


describe("damaged reserved schedule markers", () => {
  const row = {id:"damaged",chatId:onionFromPublicKey(new Uint8Array(32)),createdAt:100,scheduledAt:200,silent:false};
  it("keeps malformed ciphertext out of native migration, native send and web send", () => {
    for (const text of ["TRIVO-SCHEDULED-V1:", "TRIVO-SCHEDULED-V1:V2.",
      "TRIVO-SCHEDULED-V1:iv.", "TRIVO-SCHEDULED-V1:V2.iv.",
      "TRIVO-SCHEDULED-V1:V2.iv.cipher.extra", "TRIVO-SCHEDULED-V1:iv.\nct"]) {
      expect(classifyScheduledRow({...row,text},true)).toBe("invalid");
      expect(classifyScheduledRow({...row,text},false)).toBe("invalid");
    }
  });
});

import { scheduledCancellationDisposition } from "../scheduled-policy";
describe("durable cancellation arbitration",()=>{
  it("reserves cancellation only before history and frame admission",()=>{
    expect(scheduledCancellationDisposition(undefined,undefined,undefined)).toBe("reserve");
    expect(scheduledCancellationDisposition({},undefined,undefined)).toBe("handed-off");
    expect(scheduledCancellationDisposition(undefined,{},undefined)).toBe("handed-off");
    expect(scheduledCancellationDisposition({}, {}, undefined)).toBe("handed-off");
  });
  it("honors a canonical marker even if its payload is damaged",()=>{
    expect(scheduledCancellationDisposition(undefined,undefined,{})).toBe("cancelled");
    expect(scheduledCancellationDisposition({}, {}, {data:{deleted:true}})).toBe("cancelled");
  });
});


import { scheduledExpiryObserved } from "../scheduled-policy";
it("retains authenticated expiry across a clock rollback during a failed cleanup",()=>{
  const row={scheduledAt:100,deleteAt:200,attempts:2,nextAttemptAt:1000};
  expect(scheduledExpiryObserved(row,199)).toBe(false);
  expect(scheduledExpiryObserved(row,200)).toBe(true);
  const retry=nextScheduledExpiryRetry(row,150,true);
  expect(retry.expiryRetryAt).toBe(60150);
  expect(scheduledExpiryObserved(retry,150)).toBe(true);
  expect(scheduledMaintenanceWakeAt(retry,150)).toBe(150);
  expect(retry.attempts).toBe(2);
  expect(()=>nextScheduledExpiryRetry(row,150)).toThrow();
});


import { scheduledSupportReplyId, scheduledSupportReplyMatches } from "../scheduled-policy";
it("derives a stable bounded support reply ID and rejects mismatched reply history",async()=>{
  const peer="TRIVO_MOCK_PEER_999";
  const id=await scheduledSupportReplyId("scheduled-id");
  expect(id).toBe(await scheduledSupportReplyId("scheduled-id"));
  expect(id).not.toBe(await scheduledSupportReplyId("other-id"));
  expect(id.length).toBeLessThan(128);
  const reply={id,from:peer,to:"self",timestamp:200,text:"answer",status:"delivered"};
  expect(scheduledSupportReplyMatches(reply,id,"self",peer,100)).toBe(true);
  for(const changed of [{...reply,id:"other"},{...reply,from:"stranger"},{...reply,to:"other"},
    {...reply,timestamp:99},{...reply,status:"pending"},{...reply,media:{id:"file"}},
    {...reply,text:""},{...reply,oneTimeView:true}])
    expect(scheduledSupportReplyMatches(changed,id,"self",peer,100)).toBe(false);
});

import { boundedScheduledSupportReply } from "../scheduled-policy";
it("bounds a stalled scheduled support response and ignores a late result", async () => {
  vi.useFakeTimers();
  try {
    let finish!: (value: string) => void;
    const pending = boundedScheduledSupportReply(() => new Promise<string>(resolve => { finish = resolve; }), 100);
    const rejected = expect(pending).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    finish("late response");
    await expect(boundedScheduledSupportReply(async () => "next answer", 100)).resolves.toBe("next answer");
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

import { ScheduledAttemptLease } from "../scheduled-policy";
it("interrupts only the selected active schedule and ignores stale lease completion",()=>{
  const row={id:"scheduled",chatId:"TRIVO_MOCK_PEER_999",createdAt:100,scheduledAt:200,silent:false};
  const lease=new ScheduledAttemptLease();
  const signal=lease.begin(row);
  lease.interrupt({...row,createdAt:101});expect(signal.aborted).toBe(false);
  lease.interrupt(row);expect(signal.aborted).toBe(true);
  lease.finish(signal);
  const next=lease.begin({...row,id:"other"});
  lease.finish(signal);lease.stop();expect(next.aborted).toBe(true);lease.finish(next);
});
it("releases stalled support waiting on cancellation and never starts already cancelled work",async()=>{
  vi.useFakeTimers();
  try {
    const controller=new AbortController();
    let complete!:(text:string)=>void;
    const pending=boundedScheduledSupportReply(()=>new Promise(resolve=>{complete=resolve;}),90000,controller.signal);
    await Promise.resolve();
    const rejected=expect(pending).rejects.toMatchObject({name:"AbortError"});
    controller.abort();await rejected;complete("late private reply");
    const reply=vi.fn(async()=>"never");
    await expect(boundedScheduledSupportReply(reply,90000,controller.signal)).rejects.toMatchObject({name:"AbortError"});
    expect(reply).not.toHaveBeenCalled();expect(vi.getTimerCount()).toBe(0);
  } finally {vi.useRealTimers();}
});

import { acceleratedScheduledRetry } from "../scheduled-policy";
describe("explicit earlier retry", () => {
  const row = { id:"retry-id", scheduledAt:1000, nextAttemptAt:121000, attempts:3, deleteAt:200000 };
  it("keeps identity, attempts, expiry and the initial cooldown", () => {
    const next = acceleratedScheduledRetry(row, 1100);
    expect(next).toEqual({...row,nextAttemptAt:31000});
    expect(acceleratedScheduledRetry(next!, 1100)).toBeNull();
    expect(acceleratedScheduledRetry(row, 50000)?.nextAttemptAt).toBe(50000);
  });
  it("never advances future, expired, first or already-due attempts", () => {
    expect(acceleratedScheduledRetry(row, 999)).toBeNull();
    expect(acceleratedScheduledRetry({...row,deleteAt:30000}, 30000)).toBeNull();
    expect(acceleratedScheduledRetry({...row,expiryRetryAt:200000}, 50000)).toBeNull();
    expect(acceleratedScheduledRetry({...row,attempts:1}, 1100)).toBeNull();
    expect(acceleratedScheduledRetry(row, 121000)).toBeNull();
  });
  it("does not expose a retry action for an untrusted schedule", () => {
    const peer = onionFromPublicKey(new Uint8Array(32));
    const item = {...row,chatId:peer,createdAt:10,silent:false,text:"private"};
    expect(describeScheduledEntry(item,peer,false,1100)?.canRetrySooner).toBe(true);
    expect(describeScheduledEntry(item,peer,true,1100)?.canRetrySooner).toBeUndefined();
  });
});

import { cancelScheduledSelectionBatch } from "../scheduled-policy";
it("cancels only the confirmed page and reports partial results",async()=>{
  const peer=onionFromPublicKey(new Uint8Array(32).fill(22));
  const rows=["a","b","c","d"].map(id=>({id,chatId:peer,createdAt:1,scheduledAt:100,silent:false}));
  const visited:string[]=[];
  const result=await cancelScheduledSelectionBatch(peer,rows,async entry=>{
    visited.push(entry.id);
    if(entry.id==="c")throw Error("storage failure");
    return entry.id==="a";
  },()=>visited.length<3);
  expect(visited).toEqual(["a","b","c"]);
  expect(result).toEqual({cancelled:1,unavailable:1,failed:1,skipped:1});
});
it("rejects mixed-chat or duplicate selections before performing any cancellation",async()=>{
  const peer=onionFromPublicKey(new Uint8Array(32).fill(22));
  const row={id:"a",chatId:peer,createdAt:1,scheduledAt:100,silent:false};
  let called=0;
  for(const rows of [[row,row],[row,{...row,id:"b",chatId:"bad"}]])
    await expect(cancelScheduledSelectionBatch(peer,rows,async()=>{called++;return true;},()=>true)).rejects.toThrow();
  expect(called).toBe(0);
});

import { retryScheduledSelectionBatch } from "../scheduled-policy";
it("retries only a validated snapshot and stops after leaving the page",async()=>{
  const peer=onionFromPublicKey(new Uint8Array(32).fill(22));
  const rows=["a","b","c","d"].map(id=>({id,chatId:peer,createdAt:1,scheduledAt:100,silent:false}));
  const visited:string[]=[];
  const retry=async (entry:typeof rows[number])=>{
    visited.push(entry.id);
    if(entry.id==="c")throw Error("storage failure");
    return entry.id==="a";
  };
  await expect(retryScheduledSelectionBatch(peer,rows,retry,()=>visited.length<3))
    .resolves.toEqual({retried:1,unavailable:1,failed:1,skipped:1});
  expect(visited).toEqual(["a","b","c"]);
});
it("rejects duplicate and foreign-chat retry selections before changing any schedule",async()=>{
  const peer=onionFromPublicKey(new Uint8Array(32).fill(22));
  const other=onionFromPublicKey(new Uint8Array(32).fill(23));
  const row={id:"a",chatId:peer,createdAt:1,scheduledAt:100,silent:false};
  const retry=vi.fn(async()=>true);
  for(const rows of [[row,row],[row,{...row,id:"b",chatId:other}]])
    await expect(retryScheduledSelectionBatch(peer,rows,retry,()=>true)).rejects.toThrow();
  expect(retry).not.toHaveBeenCalled();
});

import { ScheduledBatchHold } from "../scheduled-policy";
it("holds new attempts until all confirmed page actions finish, even on error",async()=>{
  const gate=new ScheduledBatchHold(),resume=vi.fn();
  let release!:()=>void;
  const pending=gate.run(async()=>{await new Promise<void>(resolve=>{release=resolve;});return 42;},resume);
  expect(gate.held).toBe(true);
  await expect(gate.run(async()=>{throw Error("storage");},resume)).rejects.toThrow("storage");
  expect(gate.held).toBe(true);expect(resume).not.toHaveBeenCalled();
  release();expect(await pending).toBe(42);
  expect(gate.held).toBe(false);expect(resume).toHaveBeenCalledOnce();
});

import { ScheduledRuntimeAdmission,readScheduledRecipientState } from "../scheduled-policy";
it("never starts the scheduled sender before identity admission or after recovery revocation",()=>{
  const gate=new ScheduledRuntimeAdmission();
  expect(gate.active).toBe(false);
  expect(gate.start()).toBe(true);expect(gate.active).toBe(true);
  expect(gate.start()).toBe(false);
  gate.revoke();expect(gate.active).toBe(false);expect(gate.start()).toBe(false);
  const recovery=new ScheduledRuntimeAdmission();recovery.revoke();
  expect(recovery.start()).toBe(false);expect(recovery.active).toBe(false);
});
it("distinguishes privacy pause from unavailable recipient evidence",async()=>{
  expect(await readScheduledRecipientState(async()=>true)).toBe("available");
  expect(await readScheduledRecipientState(async()=>false)).toBe("paused");
  expect(await readScheduledRecipientState(async()=>{throw Error("vault");})).toBe("unknown");
});


import { resumePrivacyPausedSchedule, scheduledSelectionWakeAt } from "../scheduled-policy";
describe("scheduled privacy pause recovery",()=>{
  const paused=nextBlockedScheduledCheck({id:"paused",scheduledAt:1000,attempts:0},2000,true);
  it("resumes an explicitly unblocked due schedule without changing identity or attempts",()=>{
    expect(paused.privacyPaused).toBe(true);
    expect(scheduledSelectionWakeAt(paused,3000,false)).toBe(62000);
    expect(scheduledSelectionWakeAt(paused,3000,true)).toBe(3000);
    const resumed=resumePrivacyPausedSchedule(paused,3000)!;
    expect(resumed).toMatchObject({id:"paused",scheduledAt:1000,attempts:0,nextAttemptAt:3000});
    expect(resumed.privacyPaused).toBeUndefined();
    expect(acceleratedScheduledRetry(paused,3000)).toEqual(resumed);
    expect(nextScheduledRetry(paused,3000).privacyPaused).toBeUndefined();
    expect(nextBlockedScheduledCheck(paused,3000).privacyPaused).toBeUndefined();
  });
  it("never bypasses normal retry, future schedules or irreversible expiry",()=>{
    expect(resumePrivacyPausedSchedule({...paused,privacyPaused:undefined},3000)).toBeNull();
    expect(resumePrivacyPausedSchedule({...paused,scheduledAt:4000},3000)).toBeNull();
    expect(resumePrivacyPausedSchedule({...paused,deleteAt:2500},3000)).toBeNull();
    expect(resumePrivacyPausedSchedule({...paused,deleteAt:4000,expiryRetryAt:5000},3000)).toBeNull();
    const rows:typeof paused[]=[];
    retainDueScheduled(rows,paused,3000,64,false);expect(rows).toHaveLength(0);
    retainDueScheduled(rows,paused,3000,64,true);expect(rows).toEqual([paused]);
  });
  it("includes privacy hint in exact comparison and rejects malformed hints",()=>{
    const row={...paused,chatId:"TRIVO_MOCK_PEER_999",text:"private",silent:false,createdAt:500};
    expect(sameScheduledState(row,{...row,privacyPaused:undefined})).toBe(false);
    expect(()=>validateStoredScheduledItem(row,false)).not.toThrow();
    expect(()=>validateStoredScheduledItem({...row,nextAttemptAt:undefined},false)).toThrow();
  });
});


it("selects an observed-expired row after rollback even before its original scheduled time",()=>{
  const now=1000;
  const expired={id:"old",scheduledAt:100000,deleteAt:200000,expiryRetryAt:260000};
  const future={id:"future",scheduledAt:100000,deleteAt:200000};
  const due:Array<typeof future>=[];
  retainDueScheduled(due,future,now);
  retainDueScheduled(due,expired,now);
  expect(due).toEqual([expired]);
  expect(scheduledExpiryObserved(expired,now)).toBe(true);
  expect(scheduledExpiryObserved(future,now)).toBe(false);
  expect(scheduledWakeAt(expired,now)).toBe(expired.scheduledAt);
});

import { LatestScheduledWakeRead } from "../scheduled-policy";
it("coalesces schedule timer reads into the newest request without overlapping scans",async()=>{
  const reader=new LatestScheduledWakeRead(), order:string[]=[];
  let release!:()=>void;
  const wait=new Promise<void>(resolve=>{release=resolve;});
  const first=reader.request(async()=>{order.push("first");await wait;order.push("settled");});
  await Promise.resolve();
  const old=reader.request(async()=>{order.push("obsolete");});
  const latest=reader.request(async()=>{order.push("latest");});
  expect(old).toBe(first);
  expect(latest).toBe(first);
  expect(order).toEqual(["first"]);
  release();await first;
  expect(order).toEqual(["first","settled","latest"]);
  await reader.request(async()=>{order.push("fresh");});
  expect(order.at(-1)).toBe("fresh");
});
it("discards pending schedule reads when identity ownership is revoked",async()=>{
  const reader=new LatestScheduledWakeRead();
  let release!:()=>void;
  const wait=new Promise<void>(resolve=>{release=resolve;});
  const first=reader.request(()=>wait);
  await Promise.resolve();
  const pending=vi.fn(async()=>{});
  reader.request(pending);
  reader.clearPending();release();await first;
  expect(pending).not.toHaveBeenCalled();
});

import { ScheduledPermissionSweep } from "../scheduled-policy";
it("continues an explicit permission wake beyond the first page without revisiting earlier blocked rows",()=>{
  const sweep=new ScheduledPermissionSweep();
  sweep.request();const first=sweep.snapshot()!;
  expect(first.after).toBeUndefined();
  sweep.finish(first,"id-064",false);
  const next=sweep.snapshot()!;expect(next.after).toBe("id-064");
  sweep.finish(next,"id-128",false);
  const final=sweep.snapshot()!;expect(final.after).toBe("id-128");
  sweep.finish(final,"id-129",true);expect(sweep.pending).toBe(false);
});
it("keeps a fresh permission change when an older page finishes and revokes on transfer",()=>{
  const sweep=new ScheduledPermissionSweep();
  sweep.request();const stale=sweep.snapshot()!;
  sweep.request();sweep.finish(stale,"id-064",true);
  expect(sweep.snapshot()?.after).toBeUndefined();expect(sweep.pending).toBe(true);
  sweep.clear();sweep.finish(stale,"id-064",false);expect(sweep.snapshot()).toBeNull();
});

it("interleaves ordinary due batches with permission pages even during repeated unblocks",()=>{
  const sweep=new ScheduledPermissionSweep();
  expect(sweep.takePage()).toBeNull();
  sweep.request();
  const first=sweep.takePage()!;
  sweep.finish(first,"id-064",false);
  expect(sweep.takePage()).toBeNull();
  const second=sweep.takePage()!;
  expect(second.after).toBe("id-064");
  sweep.request();
  sweep.finish(second,"id-128",false);
  expect(sweep.takePage()).toBeNull();
  const restarted=sweep.takePage()!;
  expect(restarted.after).toBeUndefined();
  sweep.finish(restarted,undefined,true);
  expect(sweep.takePage()).toBeNull();
  expect(sweep.pending).toBe(false);
  sweep.request();
  expect(sweep.takePage()).not.toBeNull();
  sweep.clear();
  expect(sweep.takePage()).toBeNull();
});

it("keeps the newest timer planner after an earlier read fails",async()=>{
  const reader=new LatestScheduledWakeRead();
  let fail!:(error:Error)=>void;
  const first=reader.request(()=>new Promise<void>((_,reject)=>{fail=reject;}));
  await Promise.resolve();
  const obsolete=vi.fn(async()=>{}),latest=vi.fn(async()=>{});
  reader.request(obsolete);reader.request(latest);
  fail(Error("read aborted"));await first;
  expect(obsolete).not.toHaveBeenCalled();expect(latest).toHaveBeenCalledOnce();
  await expect(reader.request(async()=>{throw Error("unrecovered");})).rejects.toThrow("unrecovered");
});


it("keeps the scheduled management retry hint unknown on a stalled or late privacy read",async()=>{
  vi.useFakeTimers();
  let resolve!:(value:boolean)=>void;
  try{
    const result=readScheduledRecipientState(()=>new Promise<boolean>(done=>{resolve=done;}));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toBe("unknown");
    resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toBe("unknown");
    expect(await readScheduledRecipientState(async()=>undefined as unknown as boolean)).toBe("unknown");
  }finally{vi.useRealTimers();}
});


it("does not accept a scheduled reply after its elapsed deadline when the timer is delayed",async()=>{
  const now=vi.spyOn(performance,"now").mockReturnValue(1000);
  let finish!:(value:string)=>void;
  try{
    const pending=boundedScheduledSupportReply(()=>new Promise<string>(done=>{finish=done;}),100);
    const rejected=expect(pending).rejects.toThrow("timed out");
    await Promise.resolve();
    now.mockReturnValue(1101);finish("late response");
    await rejected;
    await expect(boundedScheduledSupportReply(async()=>"current",100)).resolves.toBe("current");
  }finally{now.mockRestore();}
});
