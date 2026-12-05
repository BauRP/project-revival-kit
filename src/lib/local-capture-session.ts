/** Owns exactly one permission/recording session. Late permission grants,
 * recorder callbacks and abandoned stop requests cannot publish a recording. */
export const MAX_CAPTURE_BYTES = 1024 * 1024 * 1024; // existing attachment limit
export const CAPTURE_STOP_TIMEOUT_MS = 15_000;
export const CAPTURE_PERMISSION_TIMEOUT_MS = 60_000;
export function stopCaptureTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    try { track.stop(); } catch { /* still release other tracks */ }
  }
}

/** Page suspension can occur without a visibilitychange event. */
export function watchCapturePageExit(doc: EventTarget & {readonly hidden:boolean}, page: EventTarget,
  cancel: () => void): () => void {
  const hidden = () => { if (doc.hidden) cancel(); };
  doc.addEventListener("visibilitychange",hidden);
  page.addEventListener("pagehide",cancel);
  return () => {
    doc.removeEventListener("visibilitychange",hidden);
    page.removeEventListener("pagehide",cancel);
  };
}
export interface CapturedMedia { blob: Blob; durationMs: number }

export class LocalCaptureSession {
  private live = true;
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private bytes = 0;
  private startedAt = 0;
  private stoppedAt = 0;
  private pending: ((result: CapturedMedia | null) => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private cancelPermission: (() => void) | null = null;
  constructor(private readonly onFailure: (error: Error) => void,
    private readonly maxBytes = MAX_CAPTURE_BYTES) {}
  get active(): boolean { return this.live; }
  get recording(): boolean { return this.recorder?.state === "recording" && !this.pending; }
  get stopping(): boolean { return this.pending !== null; }
  get elapsedMs(): number { return this.recorder ? Math.max(0, performance.now() - this.startedAt) : 0; }
  private readonly ended = () => this.fail(new Error("Capture device disconnected"));
  /** Bound the UI wait, not the OS permission dialog itself. A late grant
   * is stopped even after the session is cancelled or a new one starts. */
  acquire(request: () => Promise<MediaStream>, required: readonly ("audio"|"video")[],
    timeoutMs = CAPTURE_PERMISSION_TIMEOUT_MS): Promise<MediaStream|null> {
    if (!this.live || this.stream || this.cancelPermission) return Promise.resolve(null);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000)
      return Promise.reject(new Error("Invalid capture permission timeout"));
    return new Promise((resolve,reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      const finish = (stream: MediaStream|null, error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.cancelPermission === cancel) this.cancelPermission = null;
        if (error !== undefined) reject(error);
        else resolve(stream);
      };
      const cancel = () => finish(null);
      this.cancelPermission = cancel;
      timer = setTimeout(()=>finish(null,new Error("Capture permission request timed out")),timeoutMs);
      void Promise.resolve().then(() => settled ? null : request()).then(stream => {
        if (!stream) return;
        if (settled || !this.live) { stopCaptureTracks(stream); return; }
        try {
          const tracks = stream.getTracks();
          if (!required.every(kind => tracks.some(track => track.kind === kind && track.readyState === "live"))) {
            stopCaptureTracks(stream);
            finish(null,new Error("Required capture device is unavailable"));
            return;
          }
          finish(this.attach(stream) ? stream : null);
        } catch (error) {
          stopCaptureTracks(stream);
          finish(null,error);
        }
      },error=>finish(null,error ?? new Error("Capture permission unavailable")));
    });
  }
  attach(stream: MediaStream): boolean {
    if (!this.live || this.stream) { stopCaptureTracks(stream); return false; }
    this.stream = stream;
    for (const track of stream.getTracks()) track.addEventListener("ended", this.ended);
    return true;
  }
  begin(options: MediaRecorderOptions = {}): boolean {
    if (!this.live || !this.stream || this.recorder) return false;
    try {
      const recorder = new MediaRecorder(this.stream, options);
      this.recorder = recorder;
      recorder.ondataavailable = event => {
        if (!this.live || this.recorder !== recorder || !event.data?.size) return;
        if (event.data.size > this.maxBytes - this.bytes) {
          this.fail(new Error("Recording exceeds the attachment size limit"));
          return;
        }
        this.bytes += event.data.size;
        this.chunks.push(event.data);
      };
      recorder.onerror = () => this.fail(new Error("Recording failed"));
      recorder.onstop = () => {
        if (!this.live || this.recorder !== recorder) return;
        if (!this.pending) { this.fail(new Error("Recording stopped unexpectedly")); return; }
        if (!this.bytes) { this.fail(new Error("Recording contains no audio or video")); return; }
        try {
          const type = recorder.mimeType || this.chunks[0]?.type;
          if (!type) throw new Error("Recording format unavailable");
          const blob = new Blob(this.chunks, { type });
          this.finish({ blob, durationMs: Math.round(Math.max(0, this.stoppedAt - this.startedAt)) });
        } catch (error) { this.fail(error instanceof Error ? error : new Error("Recording could not be finalized")); }
      };
      this.startedAt = performance.now();
      recorder.start(250);
      return true;
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error("Recorder unavailable"));
      return false;
    }
  }
  stop(): Promise<CapturedMedia | null> {
    if (!this.live || !this.recorder || this.pending || this.recorder.state !== "recording")
      return Promise.resolve(null);
    const recorder = this.recorder;
    this.stoppedAt = performance.now();
    return new Promise(resolve => {
      this.pending = resolve;
      this.timer = setTimeout(() => this.fail(new Error("Recording finalization timed out")), CAPTURE_STOP_TIMEOUT_MS);
      try { recorder.stop(); }
      catch { this.fail(new Error("Unable to stop recording")); }
    });
  }
  cancel(): void { this.finish(null); }
  private fail(error: Error): void {
    if (!this.live) return;
    this.finish(null);
    this.onFailure(error);
  }
  private finish(result: CapturedMedia | null): void {
    if (!this.live) return;
    this.live = false;
    this.cancelPermission?.();
    this.cancelPermission = null;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    const recorder = this.recorder;
    this.recorder = null;
    if (recorder) {
      recorder.ondataavailable = null; recorder.onstop = null; recorder.onerror = null;
      try { if (recorder.state !== "inactive") recorder.stop(); } catch { /* release tracks below */ }
    }
    const stream = this.stream;
    this.stream = null;
    if (stream) {
      for (const track of stream.getTracks()) track.removeEventListener("ended", this.ended);
      stopCaptureTracks(stream);
    }
    this.chunks = [];
    this.bytes = 0;
    const resolve = this.pending;
    this.pending = null;
    resolve?.(result);
  }
}
