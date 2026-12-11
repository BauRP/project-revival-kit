import { describe, expect, it } from "vitest";
import { isTorServiceReady, unavailableTorStatus, verifyLocalTorStatus, isCurrentTorStatusRead } from "../tor-status-policy";
import type { TorStatus } from "../tor-native";
import { onionFromPublicKey } from "../onion-id";

const ready: TorStatus = {
  running: true, bootstrapped: true, bootstrapPercent: 100,
  onion: onionFromPublicKey(new Uint8Array(32).fill(1)), socksPort: 9050, servicePort: 8443,
  inboundListening: true,
  lastError: null,
};

describe("honest Tor connection indicator", () => {
  it("shows connected only for a running, published and error-free service", () => {
    expect(isTorServiceReady(ready)).toBe(true);
    expect(isTorServiceReady({ ...ready, running: false })).toBe(false);
    expect(isTorServiceReady({ ...ready, bootstrapped: false })).toBe(false);
    expect(isTorServiceReady({ ...ready, bootstrapPercent: 99 })).toBe(false);
    expect(isTorServiceReady({ ...ready, onion: null })).toBe(false);
    expect(isTorServiceReady({ ...ready, onion: "example.onion" })).toBe(false);
    expect(isTorServiceReady({ ...ready, lastError: "mismatched identity" })).toBe(false);
  });
});

describe("Tor indicator rejects aliases and unusable ports", () => {
  it("requires an exact raw v3 hostname", () => {
    expect(isTorServiceReady({ ...ready, onion: "https://" + ready.onion })).toBe(false);
    expect(isTorServiceReady({ ...ready, onion: ready.onion!.toUpperCase() })).toBe(false);
  });
  it("requires live native transport endpoints", () => {
    expect(isTorServiceReady({ ...ready, socksPort: 0 })).toBe(false);
    expect(isTorServiceReady({ ...ready, servicePort: 0 })).toBe(false);
    expect(isTorServiceReady({ ...ready, socksPort: Number.NaN })).toBe(false);
  });
});

describe("native Tor status never trusts invalid endpoint metadata", () => {
  it("requires bootstrap progress to be exactly complete", () => {
    expect(isTorServiceReady({ ...ready, bootstrapPercent: 101 })).toBe(false);
    expect(isTorServiceReady({ ...ready, bootstrapPercent: Number.NaN })).toBe(false);
  });
  it("rejects impossible TCP ports", () => {
    expect(isTorServiceReady({ ...ready, socksPort: 65536 })).toBe(false);
    expect(isTorServiceReady({ ...ready, servicePort: 65536 })).toBe(false);
  });
});

describe("live native listener and identity status", () => {
  it("requires affirmative native listener evidence", () => {
    expect(isTorServiceReady({ ...ready, inboundListening: false })).toBe(false);
    expect(isTorServiceReady({ ...ready, inboundListening: undefined })).toBe(false);
  });
  it("rejects status events from a different or unverified local identity", () => {
    const other = onionFromPublicKey(new Uint8Array(32).fill(2));
    expect(isTorServiceReady(verifyLocalTorStatus(ready, other))).toBe(false);
    expect(isTorServiceReady(verifyLocalTorStatus(ready, null))).toBe(false);
    expect(isTorServiceReady(verifyLocalTorStatus(ready, ready.onion))).toBe(true);
  });
  it("keeps bootstrap without publication distinct from verified readiness", () => {
    const booting = { ...ready, onion: null, bootstrapped: false, bootstrapPercent: 25 };
    expect(verifyLocalTorStatus(booting, ready.onion)).toEqual(booting);
    expect(isTorServiceReady(booting)).toBe(false);
    expect(isTorServiceReady(unavailableTorStatus("Native status unavailable"))).toBe(false);
    expect(isTorServiceReady(verifyLocalTorStatus({ ...ready, bootstrapPercent: NaN }, ready.onion))).toBe(false);
  });
  it("ignores a delayed status read after a newer event or stop", () => {
    expect(isCurrentTorStatusRead(4, 4)).toBe(true);
    expect(isCurrentTorStatusRead(4, 5)).toBe(false);
  });
});

it("rejects malformed native bridge fields before publishing status to UI", () => {
  for (const patch of [{socksPort:-1},{servicePort:"8443"},{inboundListening:1},{lastError:false},{lastError:{}}]) {
    const malformed = {...ready,...patch} as unknown as TorStatus;
    expect(verifyLocalTorStatus(malformed,ready.onion)).toEqual(unavailableTorStatus("Invalid native Tor status"));
    expect(isTorServiceReady(malformed)).toBe(false);
  }
  const stopped = {...ready,running:false,bootstrapped:false,bootstrapPercent:0,onion:null,socksPort:0,servicePort:0,inboundListening:false};
  expect(verifyLocalTorStatus(stopped,ready.onion)).toEqual(stopped);
});

