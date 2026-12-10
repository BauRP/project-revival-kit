/** Owns exactly one permission/recording session. Late permission grants,
 * recorder callbacks and abandoned stop requests cannot publish a recording. */
export const MAX_CAPTURE_BYTES = 1024 * 1024 * 1024; // existing attachment limit
export const CAPTURE_STOP_TIMEOUT_MS = 15_000;
export const CAPTURE_PERMISSION_TIMEOUT_MS = 60_000;
export const CAPTURE_MUTE_GRACE_MS = 3_000;
export const CAPTURE_DEVICE_WATCH_MS = 1_000;
export type CaptureFailureReason = "denied" | "unavailable" | "busy" | "timeout" | "disconnected" | "limit" | "recording";
export class CaptureFailure extends Error {
  constructor(readonly reason: CaptureFailureReason, message: string) {
    super(message); this.name = "CaptureFailure";
  }
}
export function captureFailureReason(error: unknown): CaptureFailureReason {
  if (error instanceof CaptureFailure) return error.reason;
  const name = error && typeof error === "object" ? (error as {name?:unknown}).name : undefined;
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") return "denied";
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError" || name === "NotSupportedError") return "unavailable";
  if (name === "NotReadableError" || name === "TrackStartError") return "busy";
  return "recording";
}
export function captureFailureText(error: unknown, language: string): string {
  const copy: Record<CaptureFailureReason,string> = language === "kk" ? {
    denied:"Рұқсат берілмеді. Құрылғының қолданба баптауларынан рұқсатты тексеріңіз.",
    unavailable:"Қажетті камера немесе микрофон қолжетімсіз.", busy:"Камера немесе микрофон бос емес не жүйе оны аша алмады.",
    timeout:"Жазу немесе рұқсат күту уақыты аяқталды. Қайталап көріңіз.",
    disconnected:"Камера немесе микрофон ажыратылды. Жазба жіберілмеді.",
    limit:"Жазба файл өлшемінің шегінен асты. Жіберілмеді.", recording:"Жазу аяқталмады. Қайталап көріңіз.",
  } : language === "en" ? {
    denied:"Permission denied. Check the app's permissions in device settings.",
    unavailable:"The required camera or microphone is unavailable.", busy:"The camera or microphone is busy or could not be opened.",
    timeout:"Recording or permission request timed out. Try again.", disconnected:"Camera or microphone disconnected. Recording not sent.",
    limit:"Recording exceeded the file size limit. Not sent.", recording:"Recording could not be completed. Try again.",
  } : {
    denied:"Нет разрешения. Проверьте разрешения приложения в настройках устройства.",
    unavailable:"Необходимая камера или микрофон недоступны.", busy:"Камера или микрофон заняты либо система не смогла их открыть.",
    timeout:"Истекло время записи или ожидания разрешения. Повторите попытку.",
    disconnected:"Камера или микрофон отключились. Запись не отправлена.",
    limit:"Запись превысила допустимый размер файла. Не отправлена.", recording:"Не удалось завершить запись. Повторите попытку.",
  };
  return copy[captureFailureReason(error)];
}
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

