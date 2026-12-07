import { describe, expect, it } from "vitest";
import { consumedMediaKey, consumedMediaFileIds, hasConsumedMediaReference, isConsumedMediaRecord, isProtectedByConsumedTombstone, sanitizeRestoredOneTimeMessage } from "../one-time-policy";
describe("persistent one-time media replay prevention", () => {
  it("isolates a tombstone for each attachment", () => {
    expect(consumedMediaKey("f_a")).not.toBe(consumedMediaKey("f_b"));
    expect(() => consumedMediaKey("")).toThrow();
    expect(() => consumedMediaKey("x".repeat(257))).toThrow();
  });
  it("allows viewing only when an explicit consumed flag is absent", () => {
    expect(isConsumedMediaRecord({ consumed: true, consumedAt: Date.now() })).toBe(true);
    expect(isConsumedMediaRecord({ consumed: false })).toBe(false);
    expect(isConsumedMediaRecord(null)).toBe(false);
    expect(isConsumedMediaRecord({})).toBe(false);
  });
  it("builds one deduplicated revocation set and ignores unrelated keys", () => {
    const revoked = new Set([
      consumedMediaKey("a"), consumedMediaKey("b"),
      "unrelated::c", "consumed-media::",
    ]);
    expect(consumedMediaFileIds(revoked)).toEqual(new Set(["a", "b"]));
  });
  it("identifies only live message references to consumed attachments", () => {
    const revoked = consumedMediaFileIds(new Set([consumedMediaKey("a")]));
    expect(hasConsumedMediaReference({ media: { fileId: "a" } }, revoked)).toBe(true);
    for (const message of [
      { media: { fileId: "b" } },
      { media: { fileId: ["a"] } },
      { media: "a" },
      { media: null },
      {},
    ]) {
      expect(hasConsumedMediaReference(message, revoked)).toBe(false);
    }
  });
  it("never restores consumed media, even from an older backup", () => {
    const revoked = new Set([consumedMediaKey("f_a")]);
    const msg = { id:"msg", media: { fileId:"f_a" }, oneTimeView:true };
    expect(sanitizeRestoredOneTimeMessage(msg, revoked)).toMatchObject({
      id:"msg", media:undefined, oneTimeConsumed:true,
    });
    expect(isProtectedByConsumedTombstone("f_a", revoked)).toBe(true);
    expect(isProtectedByConsumedTombstone("f_b", revoked)).toBe(false);
  });
});

import { isCanonicalConsumedMediaRow, hasStoredConsumedMediaMarker } from "../one-time-policy";
describe("consumed-media recovery after a malformed persisted marker", () => {
  it("denies access for any existing row read by its canonical key", () => {
    expect(hasStoredConsumedMediaMarker(undefined)).toBe(false);
    expect(hasStoredConsumedMediaMarker({ data: { consumed: false } })).toBe(true);
    expect(hasStoredConsumedMediaMarker({ data: "damaged" })).toBe(true);
    expect(hasStoredConsumedMediaMarker({ data: { consumed: true } })).toBe(true);
  });
  it("recognizes canonical local revocations without trusting damaged payloads", () => {
    expect(isCanonicalConsumedMediaRow({
      chatKey: "consumed-media", key: "consumed-media::f1",
      messageId: "f1", data: { consumed: false },
    })).toBe(true);
    expect(isCanonicalConsumedMediaRow({
      chatKey: "consumed-media", key: "consumed-media::f1",
      messageId: "other", data: { consumed: true },
    })).toBe(false);
    expect(isCanonicalConsumedMediaRow({
      chatKey: "random", key: "consumed-media::f1", messageId: "f1",
    })).toBe(false);
  });
});

import { isPrivateOneTimeAttachment, canExposeOrdinaryAttachment } from "../one-time-policy";
describe("one-time attachment isolation outside protected viewer", () => {
  it("excludes active, consumed and malformed one-time flags from ordinary access", () => {
    for (const row of [{oneTimeView:true},{oneTimeConsumed:true},{oneTimeView:"true"},{oneTimeConsumed:null}]) {
      expect(isPrivateOneTimeAttachment(row)).toBe(true);
      expect(canExposeOrdinaryAttachment(row,100)).toBe(false);
    }
    expect(canExposeOrdinaryAttachment({},100)).toBe(true);
    expect(canExposeOrdinaryAttachment({oneTimeView:false,oneTimeConsumed:false},100)).toBe(true);
  });
  it("excludes blocked or expired media independently of single-use flags", () => {
    expect(canExposeOrdinaryAttachment({blocked:true},100)).toBe(false);
    expect(canExposeOrdinaryAttachment({deleteAt:100},100)).toBe(false);
    expect(canExposeOrdinaryAttachment({deleteAt:NaN},100)).toBe(false);
    expect(canExposeOrdinaryAttachment({deleteAt:101},100)).toBe(true);
  });
});

