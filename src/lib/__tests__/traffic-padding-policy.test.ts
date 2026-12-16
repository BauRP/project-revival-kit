import { describe, expect, it } from "vitest";
import nacl from "tweetnacl";
import { encodeBase64, decodeBase64 } from "tweetnacl-util";
import { onionFromPublicKey } from "../onion-id";
import { openFrame, sealFrame } from "../envelope";
import { allowsExtraTraffic, padTorPlaintext, coverPayloadBytes, updatesPeerPresence } from "../traffic-padding-policy";

describe("bounded opt-in Tor frame padding", () => {
  it("pads by byte length, preserves JSON and avoids modifying the input", () => {
    const input = new TextEncoder().encode(JSON.stringify({ text: "Привет 🌍" }));
    const original = input.slice();
    const padded = padTorPlaintext(input, true);
    expect(padded.length).toBe(512);
    expect(input).toEqual(original);
    expect(JSON.parse(new TextDecoder().decode(padded))).toEqual({ text: "Привет 🌍" });
    expect(padTorPlaintext(input, false)).toBe(input);
  });
  it("bounds overhead and leaves large frames unchanged", () => {
    for (const [length, expected] of [[512,512],[513,1024],[1025,2048],[2049,4096],[4097,4097],[100000,100000]]) {
      expect(padTorPlaintext(new Uint8Array(length), true).length).toBe(expected);
    }
  });
  it("honors explicit opt-in and suppresses extra traffic on unknown or cellular networks in saver mode", () => {
    expect(allowsExtraTraffic(false, false, "wifi")).toBe(false);
    expect(allowsExtraTraffic(true, true, "cellular")).toBe(false);
    expect(allowsExtraTraffic(true, true, "unknown")).toBe(false);
    expect(allowsExtraTraffic(true, true, "wifi")).toBe(true);
    expect(allowsExtraTraffic(true, false, "cellular")).toBe(true);
  });
  it("keeps v2 signature and decryption compatible, matching small ciphertext sizes", () => {
    const sender = nacl.sign.keyPair();
    const recipient = nacl.sign.keyPair();
    const from = onionFromPublicKey(sender.publicKey);
    const to = onionFromPublicKey(recipient.publicKey);
    const secret = encodeBase64(sender.secretKey);
    const recipientSecret = encodeBase64(recipient.secretKey);
    const small = { kind: "cover", body: { padding: "abc" } };
    const text = { kind: "dispatch", body: { text: "Длиннее 🌍" } };
    const padded = sealFrame(small, from, to, secret, true);
    const second = sealFrame(text, from, to, secret, true);
    const legacy = sealFrame(text, from, to, secret);
    expect(padded.v).toBe(2);
    expect(decodeBase64(padded.c).length).toBe(512 + nacl.box.overheadLength);
    expect(second.c.length).toBe(padded.c.length);
    expect(legacy.c.length).toBeLessThan(second.c.length);
    expect(openFrame(padded, to, recipientSecret)).toEqual(small);
    expect(openFrame(second, to, recipientSecret)).toEqual(text);
    expect(openFrame(legacy, to, recipientSecret)).toEqual(text);
    const tampered = { ...padded, c: second.c };
    expect(() => openFrame(tampered, to, recipientSecret)).toThrow();
  });
});


describe("cover traffic isolation", () => {
  it("uses all four existing small-frame buckets without changing the wire format", () => {
    const buckets = [512,1024,2048,4096];
    for (let i = 0; i < 4; i++) {
      const inner = { kind:"cover", id:"cover-00000000-0000-0000-0000-000000000000",
        body:{padding:encodeBase64(new Uint8Array(coverPayloadBytes(i)))} };
      const bytes = new TextEncoder().encode(JSON.stringify(inner));
      expect(padTorPlaintext(bytes,true).length).toBe(buckets[i]);
      expect(coverPayloadBytes(i+4)).toBe(coverPayloadBytes(i));
    }
    expect(() => coverPayloadBytes(-1)).toThrow();
  });
  it("does not infer application presence from dummy packets", () => {
    expect(updatesPeerPresence("cover")).toBe(false);
    for (const kind of ["dispatch","ack","hello","blob_chunk"])
      expect(updatesPeerPresence(kind)).toBe(true);
  });
});

