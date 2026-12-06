// Private, local MediaRecorder capture. No upload until explicit stop/send.
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { CaptureFailure, LocalCaptureSession, watchCapturePageExit } from "@/lib/local-capture-session";

export type RecorderState = "idle" | "requesting" | "recording" | "stopping";
interface UseVoiceRecorderOptions { onError?: (error: Error) => void }
interface UseVoiceRecorderReturn {
  state: RecorderState;
  durationMs: number;
  start: () => Promise<boolean>;
  stop: () => Promise<{ file: File; durationMs: number } | null>;
  cancel: () => void;
}
const pickMimeType = (): string => {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  return candidates.find(m => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported?.(m)) ?? "";
};
export function useVoiceRecorder(opts: UseVoiceRecorderOptions = {}): UseVoiceRecorderReturn {
  const [state, setState] = useState<RecorderState>("idle");
  const [durationMs, setDurationMs] = useState(0);
  const sessionRef = useRef<LocalCaptureSession | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const mounted = useRef(false);
  const errorRef = useRef(opts.onError);
  errorRef.current = opts.onError;
  const reset = useCallback(() => {
    if (timerRef.current !== undefined) clearInterval(timerRef.current);
    timerRef.current = undefined;
    if (mounted.current) { setState("idle"); setDurationMs(0); }
  }, []);
  const cancel = useCallback(() => {
    const session = sessionRef.current;
    sessionRef.current = null;
    session?.cancel();
    reset();
  }, [reset]);
  useLayoutEffect(() => {
    mounted.current = true;
    const unwatch = watchCapturePageExit(document,window,cancel);
    return () => {
      mounted.current = false;
      unwatch();
      cancel();
    };
  }, [cancel]);
  const start = useCallback(async () => {
    if (!mounted.current || sessionRef.current || document.hidden) return false;
    const session = new LocalCaptureSession(error => {
      if (sessionRef.current !== session) return;
      cancel();
      errorRef.current?.(error);
    });
    sessionRef.current = session;
    setState("requesting");
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined")
        throw new CaptureFailure("unavailable","Microphone recording unavailable");
      const stream = await session.acquire(() => navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      }),["audio"]);
      if (!mounted.current || document.hidden || sessionRef.current !== session) session.cancel();
      if (!stream || !session.active) {
        if (sessionRef.current === session) cancel();
        return false;
      }
      const mimeType = pickMimeType();
      if (!session.begin(mimeType ? { mimeType } : {})) return false;
      setState("recording");
      timerRef.current = setInterval(() => setDurationMs(session.elapsedMs), 100);
      return true;
    } catch (error) {
      if (sessionRef.current === session) {
        cancel();
        errorRef.current?.(error instanceof Error ? error : new Error("Microphone unavailable"));
      }
      return false;
    }
  }, [cancel]);
  const stop = useCallback(async () => {
    const session = sessionRef.current;
    if (!session || session.stopping) return null;
    if (!session.recording) { cancel(); return null; }
    setState("stopping");
    const result = await session.stop();
    if (sessionRef.current !== session) return null;
    const allowed = mounted.current && !document.hidden;
    cancel();
    if (!allowed || !result) return null;
    const type = result.blob.type;
    if (!type.startsWith("audio/")) {
      errorRef.current?.(new Error("Unsupported voice recording format"));
      return null;
    }
    const ext = type.includes("mp4") ? "m4a" : type.includes("ogg") ? "ogg" : "webm";
    return { file: new File([result.blob], `voice-${Date.now()}.${ext}`, { type }), durationMs: result.durationMs };
  }, [cancel]);
  return { state, durationMs, start, stop, cancel };
}
