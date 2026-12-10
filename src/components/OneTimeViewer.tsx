// One-Time View full-screen media viewer.
//
// Renders a pure-black overlay with the media. On dismiss (close button,
// Escape, or backdrop tap) the `onConsumed` callback fires so the parent
// can purge the file from local cache + database. Web equivalent of
// Android's FLAG_SECURE: we set CSS that disables long-press save / context
// menu and discourages screenshots (best-effort only — true FLAG_SECURE
// must be wired natively on Android, see legacy/android/ TODO stubs).

import { Eye, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef } from "react";
import { stopOneTimePlayback } from "@/lib/one-time-view-session";
import { useLanguage } from "@/contexts/LanguageContext";

interface OneTimeViewerProps {
  open: boolean;
  pending?: boolean;
  url: string;
  mediaType: "image" | "video" | "audio" | "file";
  onClose: () => void;

}

const OneTimeViewer = ({ open, pending = false, url, mediaType, onClose }: OneTimeViewerProps) => {
  const { language } = useLanguage();
  const copy = language === "kk" ? {title:"Бір рет көру",close:"Жабу",cancel:"Бас тарту",loading:"Қауіпсіз ашу…",hint:"Жапқаннан кейін қайта ашылмайды",wait:"Көру алдында жүктеуді тоқтатуға болады",unsupported:"Бұл тіркеме түріне қолдау жоқ"} : language === "en" ? {title:"View once",close:"Close",cancel:"Cancel",loading:"Opening securely…",hint:"Cannot be opened again after closing",wait:"You can cancel before viewing",unsupported:"Unsupported one-time media"} : {title:"Одноразовый просмотр",close:"Закрыть",cancel:"Отмена",loading:"Безопасное открытие…",hint:"После закрытия повторный просмотр невозможен",wait:"До просмотра можно отменить открытие",unsupported:"Этот тип вложения не поддерживается"};
  const dismissed = useRef(false);
  const playback=useRef<HTMLMediaElement|null>(null);
  useLayoutEffect(()=>{
    if(!open||pending)return;
    const current=playback.current;
    // React development effect replay can detach the source while keeping
    // the same live element. Restore only this still-mounted viewer source.
    if(current&&!current.getAttribute("src"))current.setAttribute("src",url);
    return ()=>{if(current)stopOneTimePlayback(current);};
  },[open,pending,url,mediaType]);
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
          aria-label={copy.title}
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
              <span className="text-xs uppercase tracking-wider font-semibold">{copy.title}</span>
            </div>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handleDismiss();
              }}
              className="p-2 rounded-full bg-white/5 text-white"
              aria-label={pending ? copy.cancel : copy.close}
            >
              <X size={20} />
            </button>
          </div>

          <div
            className="max-w-[100vw] max-h-[100vh] flex items-center justify-center p-4"
            onClick={(e) => e.stopPropagation()}
          >
            {pending ? (
              <div role="status" className="text-center text-white/80 space-y-4">
                <p>{copy.loading}</p>
                <button type="button" onClick={handleDismiss} className="rounded-lg border border-white/30 px-4 py-2">{copy.cancel}</button>
              </div>
            ) : mediaType === "image" ? (
              <img
                src={url}
                alt=""
                draggable={false}
                onError={handleDismiss}
                className="max-w-full max-h-[90vh] object-contain"
              />
            ) : mediaType === "video" ? (
              <video
                key={url}
                ref={element=>{playback.current=element;}}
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
              <audio key={url} src={url} autoPlay controls controlsList="nodownload noremoteplayback"
                ref={(element) => { playback.current=element; element?.setAttribute("disableremoteplayback", ""); }}
                onEnded={handleDismiss} onError={handleDismiss} />
            ) : (
              <div className="text-white/70 text-sm">{copy.unsupported}</div>
            )}
          </div>

          <div className="absolute bottom-0 left-0 right-0 px-4 pb-[max(env(safe-area-inset-bottom),16px)] pt-3 text-center bg-gradient-to-t from-black/80 to-transparent">
            <p className="text-[11px] text-white/50 uppercase tracking-wider">
              {pending ? copy.wait : copy.hint}
            </p>
          </div>
        </div>
      )}
    </>
  );
};

export default OneTimeViewer;
