// Round Video Recorder — Telegram-style 1:1 circular video capture.
//
// Web layer uses MediaRecorder with the front camera at 1:1 aspect.
// The neon-cyan progress ring traces the edge of the circular preview during
// recording. On Android the same UI shells around CameraX (see legacy/android
// TODO stubs) for hardware-accelerated MP4 encoding.

import { motion, AnimatePresence } from "framer-motion";
import { X, Send } from "lucide-react";
import { useLayoutEffect, useRef, useState, useCallback } from "react";
import { CaptureFailure, captureFailureText, LocalCaptureSession, watchCapturePageExit } from "@/lib/local-capture-session";
import { toast } from "@/hooks/use-toast";
import { useLanguage } from "@/contexts/LanguageContext";

interface RoundVideoRecorderProps {
  open: boolean;
  onClose: () => void;
  onRecorded: (file: File, durationMs: number) => void;
  /** Max duration in ms (default 60s, matches Telegram). */
  maxDurationMs?: number;
}

const PREVIEW_SIZE = 240; // px
const RING_STROKE = 4;

const RoundVideoRecorder = ({
  open,
  onClose,
  onRecorded,
  maxDurationMs = 60_000,
}: RoundVideoRecorderProps) => {
  const { language } = useLanguage();
  const copy = language === "kk" ? {waiting:"Камера мен микрофон күтілуде…",retry:"Қайта сұрау",start:"Жазуды бастау",stop:"Тоқтату және жіберу",close:"Жабу",finishing:"Жазба аяқталуда…",format:"Бейне жазба пішіміне қолдау жоқ"} :
    language === "en" ? {waiting:"Waiting for camera and microphone…",retry:"Try again",start:"Start recording",stop:"Stop and send",close:"Close",finishing:"Finalizing recording…",format:"Unsupported recording format"} :
    {waiting:"Ожидание камеры и микрофона…",retry:"Повторить запрос",start:"Начать запись",stop:"Остановить и отправить",close:"Закрыть",finishing:"Завершение записи…",format:"Неподдерживаемый формат видеозаписи"};
  const [captureError,setCaptureError] = useState<Error | null>(null);
  const [captureAttempt,setCaptureAttempt] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);
  const sessionRef = useRef<LocalCaptureSession | null>(null);
  const rafRef = useRef<number | null>(null);
  const limitRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [recording, setRecording] = useState(false);
  const [progress, setProgress] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [ready, setReady] = useState(false);
  const [stopping, setStopping] = useState(false);
  const callbacks = useRef({ onClose, onRecorded });
  callbacks.current = { onClose, onRecorded };

  const release = useCallback(() => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    if (limitRef.current !== undefined) clearTimeout(limitRef.current);
    limitRef.current = undefined;
    const session = sessionRef.current;
    sessionRef.current = null;
    session?.cancel();
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);
  const cancel = useCallback(() => {
    release();
    callbacks.current.onClose();
  }, [release]);

  useLayoutEffect(() => {
    setReady(false); setRecording(false); setStopping(false); setElapsed(0); setProgress(0); setCaptureError(null);
    if (!open) return;
    const fail = (error: Error) => {
      if (sessionRef.current !== session) return;
      release();
      setReady(false); setRecording(false); setStopping(false); setCaptureError(error);
    };
    const session = new LocalCaptureSession(fail);
    sessionRef.current = session;
    const unwatch = watchCapturePageExit(document,window,cancel);
    if (document.hidden) cancel();
    else void (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined")
          throw new CaptureFailure("unavailable","Video recording unavailable");
        const stream = await session.acquire(() => navigator.mediaDevices.getUserMedia({
          video: { facingMode: "user", width: 480, height: 480 }, audio: true,
        }),["video","audio"]);
        if (sessionRef.current !== session || document.hidden) session.cancel();
        if (!stream || !session.active) {
          if (sessionRef.current === session) cancel();
          return;
        }
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          void videoRef.current.play().catch(() => {});
        }
        setReady(true);
      } catch (error) {
        fail(error instanceof Error ? error : new Error("Capture unavailable"));
      }
    })();
    return () => {
      unwatch();
      release();
    };
  }, [open, cancel, release, captureAttempt]);

  const stopAndSend = async () => {
    const session = sessionRef.current;
    if (!session || !session.recording || session.stopping) return;
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    if (limitRef.current !== undefined) clearTimeout(limitRef.current);
    limitRef.current = undefined;
    setStopping(true);
    const result = await session.stop();
    if (sessionRef.current !== session) return;
    const allowed = !document.hidden;
    release();
    if (result && allowed) {
      const type = result.blob.type;
      if (type.startsWith("video/")) {
        const ext = type.includes("mp4") ? "mp4" : "webm";
        const file = new File([result.blob], `round-video-${Date.now()}.${ext}`, { type });
        callbacks.current.onRecorded(file, result.durationMs);
      } else toast({ title: copy.format, variant: "destructive" });
    }
    callbacks.current.onClose();
  };
  const startRecording = () => {
    const session = sessionRef.current;
    if (!ready || !session || session.recording || session.stopping || document.hidden) return;
    const mime = ["video/mp4", "video/webm;codecs=vp9,opus", "video/webm"]
      .find(value => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported?.(value));
    if (!session.begin({ ...(mime ? { mimeType: mime } : {}), videoBitsPerSecond: 1_000_000 })) return;
    setRecording(true);
    const tick = () => {
      if (sessionRef.current !== session || !session.recording) return;
      const dt = session.elapsedMs;
      setElapsed(dt); setProgress(Math.min(1, dt / maxDurationMs));
      if (dt >= maxDurationMs) { void stopAndSend(); return; }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    limitRef.current = setTimeout(() => void stopAndSend(), maxDurationMs);
  };

  // Ring geometry
  const radius = (PREVIEW_SIZE - RING_STROKE) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - progress);
  const elapsedSec = (elapsed / 1000).toFixed(1);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          className="fixed inset-0 z-[90] bg-black flex flex-col items-center justify-center overflow-y-auto p-4"
          role="dialog"
          aria-label="Round video recorder"
        >
          <button
            type="button"
            onClick={cancel}
            className="absolute top-[max(env(safe-area-inset-top),16px)] right-4 p-2 rounded-full bg-white/5 text-white"
            aria-label={copy.close}
          >
            <X size={22} />
          </button>

          <div className="relative shrink-0" style={{ width: `min(${PREVIEW_SIZE}px, 68vw, 45vh)`, aspectRatio: "1 / 1" }}>
            <video
              ref={videoRef}
              playsInline
              muted
              className="absolute inset-0 w-full h-full object-cover rounded-full"
              style={{
                // Native-equivalent of PorterDuff DST_IN circular mask:
                // CSS clip-path on the rendered video.
                clipPath: "circle(50% at 50% 50%)",
                transform: "scaleX(-1)", // mirror like a selfie
              }}
            />
            <svg
              className="absolute inset-0 pointer-events-none"
              width="100%"
              height="100%"
              viewBox={`0 0 ${PREVIEW_SIZE} ${PREVIEW_SIZE}`}
            >
              <circle
                cx={PREVIEW_SIZE / 2}
                cy={PREVIEW_SIZE / 2}
                r={radius}
                fill="none"
                stroke="rgba(255,255,255,0.08)"
                strokeWidth={RING_STROKE}
              />
              <circle
                cx={PREVIEW_SIZE / 2}
                cy={PREVIEW_SIZE / 2}
                r={radius}
                fill="none"
                stroke="#00FFFF"
                strokeWidth={RING_STROKE}
                strokeLinecap="round"
                strokeDasharray={circumference}
                strokeDashoffset={recording ? dashOffset : circumference}
                transform={`rotate(-90 ${PREVIEW_SIZE / 2} ${PREVIEW_SIZE / 2})`}
                style={{
                  transition: "stroke-dashoffset 80ms linear",
                  filter: recording ? "drop-shadow(0 0 6px #00FFFF)" : undefined,
                }}
              />
            </svg>
          </div>

          <p className="mt-6 text-xs font-mono tabular-nums text-[#00FFFF]">
            {stopping ? copy.finishing : recording ? `${elapsedSec}s` : captureError ? "" : ready ? copy.start : copy.waiting}
          </p>

          {captureError && <div role="alert" className="mt-2 max-w-xs text-center text-sm text-white">
            <p>{captureFailureText(captureError,language)}</p>
            <button type="button" onClick={()=>setCaptureAttempt(n=>n+1)}
              className="mt-3 rounded-lg border border-[#00FFFF]/60 px-4 py-2 text-[#00FFFF]">{copy.retry}</button>
          </div>}
          <div className="mt-6 flex items-center gap-6">
            {!recording ? (
              <button
                type="button"
                onClick={startRecording}
                disabled={!ready}
                className="w-16 h-16 rounded-full bg-[#00FFFF] text-black flex items-center justify-center"
                style={{ boxShadow: "0 0 18px rgba(0,255,255,0.7)" }}
                aria-label={copy.start}
              >
                <span className="w-6 h-6 rounded-full bg-black" />
              </button>
            ) : (
              <button
                type="button"
                onClick={stopAndSend}
                disabled={stopping}
                className="w-16 h-16 rounded-full bg-[#00FFFF] text-black flex items-center justify-center"
                style={{ boxShadow: "0 0 22px rgba(0,255,255,0.9)" }}
                aria-label={copy.stop}
              >
                <Send size={24} />
              </button>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};

export default RoundVideoRecorder;