it("does not authorize malformed non-object persisted message rows", () => {
  for (const row of [undefined, null, [], "message", 42]) {
    expect(isPrivateOneTimeAttachment(row)).toBe(true);
    expect(canExposeOrdinaryAttachment(row,100)).toBe(false);
  }
});


import { preserveConsumedMediaOnWrite } from "../one-time-policy";
it("never restores consumed media through delayed local writes or new single-use references",()=>{
  const original={id:"m",text:"hello",media:{fileId:"f"},oneTimeConsumed:false};
  expect(preserveConsumedMediaOnWrite(original,undefined,undefined)).toBe(original);
  for (const marker of [{data:{consumed:false}},{data:"damaged"}])
    expect(preserveConsumedMediaOnWrite(original,undefined,marker)).toEqual({...original,media:undefined,oneTimeConsumed:true});
  expect(preserveConsumedMediaOnWrite(original,{oneTimeConsumed:true},undefined))
    .toEqual({...original,media:undefined,oneTimeConsumed:true});
  expect(()=>preserveConsumedMediaOnWrite(original,{oneTimeConsumed:"true"},undefined)).toThrow();
});

it("does not expose ordinary attachments with a malformed persisted block flag",()=>{
  for(const blocked of [null,"false","true",0,1,{},[]])
    expect(canExposeOrdinaryAttachment({blocked},100)).toBe(false);
  expect(canExposeOrdinaryAttachment({blocked:false},100)).toBe(true);
});

import { completeOneTimeConsumption } from "../one-time-policy";
it("publishes durable consumption even when the viewing lease was cancelled",()=>{
  const seen:string[]=[];
  expect(()=>completeOneTimeConsumption(()=>seen.push("consumed"),()=>{throw Error("cancelled");},()=>seen.push("revealed"))).toThrow("cancelled");
  expect(seen).toEqual(["consumed"]);
  expect(completeOneTimeConsumption(()=>{throw Error("observer");},()=>{},()=>"private URL")).toBe("private URL");
});

import { awaitOneTimePreparation } from "../one-time-policy";
it("cancels pending preparation promptly and discards eventual shared download completion",async()=>{
  const controller=new AbortController();
  let finish!:(value:string)=>void;
  const work=new Promise<string>(resolve=>{finish=resolve;});
  const waiting=awaitOneTimePreparation(work,controller.signal);
  controller.abort();
  await expect(waiting).rejects.toThrow("cancelled");
  finish("not displayed");await work;
  await expect(awaitOneTimePreparation(Promise.resolve("ready"),new AbortController().signal)).resolves.toBe("ready");
});
it("handles cancellation of already rejected preparation without an unhandled rejection",async()=>{
  const controller=new AbortController();controller.abort();
  await expect(awaitOneTimePreparation(Promise.reject(Error("late failure")),controller.signal)).rejects.toThrow("cancelled");
});

import { mayRetainConsumedView } from "../one-time-policy";
it("retains only the already consumed live parent and never a revoked or restored descriptor",()=>{
  const row={oneTimeView:true,oneTimeConsumed:true,deleteAt:200};
  expect(mayRetainConsumedView(row,undefined,{},undefined,100)).toBe(true);
  expect(mayRetainConsumedView(row,{}, {},undefined,100)).toBe(false);
  expect(mayRetainConsumedView(row,undefined,undefined,undefined,100)).toBe(false);
  expect(mayRetainConsumedView(row,undefined,{}, {},100)).toBe(false);
  expect(mayRetainConsumedView({...row,media:{fileId:"f"}},undefined,{},undefined,100)).toBe(false);
  expect(mayRetainConsumedView({...row,blocked:true},undefined,{},undefined,100)).toBe(false);
  expect(mayRetainConsumedView(row,undefined,{},undefined,200)).toBe(false);
});
