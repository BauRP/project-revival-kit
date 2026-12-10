import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalCaptureSession, CAPTURE_STOP_TIMEOUT_MS } from "../local-capture-session";
class FakeRecorder {
  static last: FakeRecorder;
  state = "inactive";
  mimeType = "audio/webm";
  ondataavailable: ((event: {data: Blob}) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() { FakeRecorder.last = this; }
  start() { this.state = "recording"; }
  stop() { this.state = "inactive"; }
  chunk(size: number) { this.ondataavailable?.({data:new Blob([new Uint8Array(size)])}); }
}
function streamFixture() {
  const track = {stop:vi.fn(), addEventListener:vi.fn(), removeEventListener:vi.fn()};
  return {track, stream:{getTracks:()=>[track]} as unknown as MediaStream};
}
function capture(limit?: number) {
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  const fixture = streamFixture();
  const error = vi.fn();
  const session = new LocalCaptureSession(error,limit);
  session.attach(fixture.stream);
  expect(session.begin()).toBe(true);
  return {...fixture,error,session,rec:FakeRecorder.last};
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
describe("private camera and microphone session", () => {
  it("releases a late permission grant after cancellation", () => {
    const {stream,track} = streamFixture();
    const session = new LocalCaptureSession(vi.fn());
    session.cancel();
    expect(session.attach(stream)).toBe(false);
    expect(track.stop).toHaveBeenCalledOnce();
  });
  it("finishes exactly one explicit stop and releases all tracks", async () => {
    const {session,rec,track} = capture();
    rec.chunk(12);
    const result = session.stop();
    expect(await session.stop()).toBeNull();
    rec.chunk(4);
    rec.onstop?.();
    expect((await result)?.blob.size).toBe(16);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(session.active).toBe(false);
  });
  it("cancellation during stop discards late recorder callbacks", async () => {
    const {session,rec,track} = capture();
    rec.chunk(2);
    const result = session.stop();
    const late = rec.onstop;
    session.cancel();
    late?.();
    expect(await result).toBeNull();
    expect(track.stop).toHaveBeenCalledOnce();
  });
  it("releases a stalled stop and reports failure instead of sending partial data", async () => {
    vi.useFakeTimers();
    const {session,rec,track,error} = capture();
    rec.chunk(5);
    const result = session.stop();
    await vi.advanceTimersByTimeAsync(CAPTURE_STOP_TIMEOUT_MS);
    expect(await result).toBeNull();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledOnce();
  });
  it("discards oversized recordings and unexpected stops", () => {
    const first = capture(10);
    first.rec.chunk(8); first.rec.chunk(3);
    expect(first.session.active).toBe(false);
    expect(first.track.stop).toHaveBeenCalledOnce();
    expect(first.error).toHaveBeenCalledOnce();
    const second = capture();
    second.rec.onstop?.();
    expect(second.session.active).toBe(false);
    expect(second.error).toHaveBeenCalledOnce();
  });
});

import { watchCapturePageExit } from "../local-capture-session";
it("releases permission wait on cancel and stops an eventual Android grant",async()=>{
  const session=new LocalCaptureSession(vi.fn());
  const {stream,track}=streamFixture();
  let complete!:(stream:MediaStream)=>void;
  const pending=session.acquire(()=>new Promise(resolve=>{complete=resolve;}),["audio"]);
  await Promise.resolve();session.cancel();
  expect(await pending).toBeNull();complete(stream);
  await Promise.resolve();await Promise.resolve();await Promise.resolve();
  expect(track.stop).toHaveBeenCalledOnce();
});
it("bounds permission wait and rejects missing or already ended required tracks",async()=>{
  vi.useFakeTimers();
  const session=new LocalCaptureSession(vi.fn());
  const {stream,track}=streamFixture();
  let complete!:(stream:MediaStream)=>void;
  const work=session.acquire(()=>new Promise(resolve=>{complete=resolve;}),["audio"],100);
  const rejected=expect(work).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(100);await rejected;
  complete(stream);await vi.advanceTimersByTimeAsync(0);
  expect(track.stop).toHaveBeenCalledOnce();
  const ended={...track,stop:vi.fn(),kind:"audio",readyState:"ended"};
  await expect(session.acquire(async()=>({getTracks:()=>[ended]} as unknown as MediaStream),["audio"])).rejects.toThrow("unavailable");
  expect(ended.stop).toHaveBeenCalledOnce();
  const live={...ended,stop:vi.fn(),readyState:"live"};
  const ready={getTracks:()=>[live]} as unknown as MediaStream;
  expect(await session.acquire(async()=>ready,["audio"])).toBe(ready);
  session.cancel();expect(live.stop).toHaveBeenCalledOnce();expect(vi.getTimerCount()).toBe(0);
});
it("cancels capture on pagehide even when visible and removes lifecycle hooks",()=>{
  const doc=Object.assign(new EventTarget(),{hidden:false}),page=new EventTarget(),cancel=vi.fn();
  const stop=watchCapturePageExit(doc,page,cancel);
  doc.dispatchEvent(new Event("visibilitychange"));expect(cancel).not.toHaveBeenCalled();
  page.dispatchEvent(new Event("pagehide"));doc.hidden=true;doc.dispatchEvent(new Event("visibilitychange"));
  expect(cancel).toHaveBeenCalledTimes(2);stop();page.dispatchEvent(new Event("pagehide"));expect(cancel).toHaveBeenCalledTimes(2);
});

import { CaptureFailure, captureFailureReason, captureFailureText } from "../local-capture-session";
it("distinguishes permission denial, busy devices, absence, timeout and recording failure",()=>{
  expect(captureFailureReason(new DOMException("private path","NotAllowedError"))).toBe("denied");
  expect(captureFailureReason(new DOMException("device","NotReadableError"))).toBe("busy");
  expect(captureFailureReason(new DOMException("device","NotFoundError"))).toBe("unavailable");
  expect(captureFailureReason(new CaptureFailure("timeout","internal"))).toBe("timeout");
  expect(captureFailureText(new DOMException("private path","NotAllowedError"),"en")).not.toContain("private path");
  expect(captureFailureReason(Error("unexpected"))).toBe("recording");
});
it("rejects revoked required tracks before recording or finalizing even if ended event was missed",async()=>{
  vi.stubGlobal("MediaRecorder",FakeRecorder);
  const track={kind:"audio",readyState:"live",stop:vi.fn(),addEventListener:vi.fn(),removeEventListener:vi.fn()};
  const stream={getTracks:()=>[track]} as unknown as MediaStream;
  const error=vi.fn();
  const first=new LocalCaptureSession(error);
  await first.acquire(async()=>stream,["audio"]);track.readyState="ended";
  expect(first.begin()).toBe(false);expect(error.mock.calls[0][0]).toMatchObject({reason:"disconnected"});
  track.readyState="live";
  const second=new LocalCaptureSession(error);
  await second.acquire(async()=>stream,["audio"]);expect(second.begin()).toBe(true);
  FakeRecorder.last.chunk(8);track.readyState="ended";
  expect(await second.stop()).toBeNull();expect(error).toHaveBeenCalledTimes(2);
  expect(track.stop).toHaveBeenCalledTimes(2);
});

import { CAPTURE_MUTE_GRACE_MS } from "../local-capture-session";
it("recovers transient capture mute but cancels sustained device interruption",async()=>{
  vi.useFakeTimers();vi.stubGlobal("MediaRecorder",FakeRecorder);
  const track=Object.assign(new EventTarget(),{kind:"audio",readyState:"live",enabled:true,muted:false,stop:vi.fn()});
  const stream={getTracks:()=>[track]} as unknown as MediaStream;
  const failure=vi.fn(),session=new LocalCaptureSession(failure);
  await session.acquire(async()=>stream,["audio"]);expect(session.begin()).toBe(true);
  track.muted=true;track.dispatchEvent(new Event("mute"));
  await vi.advanceTimersByTimeAsync(CAPTURE_MUTE_GRACE_MS-1);
  track.muted=false;track.dispatchEvent(new Event("unmute"));
  await vi.advanceTimersByTimeAsync(1);expect(session.active).toBe(true);
  track.muted=true;track.dispatchEvent(new Event("mute"));
  await vi.advanceTimersByTimeAsync(CAPTURE_MUTE_GRACE_MS);
  expect(session.active).toBe(false);expect(track.stop).toHaveBeenCalledOnce();
  expect(failure).toHaveBeenCalledWith(expect.objectContaining({reason:"disconnected"}));
  expect(vi.getTimerCount()).toBe(0);
});
it("does not publish a recording if the required track is muted during finalization",async()=>{
  vi.stubGlobal("MediaRecorder",FakeRecorder);
  const track=Object.assign(new EventTarget(),{kind:"audio",readyState:"live",enabled:true,muted:false,stop:vi.fn()});
  const failure=vi.fn(),session=new LocalCaptureSession(failure);
  await session.acquire(async()=>({getTracks:()=>[track]} as unknown as MediaStream),["audio"]);
  expect(session.begin()).toBe(true);FakeRecorder.last.chunk(8);
  const result=session.stop();track.muted=true;FakeRecorder.last.onstop?.();
  expect(await result).toBeNull();expect(failure).toHaveBeenCalledOnce();expect(track.stop).toHaveBeenCalledOnce();
});


it("detects silently disabled required tracks during capture and permits a brief recovery",async()=>{
  vi.useFakeTimers();vi.stubGlobal("MediaRecorder",FakeRecorder);
  const track=Object.assign(new EventTarget(),{kind:"audio",readyState:"live",enabled:true,muted:false,stop:vi.fn()});
  const failure=vi.fn(),session=new LocalCaptureSession(failure);
  await session.acquire(async()=>({getTracks:()=>[track]} as unknown as MediaStream),["audio"]);
  expect(session.begin()).toBe(true);
  track.enabled=false;FakeRecorder.last.chunk(4);
  await vi.advanceTimersByTimeAsync(CAPTURE_MUTE_GRACE_MS-1);
  track.enabled=true;FakeRecorder.last.chunk(4);
  await vi.advanceTimersByTimeAsync(1);expect(session.active).toBe(true);
  track.enabled=false;FakeRecorder.last.chunk(4);
  await vi.advanceTimersByTimeAsync(CAPTURE_MUTE_GRACE_MS);
  expect(session.active).toBe(false);expect(track.stop).toHaveBeenCalledOnce();
  expect(failure).toHaveBeenCalledWith(expect.objectContaining({reason:"disconnected"}));
});


import { CAPTURE_DEVICE_WATCH_MS } from "../local-capture-session";
it("detects silent camera loss even when no recorder chunks or track events arrive",async()=>{
  vi.useFakeTimers();vi.stubGlobal("MediaRecorder",FakeRecorder);
  const track=Object.assign(new EventTarget(),{kind:"video",readyState:"live",enabled:true,muted:false,stop:vi.fn()});
  const session=new LocalCaptureSession(vi.fn());
  await session.acquire(async()=>({getTracks:()=>[track]} as unknown as MediaStream),["video"]);
  expect(session.begin()).toBe(true);
  track.readyState="ended";
  await vi.advanceTimersByTimeAsync(CAPTURE_DEVICE_WATCH_MS+CAPTURE_MUTE_GRACE_MS);
  expect(session.active).toBe(false);expect(track.stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it("serializes microphone and round-video permission ownership and releases on cancellation",async()=>{
  const first=new LocalCaptureSession(vi.fn()),second=new LocalCaptureSession(vi.fn());
  const track=Object.assign(new EventTarget(),{kind:"audio",readyState:"live",enabled:true,muted:false,stop:vi.fn()});
  const stream={getTracks:()=>[track]} as unknown as MediaStream;
  let grant!:(value:MediaStream)=>void;
  const waiting=first.acquire(()=>new Promise(resolve=>{grant=resolve;}),["audio"]);
  await Promise.resolve();
  const request=vi.fn(async()=>stream);
  await expect(second.acquire(request,["audio"])).rejects.toMatchObject({reason:"busy"});
  expect(request).not.toHaveBeenCalled();
  first.cancel();expect(await waiting).toBeNull();
  grant(stream);await Promise.resolve();await Promise.resolve();await Promise.resolve();
  expect(track.stop).toHaveBeenCalledOnce();
  const freshTrack=Object.assign(new EventTarget(),{kind:"audio",readyState:"live",stop:vi.fn()});
  const fresh={getTracks:()=>[freshTrack]} as unknown as MediaStream;
  try{expect(await second.acquire(async()=>fresh,["audio"])).toBe(fresh);}
  finally{second.cancel();}
  expect(freshTrack.stop).toHaveBeenCalledOnce();
});