import { readTorQueueSnapshot } from "../tor-status-policy";
it("reports native queue counts separately and never substitutes zero for a failed read",async()=>{
  expect(await readTorQueueSnapshot(async()=>({count:0}),async()=>({count:7})))
    .toEqual({inbound:0,committedAcks:7});
  expect(await readTorQueueSnapshot(async()=>{throw new Error("disk unavailable");},
    async()=>({count:3}))).toEqual({inbound:null,committedAcks:3});
  for(const count of [-1,0.5,NaN,Infinity]) {
    expect(await readTorQueueSnapshot(async()=>({count}),async()=>({count:0})))
      .toEqual({inbound:null,committedAcks:0});
  }
});

import { isFreshTorObservation, nativeTorResultFlag, torReadyEndpointsChanged } from "../tor-status-policy";
it("expires monotonic peer evidence without treating zero as absent or trusting rollback", () => {
  expect(isFreshTorObservation(0, 0, 30_000)).toBe(true);
  expect(isFreshTorObservation(0, 29_999, 30_000)).toBe(true);
  expect(isFreshTorObservation(0, 30_000, 30_000)).toBe(false);
  expect(isFreshTorObservation(100, 99, 30_000)).toBe(false);
  expect(isFreshTorObservation(undefined, 100, 30_000)).toBe(false);
});
it("requires explicit native boolean results and invalidates changed ready endpoints", () => {
  for (const key of ["delivered", "reachable", "accepted"] as const) {
    for (const value of ["true", "false", 1, 0, null, undefined, {}])
      expect(nativeTorResultFlag({[key]:value}, key)).toBeNull();
    expect(nativeTorResultFlag({[key]:true}, key)).toBe(true);
    expect(nativeTorResultFlag({[key]:false}, key)).toBe(false);
    expect(nativeTorResultFlag(null,key)).toBeNull();
  }
  expect(torReadyEndpointsChanged(ready,{...ready})).toBe(false);
  expect(torReadyEndpointsChanged(ready,{...ready,socksPort:9051})).toBe(true);
  expect(torReadyEndpointsChanged(ready,{...ready,servicePort:8444})).toBe(true);
});

import { createTorReadinessObserver } from "../tor-status-policy";
it("restarts readiness consumers on endpoint replacement without redundant polls",()=>{
  const seen:(string|null)[]=[];
  const observe=createTorReadinessObserver(owner=>seen.push(owner),ready.onion!);
  observe(ready);observe({...ready});
  observe({...ready,socksPort:9051});observe({...ready,socksPort:9051});
  observe({...ready,onion:onionFromPublicKey(new Uint8Array(32).fill(2))});
  observe({...ready,running:false});observe(ready);
  expect(seen).toEqual([ready.onion,null,ready.onion,null,ready.onion]);
});

it("recovers same-endpoint native service and socket epoch changes",()=>{
  const session="12345678-1234-1234-1234-123456789abc";
  const first={...ready,networkSession:session+":1"};
  const next={...first,networkSession:session+":2"};
  const replacement={...first,networkSession:"abcdef12-1234-1234-1234-123456789abc:0"};
  const seen:(string|null)[]=[];
  const observe=createTorReadinessObserver(owner=>seen.push(owner),ready.onion!);
  observe(first);observe({...first});observe(next);observe(replacement);
  expect(seen).toEqual([ready.onion,null,ready.onion,null,ready.onion]);
  expect(torReadyEndpointsChanged(first,next)).toBe(true);
  expect(torReadyEndpointsChanged(first,{...first})).toBe(false);
  for(const invalid of [null,1,"",session+":-1",session+":x","x:1"]){
    const malformed={...ready,networkSession:invalid} as unknown as TorStatus;
    expect(isTorServiceReady(malformed)).toBe(false);
    expect(verifyLocalTorStatus(malformed,ready.onion)).toEqual(unavailableTorStatus("Invalid native Tor status"));
  }
  expect(isTorServiceReady(ready)).toBe(true); // older bridge compatibility
});