// The voice and round-video controls share the microphone. A second
// control must not open its own permission request or live capture while
// the first owns the local session. This is process-local, not OS state.
let captureOwner:LocalCaptureSession|null=null;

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
  private requiredTracks: readonly ("audio"|"video")[] = [];
  private muteTimer:ReturnType<typeof setTimeout>|undefined;
  private deviceWatch:ReturnType<typeof setInterval>|undefined;
  private claimDevice():boolean{
    if(captureOwner!==null&&captureOwner!==this)return false;
    captureOwner=this;
    return true;
  }
  private releaseDevice():void{
    if(captureOwner===this)captureOwner=null;
  }
  constructor(private readonly onFailure: (error: Error) => void,
    private readonly maxBytes = MAX_CAPTURE_BYTES) {}
  get active(): boolean { return this.live; }
  get recording(): boolean { return this.recorder?.state === "recording" && !this.pending; }
  get stopping(): boolean { return this.pending !== null; }
  get elapsedMs(): number { return this.recorder ? Math.max(0, performance.now() - this.startedAt) : 0; }
  private readonly ended = () => this.fail(new CaptureFailure("disconnected","Capture device disconnected"));
  private hasRequiredTracks(stream: MediaStream, usable=false): boolean {
    return this.requiredTracks.every(kind => stream.getTracks().some(track =>
      track.kind===kind && track.readyState==="live" && (!usable || (track.muted!==true && track.enabled!==false))));
  }
  // Android's privacy switches and device interruptions can mute a track
  // without ending it. Allow a short transient interruption, never send a
  // recording while its required capture device is unavailable.
  private readonly trackAvailabilityChanged=()=>{
    if(!this.live || !this.stream)return;
    if(this.hasRequiredTracks(this.stream,true)){
      if(this.muteTimer!==undefined)clearTimeout(this.muteTimer);
      this.muteTimer=undefined;
      return;
    }
    if(this.muteTimer===undefined)this.muteTimer=setTimeout(()=>{
      this.muteTimer=undefined;
      if(this.live && this.stream && !this.hasRequiredTracks(this.stream,true))
        this.fail(new CaptureFailure("disconnected","Capture device unavailable"));
    },CAPTURE_MUTE_GRACE_MS);
  };
  /** Bound the UI wait, not the OS permission dialog itself. A late grant
   * is stopped even after the session is cancelled or a new one starts. */
  acquire(request: () => Promise<MediaStream>, required: readonly ("audio"|"video")[],
    timeoutMs = CAPTURE_PERMISSION_TIMEOUT_MS): Promise<MediaStream|null> {
    if (!this.live || this.stream || this.cancelPermission) return Promise.resolve(null);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000)
      return Promise.reject(new Error("Invalid capture permission timeout"));
    if(!this.claimDevice())return Promise.reject(new CaptureFailure("busy","Another capture session is active"));
    return new Promise((resolve,reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      const finish = (stream: MediaStream|null, error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.cancelPermission === cancel) this.cancelPermission = null;
        if(!stream&&!this.stream)this.releaseDevice();
        if (error !== undefined) reject(error);
        else resolve(stream);
      };
      const cancel = () => finish(null);
      this.cancelPermission = cancel;
      timer = setTimeout(()=>finish(null,new CaptureFailure("timeout","Capture permission request timed out")),timeoutMs);
      void Promise.resolve().then(() => settled ? null : request()).then(stream => {
        if (!stream) return;
        if (settled || !this.live) { stopCaptureTracks(stream); return; }
        try {
          this.requiredTracks = [...required];
          if (!this.hasRequiredTracks(stream)) {
            stopCaptureTracks(stream);
            finish(null,new CaptureFailure("unavailable","Required capture device is unavailable"));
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
    if (!this.live || this.stream || !this.claimDevice()) { stopCaptureTracks(stream); return false; }
    this.stream = stream;
    for (const track of stream.getTracks()){
      track.addEventListener("ended",this.ended);
      track.addEventListener("mute",this.trackAvailabilityChanged);
      track.addEventListener("unmute",this.trackAvailabilityChanged);
    }
    this.trackAvailabilityChanged();
    // A disconnected device may stop producing recorder chunks AND omit
    // track events. Observe availability during preview and live recording
    // as well; no additional permission or capture is requested.
    if(this.requiredTracks.length)
      this.deviceWatch=setInterval(this.trackAvailabilityChanged,CAPTURE_DEVICE_WATCH_MS);
    return true;
  }
  begin(options: MediaRecorderOptions = {}): boolean {
    if (!this.live || !this.stream || this.recorder) return false;
    if (!this.hasRequiredTracks(this.stream,true)) {
      this.fail(new CaptureFailure("disconnected","Capture device disconnected")); return false;
    }
    try {
      const recorder = new MediaRecorder(this.stream, options);
      this.recorder = recorder;
      recorder.ondataavailable = event => {
        if (!this.live || this.recorder !== recorder) return;
        // Some Android/WebView device changes omit mute/ended events.
        // Each recorder chunk is an independent availability observation.
        this.trackAvailabilityChanged();
        if (!this.live || !event.data?.size) return;
        if (event.data.size > this.maxBytes - this.bytes) {
          this.fail(new CaptureFailure("limit","Recording exceeds the attachment size limit"));
          return;
        }
        this.bytes += event.data.size;
        this.chunks.push(event.data);
      };
      recorder.onerror = () => this.fail(new Error("Recording failed"));
      recorder.onstop = () => {
        if (!this.live || this.recorder !== recorder) return;
        if (!this.pending) { this.fail(new Error("Recording stopped unexpectedly")); return; }
        if(!this.stream || !this.hasRequiredTracks(this.stream,true)){
          this.fail(new CaptureFailure("disconnected","Capture device disconnected"));return;
        }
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
    if (!this.stream || !this.hasRequiredTracks(this.stream,true)) {
      this.fail(new CaptureFailure("disconnected","Capture device disconnected")); return Promise.resolve(null);
    }
    const recorder = this.recorder;
    this.stoppedAt = performance.now();
    return new Promise(resolve => {
      this.pending = resolve;
      this.timer = setTimeout(() => this.fail(new CaptureFailure("timeout","Recording finalization timed out")), CAPTURE_STOP_TIMEOUT_MS);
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
    if(this.muteTimer!==undefined)clearTimeout(this.muteTimer);
    this.muteTimer=undefined;
    if(this.deviceWatch!==undefined)clearInterval(this.deviceWatch);
    this.deviceWatch=undefined;
    const recorder = this.recorder;
    this.recorder = null;
    if (recorder) {
      recorder.ondataavailable = null; recorder.onstop = null; recorder.onerror = null;
      try { if (recorder.state !== "inactive") recorder.stop(); } catch { /* release tracks below */ }
    }
    const stream = this.stream;
    this.stream = null;
    if (stream) {
      for (const track of stream.getTracks()){
        track.removeEventListener("ended",this.ended);
        track.removeEventListener("mute",this.trackAvailabilityChanged);
        track.removeEventListener("unmute",this.trackAvailabilityChanged);
      }
      stopCaptureTracks(stream);
    }
    this.chunks = [];
    this.bytes = 0;
    this.releaseDevice();
    const resolve = this.pending;
    this.pending = null;
    resolve?.(result);
  }
}
