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