import { isConfirmedMissingTorService } from "../tor-status-policy";
it("never restarts Tor from bridge failures, bootstrap or a live service epoch",()=>{
  const absent=unavailableTorStatus("service not started");
  expect(isConfirmedMissingTorService(absent)).toBe(true);
  for(const status of [ready,unavailableTorStatus("Native Tor status unavailable"),
    {...absent,networkSession:"12345678-1234-1234-1234-123456789abc:0"},
    {...absent,bootstrapPercent:1},{...absent,running:true},{...absent,onion:ready.onion}])
    expect(isConfirmedMissingTorService(status)).toBe(false);
});

import { readTransportQueueDiagnostics, sameQueueDiagnosticSession } from "../tor-status-policy";
import { vi } from "vitest";
import type { TorQueueSnapshot } from "../tor-status-policy";
it("reports separate durable queue counts, preserving unknown values",async()=>{
  expect(await readTransportQueueDiagnostics(async()=>({inbound:2,committedAcks:null}),
    async()=>({outgoing:5,rawIncoming:1}),async()=>3,()=>true))
    .toEqual({inbound:2,committedAcks:null,outgoing:5,rawIncoming:1,scheduled:3});
  expect(await readTransportQueueDiagnostics(async()=>{throw Error("bridge");},
    async()=>({outgoing:NaN,rawIncoming:0}),async()=>-1,()=>true))
    .toEqual({inbound:null,committedAcks:null,outgoing:null,rawIncoming:0,scheduled:null});
});
it("does not freeze diagnostics on a stalled bridge or publish a revoked snapshot",async()=>{
  vi.useFakeTimers();
  try {
    const stalled=()=>new Promise<TorQueueSnapshot>(()=>{});
    const work=readTransportQueueDiagnostics(stalled,async()=>({outgoing:2,rawIncoming:0}),
      async()=>0,()=>true,100);
    await vi.advanceTimersByTimeAsync(100);
    expect(await work).toEqual({inbound:null,committedAcks:null,outgoing:2,rawIncoming:0,scheduled:0});
    let active=true;
    expect(await readTransportQueueDiagnostics(async()=>{active=false;return {inbound:0,committedAcks:0};},
      async()=>({outgoing:0,rawIncoming:0}),async()=>0,()=>active)).toBeNull();
  } finally {vi.useRealTimers();}
});
it("invalidates diagnostic snapshots on changed endpoints or loss of readiness",()=>{
  expect(sameQueueDiagnosticSession(ready,{...ready})).toBe(true);
  expect(sameQueueDiagnosticSession(ready,{...ready,socksPort:9051})).toBe(false);
  expect(sameQueueDiagnosticSession(ready,{...ready,inboundListening:false})).toBe(false);
  expect(sameQueueDiagnosticSession(ready,{...ready,lastError:"disconnected"})).toBe(false);
});

import { readCurrentTorStatus } from "../tor-status-policy";
it("accepts only current status reads for explicit recovery",async()=>{
  let revision=1,active=true;
  expect(await readCurrentTorStatus(async()=>ready,()=>revision,()=>active)).toEqual(ready);
  expect(await readCurrentTorStatus(async()=>{revision++;return ready;},()=>revision,()=>active)).toBeNull();
  expect(await readCurrentTorStatus(async()=>{active=false;return ready;},()=>revision,()=>active)).toBeNull();
  const read=vi.fn(async()=>ready);
  expect(await readCurrentTorStatus(read,()=>revision,()=>active)).toBeNull();
  expect(read).not.toHaveBeenCalled();
  active=true;
  expect(await readCurrentTorStatus(async()=>null as unknown as TorStatus,()=>revision,()=>active))
    .toEqual(unavailableTorStatus("Invalid native Tor status"));
  expect(await readCurrentTorStatus(async()=>{throw Error("bridge");},()=>revision,()=>active))
    .toEqual(unavailableTorStatus("Native Tor status unavailable"));
});

import { mayPublishTorStatus } from "../tor-status-policy";
it("rejects a native status revoked between read resolution and publication",async()=>{
  let revision=1,active=true;
  const start=revision;
  const status=await readCurrentTorStatus(async()=>ready,()=>revision,()=>active);
  expect(status).toEqual(ready);
  revision++;
  expect(mayPublishTorStatus(start,revision,()=>active)).toBe(false);
  expect(mayPublishTorStatus(revision,revision,()=>active)).toBe(true);
  active=false;
  expect(mayPublishTorStatus(revision,revision,()=>active)).toBe(false);
});


