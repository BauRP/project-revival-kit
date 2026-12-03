// One-Time View full-screen media viewer.
//
// Renders a pure-black overlay with the media. On dismiss (close button,
// Escape, or backdrop tap) the `onConsumed` callback fires so the parent
// can purge the file from local cache + database. Web equivalent of
// Android's FLAG_SECURE: we set CSS that disables long-press save / context
// menu and discourages screenshots (best-effort only — true FLAG_SECURE
// must be wired natively on Android, see legacy/android/ TODO stubs).

import { Eye, X } from "lucide-react";
import { useEffect, useRef } from "react";

interface OneTimeViewerProps {
  open: boolean;
  url: string;
  mediaType: "image" | "video" | "audio" | "file";
  onClose: () => void;

}

const OneTimeViewer = ({ open, url, mediaType, onClose }: OneTimeViewerProps) => {
  const dismissed = useRef(false);
  useEffect(() => {
    if (open) dismissed.current = false;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") handleDismiss();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const handleDismiss = () => {
    if (!open || dismissed.current) return;
    dismissed.current = true;
    // The parent already burned the attachment atomically before opening.
    onClose();
  };

  return (
    <>
      {open && (
        <div
          className="fixed inset-0 z-[100] bg-black flex items-center justify-center overflow-hidden"
          onClick={handleDismiss}
          role="dialog"
          aria-label="One-time view media"
          style={{
            // Best-effort screenshot deterrent (true FLAG_SECURE is native).
            WebkitUserSelect: "none",
            userSelect: "none",
            WebkitTouchCallout: "none",
          }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="absolute top-0 left-0 right-0 px-4 pt-[max(env(safe-area-inset-top),16px)] pb-3 flex items-center justify-between bg-gradient-to-b from-black/80 to-transparent">
            <div className="flex items-center gap-2 text-[#00FFFF]">
              <Eye size={18} />
              <span className="text-xs uppercase tracking-wider font-semibold">View once</span>
            </div>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handleDismiss();
              }}
              className="p-2 rounded-full bg-white/5 text-white"
              aria-label="Close"
            >
              <X size={20} />
            </button>
          </div>

          <div
            className="max-w-[100vw] max-h-[100vh] flex items-center justify-center p-4"
            onClick={(e) => e.stopPropagation()}
          >
            {mediaType === "image" ? (
              <img
                src={url}
                alt=""
                draggable={false}
                onError={handleDismiss}
                className="max-w-full max-h-[90vh] object-contain"
              />
            ) : mediaType === "video" ? (
              <video
                src={url}
                autoPlay
                playsInline
                controls
                controlsList="nodownload noremoteplayback"
                disablePictureInPicture
                disableRemotePlayback
                className="max-w-full max-h-[90vh]"
                onEnded={handleDismiss}
                onError={handleDismiss}
              />
            ) : mediaType === "audio" ? (
              <audio src={url} autoPlay controls controlsList="nodownload noremoteplayback"
                ref={(element) => { element?.setAttribute("disableremoteplayback", ""); }}
                onEnded={handleDismiss} onError={handleDismiss} />
            ) : (
              <div className="text-white/70 text-sm">Unsupported one-time media</div>
            )}
          </div>

          <div className="absolute bottom-0 left-0 right-0 px-4 pb-[max(env(safe-area-inset-bottom),16px)] pt-3 text-center bg-gradient-to-t from-black/80 to-transparent">
            <p className="text-[11px] text-white/50 uppercase tracking-wider">
              Tap anywhere to close — media will be deleted
            </p>
          </div>
        </div>
      )}
    </>
  );
};

export default OneTimeViewer;