import { coverPeerCandidates } from "../traffic-padding-policy";
describe("bounded reachable cover candidates", () => {
  const self = onionFromPublicKey(new Uint8Array(32).fill(99));
  const peers = Array.from({length:12},(_,i)=>onionFromPublicKey(new Uint8Array(32).fill(i+1)));
  it("excludes self, aliases, invalid addresses and repeated entries", () => {
    expect(coverPeerCandidates([self,peers[0],peers[0],"https://"+peers[1],peers[1],"bad"],self,0))
      .toEqual(peers.slice(0,2));
    expect(coverPeerCandidates(peers,null,0)).toEqual([]);
  });
  it("limits candidates and rotates the starting point without duplicate attempts", () => {
    expect(coverPeerCandidates(peers,self,10)).toEqual([...peers.slice(10),...peers.slice(0,6)]);
    expect(coverPeerCandidates(peers,self,0,2)).toEqual(peers.slice(0,2));
    expect(()=>coverPeerCandidates(peers,self,-1)).toThrow();
    expect(()=>coverPeerCandidates(peers,self,0,17)).toThrow();
  });
});

import { CoverAttemptBudget, coverMayUseTransport } from "../traffic-padding-policy";
describe("optional Tor traffic budget", () => {
  it("honors system saver regardless of connection and app opt-in", () => {
    for (const connection of ["wifi","cellular","unknown"] as const) {
      expect(allowsExtraTraffic(true,false,connection,true)).toBe(false);
      expect(allowsExtraTraffic(true,true,connection,true)).toBe(false);
    }
  });
  it("limits socket attempts even after failed sends or repeated manual triggers", () => {
    const budget = new CoverAttemptBudget(60_000,30);
    for(let i=0;i<30;i++) {
      expect(budget.reserve(i*60_000)).toBe(true);
      expect(budget.reserve(i*60_000)).toBe(false);
    }
    expect(budget.reserve(30*60_000)).toBe(false);
    expect(budget.reserve(3_600_000)).toBe(true);
    expect(budget.reserve(3_600_001)).toBe(false);
    expect(budget.reserve(10)).toBe(false);
    expect(budget.reserve(NaN)).toBe(false);
  });
  it("gives due messages, active dispatch and downloads priority over cover packets", () => {
    expect(coverMayUseTransport(0,0,0,false)).toBe(true);
    expect(coverMayUseTransport(1,0,0,false)).toBe(false);
    expect(coverMayUseTransport(0,1,0,false)).toBe(false);
    expect(coverMayUseTransport(0,0,1,false)).toBe(false);
    expect(coverMayUseTransport(0,0,0,true)).toBe(false);
  });
});

import { coverFinalAdmission } from "../traffic-padding-policy";
it("does not spend optional traffic after late revocation or a failed queue read",async()=>{
  let permitted=true, authorized=true;
  expect(await coverFinalAdmission(async()=>{authorized=false;return true;},
    async()=>authorized,()=>permitted)).toBe(false);
  expect(await coverFinalAdmission(async()=>true,async()=>{permitted=false;return true;},
    ()=>permitted)).toBe(false);
  expect(await coverFinalAdmission(async()=>{throw new Error("storage unavailable");},
    async()=>true,()=>true)).toBe(false);
  expect(await coverFinalAdmission(async()=>true,async()=>true,()=>true)).toBe(true);
});