import { BoundedTorStatusReader } from "../tor-status-policy";
it("expires stalled native status without accumulating bridge calls or accepting a late reply",async()=>{
  vi.useFakeTimers();
  try {
    const reader=new BoundedTorStatusReader(100);
    let resolve!:(status:TorStatus)=>void;
    const read=vi.fn(()=>new Promise<TorStatus>(done=>{resolve=done;}));
    const pending=reader.read(read);
    await vi.advanceTimersByTimeAsync(100);
    const timedOut=await pending;
    expect(isTorServiceReady(timedOut)).toBe(false);
    expect(isConfirmedMissingTorService(timedOut)).toBe(false);
    expect(await reader.read(read)).toEqual(unavailableTorStatus("Native Tor status read pending"));
    expect(read).toHaveBeenCalledOnce();
    resolve(ready);await vi.advanceTimersByTimeAsync(0);
    expect(await reader.read(async()=>ready)).toEqual(ready);
    expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
});
it("does not publish a timeout over a newer native status event",async()=>{
  vi.useFakeTimers();
  try{
    const reader=new BoundedTorStatusReader(100);
    let revision=1;
    const task=readCurrentTorStatus(()=>reader.read(()=>new Promise<TorStatus>(()=>{})),()=>revision,()=>true);
    revision++;
    await vi.advanceTimersByTimeAsync(100);
    expect(await task).toBeNull();
  }finally{vi.useRealTimers();}
});


import { nativeTorObservationFlag } from "../tor-status-policy";
it("does not treat a stale or rejected native session as remote presence evidence",()=>{
  const session="12345678-1234-1234-1234-123456789abc:1";
  const replaced="12345678-1234-1234-1234-123456789abc:2";
  for(const key of ["reachable","delivered"] as const){
    expect(nativeTorObservationFlag({[key]:true,networkSession:session},key,session)).toBe(true);
    expect(nativeTorObservationFlag({[key]:false,networkSession:session},key,session)).toBe(false);
    expect(nativeTorObservationFlag({[key]:true,networkSession:replaced},key,session)).toBeNull();
    expect(nativeTorObservationFlag({[key]:false,reason:"network session changed"},key,session)).toBeNull();
    expect(nativeTorObservationFlag({[key]:false,reason:"transport not started"},key,session)).toBeNull();
    expect(nativeTorObservationFlag({[key]:true},key,undefined)).toBe(true);
    expect(nativeTorObservationFlag({[key]:true,networkSession:null},key,session)).toBeNull();
  }
});


it("distinguishes native socket admission refusal from a verified remote failure",()=>{
  const session="12345678-1234-1234-1234-123456789abc:3";
  for(const key of ["reachable","delivered"] as const){
    expect(nativeTorObservationFlag({[key]:false,reason:"local socket unavailable",networkSession:session},key,session)).toBeNull();
    expect(nativeTorObservationFlag({[key]:false,reason:"peer offline",networkSession:session},key,session)).toBe(false);
    expect(nativeTorObservationFlag({[key]:true,networkSession:session},key,session)).toBe(true);
  }
});

import { TorQueueSnapshotReader } from "../tor-status-policy";
it("preserves an independently verified ACK count while inbound diagnostics stall",async()=>{
  vi.useFakeTimers();
  try{
    const reader=new TorQueueSnapshotReader(100);
    let release!:(value:{count:number})=>void;
    const inbound=vi.fn(()=>new Promise<{count:number}>(resolve=>{release=resolve;}));
    const acks=vi.fn(async()=>({count:7}));
    const first=reader.read(inbound,acks);
    await vi.advanceTimersByTimeAsync(100);
    expect(await first).toEqual({inbound:null,committedAcks:7});
    expect(await reader.read(inbound,acks)).toEqual({inbound:null,committedAcks:7});
    expect(inbound).toHaveBeenCalledOnce();
    release({count:99});await vi.advanceTimersByTimeAsync(0);
    expect(await reader.read(async()=>({count:2}),acks)).toEqual({inbound:2,committedAcks:7});
    expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
});

it("rejects ready status and queue counts arriving after elapsed deadline even before timer callback",async()=>{
  let elapsed=0;
  const clock=vi.spyOn(performance,"now").mockImplementation(()=>elapsed);
  try{
    const reader=new BoundedTorStatusReader(100);
    const counts=new TorQueueSnapshotReader(100);
    const status=await reader.read(async()=>{elapsed=101;return ready;});
    expect(isTorServiceReady(status)).toBe(false);
    elapsed=0;
    const result=await counts.read(async()=>{elapsed=101;return {count:42};},async()=>({count:7}));
    expect(result.inbound).toBeNull();
    expect(result.committedAcks).toBeNull();
    elapsed=200;
    expect(await reader.read(async()=>ready)).toEqual(ready);
  }finally{clock.mockRestore();}
});