import { nativeAckQueueIdle } from "../traffic-padding-policy";
it("yields optional traffic to real native ACKs and unknown journal state", async () => {
  expect(await nativeAckQueueIdle(async () => ({count:0}))).toBe(true);
  for (const count of [1, -1, NaN, Infinity])
    expect(await nativeAckQueueIdle(async () => ({count}))).toBe(false);
  expect(await nativeAckQueueIdle(async () => { throw Error("journal unreadable"); })).toBe(false);
});

import { inboundCoverIdle } from "../traffic-padding-policy";
it("yields optional traffic to native sealed inbound and raw Dexie receive work",async()=>{
  const raw=async()=>[];
  expect(await inboundCoverIdle(async()=>({count:0}),raw)).toBe(true);
  expect(await inboundCoverIdle(async()=>({count:1}),raw)).toBe(false);
  expect(await inboundCoverIdle(async()=>({count:0}),async()=>["raw-id"])).toBe(false);
  expect(await inboundCoverIdle(async()=>({count:0}),async()=>{throw Error("disk");})).toBe(false);
  expect(await inboundCoverIdle(async()=>{throw Error("native");},raw)).toBe(false);
});

import { coverPreferenceStatus } from "../traffic-padding-policy";
it("reports actual optional traffic preference gates without granting traffic on malformed settings",()=>{
  expect(coverPreferenceStatus(null,null,"wifi",false)).toBe("off");
  expect(coverPreferenceStatus("true","true","unknown",false)).toBe("app-saver");
  expect(coverPreferenceStatus("true","false","wifi",true)).toBe("system-saver");
  expect(coverPreferenceStatus("true","false","wifi",false)).toBe("allowed");
  expect(coverPreferenceStatus("broken",null,"wifi",false)).toBe("unknown");
});
it("reads budget without spending allowance and reports the longer of the hourly and interval wait",()=>{
  const budget=new CoverAttemptBudget(60_000,2);
  expect(budget.reserve(0)).toBe(true);
  expect(budget.snapshot(10_000)).toEqual({used:1,limit:2,nextInMs:50_000});
  expect(budget.reserve(60_000)).toBe(true);
  expect(budget.snapshot(120_000)).toEqual({used:2,limit:2,nextInMs:3_480_000});
  expect(budget.snapshot(3_600_000)).toEqual({used:1,limit:2,nextInMs:0});
  expect(budget.reserve(3_600_000)).toBe(true);
});

import { vi } from "vitest";
import { CoverIdleReader } from "../traffic-padding-policy";
it("bounds cover-only reads without creating duplicate native work or admitting late permission",async()=>{
  vi.useFakeTimers();
  try{
    const reader=new CoverIdleReader(100);
    let finish!:(value:boolean)=>void,active:()=>boolean=()=>false;
    const work=vi.fn((guard:()=>boolean)=>{active=guard;return new Promise<boolean>(resolve=>{finish=resolve;});});
    const first=reader.read(work);
    await vi.advanceTimersByTimeAsync(100);
    expect(await first).toBe(false);expect(active()).toBe(false);
    expect(await reader.read(work)).toBe(false);expect(work).toHaveBeenCalledOnce();
    finish(true);await vi.advanceTimersByTimeAsync(0);
    expect(await reader.read(async()=>true)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
});


it("rejects elapsed-late cover authorization even before the timer callback and preserves read ownership",async()=>{
  const now=vi.spyOn(performance,"now").mockReturnValue(1000);
  const reader=new CoverIdleReader(100);
  let finish!:(value:boolean)=>void,guard=()=>true;
  try{
    const pending=reader.read(current=>{
      guard=current;return new Promise<boolean>(done=>{finish=done;});
    });
    await Promise.resolve();
    now.mockReturnValue(1101);
    expect(guard()).toBe(false);
    expect(await reader.read(async()=>true)).toBe(false);
    finish(true);expect(await pending).toBe(false);
    expect(await reader.read(async()=>true)).toBe(true);
  }finally{now.mockRestore();}
});
