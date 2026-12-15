import { AnimatePresence, motion } from "framer-motion";
import { Clock, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { listChatSchedules, cancelChatSchedule, subscribeScheduledChanges, retryChatSchedule, cancelChatSchedulePage, retryChatSchedulePage, getScheduledRecipientState } from "@/lib/outbox";
import type { ScheduledDisplayEntry, ScheduledDisplayState, ScheduledRecipientState } from "@/lib/scheduled-policy";
import { useLanguage } from "@/contexts/LanguageContext";
import { subscribePrivacyChanges } from "@/lib/privacy-change-signal";

interface ScheduleSheetProps {
  open: boolean;
  chatId: string;
  canCreate: boolean;
  onClose: () => void;
  onConfirm: (epochMs: number) => Promise<void> | void;
}

const presets = [
  { label: "+5 min", ms: 5 * 60_000 },
  { label: "+30 min", ms: 30 * 60_000 },
  { label: "+1 hour", ms: 60 * 60_000 },
  { label: "Tomorrow 9:00", ms: -1 }, // computed
];

const tomorrowAt9 = () => {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d.getTime();
};

const ScheduleSheet = ({ open, chatId, canCreate, onClose, onConfirm }: ScheduleSheetProps) => {
  const { language } = useLanguage();
  const copy = language === "ru" ? { title:"Отложенные сообщения", empty:"Нет запланированных сообщений", cancel:"Отменить", refresh:"Обновить", pending:"Загрузка…", error:"Не удалось прочитать расписание", gone:"Сообщение уже отправлено или изменено", failed:"Не удалось отменить", prev:"Назад", next:"Далее", silent:"Без звука" } : language === "kk" ? { title:"Жоспарланған хабарламалар", empty:"Жоспарланған хабарламалар жоқ", cancel:"Бас тарту", refresh:"Жаңарту", pending:"Жүктелуде…", error:"Жоспарды оқу мүмкін болмады", gone:"Хабарлама жіберілген немесе өзгертілген", failed:"Бас тарту мүмкін болмады", prev:"Артқа", next:"Келесі", silent:"Дыбыссыз" } : { title:"Scheduled messages", empty:"No scheduled messages", cancel:"Cancel", refresh:"Refresh", pending:"Loading…", error:"Unable to read schedules", gone:"Message already sent or changed", failed:"Unable to cancel", prev:"Previous", next:"Next", silent:"Silent" };
  const [page, setPage] = useState(0);
  const [revision, refresh] = useState(0);
  const [entries, setEntries] = useState<ScheduledDisplayEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [recipientState,setRecipientState]=useState<ScheduledRecipientState>("unknown");
  const recipientCopy=language==="ru"?{paused:"Отправка приостановлена настройками приватности получателя. Отменить сообщения можно.",unknown:"Не удалось подтвердить доступность получателя. Повтор недоступен."}:language==="kk"?{paused:"Алушының құпиялық шектеулері жіберуді тоқтатты. Хабарламалардан бас тартуға болады.",unknown:"Алушының қолжетімділігі расталмады. Қайталау қолжетімсіз."}:{paused:"Sending is paused by recipient privacy restrictions. You can still cancel schedules.",unknown:"Recipient availability could not be verified. Retry is unavailable."};
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const retryCopy = language === "ru" ? { button:"Повторить раньше", unavailable:"Повтор сейчас недоступен.", failed:"Не удалось ускорить повтор." }
    : language === "kk" ? { button:"Ертерек қайталау", unavailable:"Қазір қайталау қолжетімсіз.", failed:"Қайталауды жеделдету мүмкін болмады." }
    : { button:"Retry sooner", unavailable:"Retry is not available now.", failed:"Unable to accelerate retry." };
  const cancelBusy = useRef(false);
  const [batchAction,setBatchAction]=useState<"cancel"|"retry"|null>(null);
  const batchBusy=batchAction!==null;
  const [batchResult,setBatchResult]=useState<{kind:"cancel"|"retry";changed:number;unavailable:number;failed:number;skipped:number}|null>(null);
  const batchEpoch=useRef(0);
  useEffect(()=>{
    setBatchResult(null);
    setPage(0);
    return ()=>{batchEpoch.current++;};
  },[open,chatId]);
  const bulkCopy=language==="ru"?{action:"Отменить сообщения на странице",confirm:"Отменить все показанные отложенные сообщения? Уже переданные сообщения отозвать нельзя.",busy:"Отмена сообщений…",cancelled:"Отменено",unavailable:"Уже переданы или изменены",failed:"Ошибки",skipped:"Пропущено"}:language==="kk"?{action:"Беттегі хабарламалардан бас тарту",confirm:"Көрсетілген жоспарланған хабарламалардан бас тартасыз ба? Жіберілген хабарламаларды кері қайтару мүмкін емес.",busy:"Бас тартылуда…",cancelled:"Бас тартылды",unavailable:"Жіберілген немесе өзгерген",failed:"Қателер",skipped:"Өткізілген"}:{action:"Cancel schedules on this page",confirm:"Cancel all displayed schedules? Already handed-off messages cannot be recalled.",busy:"Cancelling schedules…",cancelled:"Cancelled",unavailable:"Handed off or changed",failed:"Failed",skipped:"Skipped"};
  const bulkRetryCopy=language==="ru"?{action:"Повторить доступные на странице",confirm:"Ускорить повтор для выбранных отложенных сообщений? Исходное время и ограничения сохраняются.",busy:"Обновляем время повтора…",retried:"Повтор ускорен",unavailable:"Повтор недоступен"}:language==="kk"?{action:"Беттегі қолжетімділерді қайталау",confirm:"Таңдалған хабарламаларды ертерек қайталау керек пе? Бастапқы уақыт пен шектеулер сақталады.",busy:"Қайталау уақыты жаңартылуда…",retried:"Қайталау жеделдетілді",unavailable:"Қайталау қолжетімсіз"}:{action:"Retry eligible messages on this page",confirm:"Accelerate retry for the selected schedules? Original time and restrictions are preserved.",busy:"Updating retry times…",retried:"Retry accelerated",unavailable:"Retry unavailable"};
  const scope = useRef({ open, chatId });
  scope.current = { open, chatId };
  const statusLabels: Record<ScheduledDisplayState, string> = language === "ru"
    ? { scheduled: "Запланировано", due: "Ожидает отправки", waiting: "Ожидает следующей попытки", retry: "Повторная попытка", expired: "Срок истёк, ожидает очистки", repair: "Требуется восстановление" }
    : language === "kk"
    ? { scheduled: "Жоспарланған", due: "Жіберуді күтуде", waiting: "Келесі әрекетті күтуде", retry: "Қайталап жіберу", expired: "Мерзімі өтті, тазартуды күтуде", repair: "Қалпына келтіру қажет" }
    : { scheduled: "Scheduled", due: "Waiting to send", waiting: "Waiting for next attempt", retry: "Retry", expired: "Expired, awaiting cleanup", repair: "Recovery required" };
  const localeCopy = language === "ru" ? {
    presets: ["+5 мин", "+30 мин", "+1 час", "Завтра 9:00"], custom: "Дата и время", set: "Назначить", future: "Выберите время в будущем.", saveFailed: "Не удалось сохранить отложенную отправку.", saving: "Сохраняем зашифрованное сообщение…", close: "Закрыть",
  } : language === "kk" ? {
    presets: ["+5 мин", "+30 мин", "+1 сағ", "Ертең 9:00"], custom: "Күн мен уақыт", set: "Орнату", future: "Болашақ уақытты таңдаңыз.", saveFailed: "Жоспарланған хабарламаны сақтау мүмкін болмады.", saving: "Шифрланған хабарлама сақталуда…", close: "Жабу",
  } : {
    presets: ["+5 min", "+30 min", "+1 hour", "Tomorrow 9:00"], custom: "Custom date & time", set: "Set", future: "Choose a future time.", saveFailed: "Unable to save scheduled message.", saving: "Saving encrypted message…", close: "Close",
  };
  // Refresh once after a burst of durable queue changes. No polling while
  // this panel is closed and no plaintext message data crosses this path.
  useEffect(() => {
    if (!open) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wake = () => {
      if (timer !== undefined) return;
      timer = setTimeout(() => { timer = undefined; refresh(v => v + 1); }, 250);
    };
    const stop = subscribeScheduledChanges(wake);
    const stopPrivacy=subscribePrivacyChanges(wake);
    const tick = setInterval(wake, 60_000);
    document.addEventListener("visibilitychange", wake);
    return () => {
      stop();stopPrivacy(); clearInterval(tick);
      document.removeEventListener("visibilitychange", wake);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [open, chatId]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoading(true); setListError(null); setEntries([]);setRecipientState("unknown");
    const current = () => live && scope.current.open && scope.current.chatId === chatId;
    // Reading the recipient is only an advisory retry hint. It must never
    // block the independent list or the user's right to cancel a schedule.
    void getScheduledRecipientState(chatId).then(state => {
      if (current()) setRecipientState(state);
    }).catch(() => { if (current()) setRecipientState("unknown"); });
    void listChatSchedules(chatId,page*30).then(result => {
      if (!current()) return;
      setEntries(result.entries); setTotal(result.total);
      if (page > 0 && page * 30 >= result.total) setPage(Math.max(0, Math.ceil(result.total / 30) - 1));
    }).catch(() => { if (current()) setListError("read"); }).finally(() => { if (current()) setLoading(false); });
    return () => { live = false; };
  }, [open, chatId, page, revision]);
  const cancelEntry = async (entry: ScheduledDisplayEntry) => {
    if (cancelBusy.current || entry.chatId !== chatId) return;
    const epoch = batchEpoch.current;
    const current = () => batchEpoch.current === epoch && scope.current.open && scope.current.chatId === entry.chatId;
    cancelBusy.current = true; setCancelling(entry.id); setListError(null);
    try {
      const cancelled = await cancelChatSchedule(entry);
      if (!current()) return;
      if (!cancelled) setListError("gone");
      setEntries(old => old.filter(row => row.id !== entry.id));
      refresh(v => v + 1);
    } catch {
      if (current()) setListError("cancel");
    }
    finally { cancelBusy.current = false; setCancelling(null); }
  };
  const runPageAction = async (kind:"cancel"|"retry") => {
    if(cancelBusy.current || saveBusy.current || loading || !scope.current.open || document.hidden ||
      (kind==="retry"&&recipientState!=="available"))return;
    const selected=entries.filter(entry=>entry.chatId===chatId &&
      (kind==="cancel" || entry.canRetrySooner===true)).map(entry=>({...entry}));
    if(!selected.length || !window.confirm((kind==="cancel"?bulkCopy.confirm:bulkRetryCopy.confirm)+" ("+selected.length+")"))return;
    const epoch=batchEpoch.current;
    const active=()=>batchEpoch.current===epoch && scope.current.open &&
      scope.current.chatId===chatId && !document.hidden;
    if(!active())return;
    cancelBusy.current=true;setBatchAction(kind);setBatchResult(null);setListError(null);
    try {
      const result=kind==="cancel"
        ? await cancelChatSchedulePage(chatId,selected,active).then(({cancelled,...rest})=>({changed:cancelled,...rest}))
        : await retryChatSchedulePage(chatId,selected,active).then(({retried,...rest})=>({changed:retried,...rest}));
      if(batchEpoch.current===epoch && scope.current.open && scope.current.chatId===chatId){
        setBatchResult({kind,...result});refresh(v=>v+1);
      }
    }catch{if(active())setListError(kind==="cancel"?"cancel":"retryFailed");}
    finally{cancelBusy.current=false;setBatchAction(null);}
  };
  const retryEntry = async (entry: ScheduledDisplayEntry) => {
    if (cancelBusy.current || entry.chatId !== chatId || !entry.canRetrySooner || recipientState!=="available") return;
    const epoch = batchEpoch.current;
    const current = () => batchEpoch.current === epoch && scope.current.open && scope.current.chatId === entry.chatId;
    cancelBusy.current = true; setCancelling(entry.id); setListError(null);
    try {
      const changed = await retryChatSchedule(entry);
      if (!current()) return;
      if (!changed) setListError("retryUnavailable");
      else refresh(v => v + 1);
    } catch {
      if (current()) setListError("retryFailed");
    } finally { cancelBusy.current = false; setCancelling(null); }
  };
  const [custom, setCustom] = useState("");
  const [saving, setSaving] = useState(false);
  const saveBusy = useRef(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const fire = async (ts: number) => {
    if (saveBusy.current || saving || cancelBusy.current || !canCreate || !scope.current.open ||
        scope.current.chatId !== chatId) return;
    if (!Number.isSafeInteger(ts) || ts <= Date.now() + 1000) {
      setSaveError(localeCopy.future);
      return;
    }
    const epoch = batchEpoch.current;
    const current = () => batchEpoch.current === epoch && scope.current.open && scope.current.chatId === chatId;
    saveBusy.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      // The text must be encrypted and durably written BEFORE the sheet
      // closes and implies that a send is scheduled.
      await onConfirm(ts);
      if (current()) {
        setCustom("");
        onClose();
      }
    } catch (error) {
      if (current()) setSaveError(localeCopy.saveFailed);
    } finally {
      saveBusy.current = false;
      setSaving(false);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-40 bg-background/60 backdrop-blur-sm"
            onClick={() => { if (!saving) onClose(); }}
            aria-hidden="true"
          />
          <motion.div
            initial={{ y: 32, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 32, opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.32, 0.72, 0, 1] }}
            className="fixed left-0 right-0 z-50 px-4"
            style={{ bottom: "calc(var(--bottom-nav-offset, 60px) + 76px)" }}
            role="dialog"
            aria-label={copy.title}
          >
            <div className="mx-auto w-full max-w-2xl glass-panel neon-border rounded-2xl p-4 space-y-3 max-h-[60vh] overflow-y-auto">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-foreground">
                  <Clock size={18} className="text-primary" />
                  <span className="text-sm font-semibold">{copy.title}</span>
                </div>
                <button onClick={onClose} disabled={saving} className="p-1 text-muted-foreground disabled:opacity-40" aria-label={localeCopy.close}>
                  <X size={18} />
                </button>
              </div>

              <div className="space-y-2">
                <div className="flex justify-between items-center text-xs text-muted-foreground">
                  <span>{loading ? copy.pending : `${total}`}</span>
                  <button type="button" disabled={loading || !!cancelling || batchBusy} onClick={() => refresh(v => v + 1)}>{copy.refresh}</button>
                </div>
                {entries.length>0 && <button type="button" disabled={loading || !!cancelling || batchBusy || saving} onClick={()=>void runPageAction("cancel")} className="text-xs text-destructive disabled:opacity-40">{bulkCopy.action} ({entries.length})</button>}
                {!loading && entries.length>0 && recipientState!=="available" && <p role="status" className="text-xs text-muted-foreground">{recipientCopy[recipientState]}</p>}
                {recipientState==="available" && entries.some(entry=>entry.canRetrySooner===true) && <button type="button" disabled={loading || !!cancelling || batchBusy || saving} onClick={()=>void runPageAction("retry")} className="block text-xs text-primary disabled:opacity-40">{bulkRetryCopy.action} ({entries.filter(entry=>entry.canRetrySooner===true).length})</button>}
                {batchBusy && <p role="status" className="text-xs text-muted-foreground">{batchAction==="retry"?bulkRetryCopy.busy:bulkCopy.busy}</p>}
                {batchResult && <p role="status" className="text-xs text-muted-foreground">{batchResult.kind==="retry"?bulkRetryCopy.retried:bulkCopy.cancelled}: {batchResult.changed} · {batchResult.kind==="retry"?bulkRetryCopy.unavailable:bulkCopy.unavailable}: {batchResult.unavailable} · {bulkCopy.failed}: {batchResult.failed} · {bulkCopy.skipped}: {batchResult.skipped}</p>}
                {listError && <p role="alert" className="text-xs text-destructive">{listError === "read" ? copy.error : listError === "gone" ? copy.gone : listError === "retryUnavailable" ? retryCopy.unavailable : listError === "retryFailed" ? retryCopy.failed : copy.failed}</p>}
                {!loading && !listError && !entries.length && <p className="text-xs text-muted-foreground">{copy.empty}</p>}
                {entries.map(entry => <div key={entry.id} className="flex items-center justify-between gap-2 text-xs rounded-lg bg-secondary/50 p-2">
                  <span className="min-w-0 break-words"><span className="block font-medium">{statusLabels[entry.state]}{entry.retryAt !== undefined ? ` · ${new Date(entry.retryAt).toLocaleString(language)}` : ""}</span>{new Date(entry.scheduledAt).toLocaleString(language)}{entry.silent ? ` · ${copy.silent}` : ""}{entry.deleteAt !== undefined ? ` · ${language === "ru" ? "Исчезнет" : language === "kk" ? "Жойылады" : "Expires"} ${new Date(entry.deleteAt).toLocaleString(language)}` : ""} <span className="opacity-60">#{entry.id.slice(-6)}</span></span>
                  <div className="flex shrink-0 flex-col items-end gap-2">
                    {recipientState==="available" && entry.canRetrySooner && <button type="button" className="text-primary disabled:opacity-40" disabled={!!cancelling || loading || batchBusy} onClick={() => void retryEntry(entry)}>{retryCopy.button}</button>}
                    <button type="button" className="text-destructive disabled:opacity-40" disabled={!!cancelling || loading || batchBusy} onClick={() => void cancelEntry(entry)}>{copy.cancel}</button>
                  </div>
                </div>)}
                {(page > 0 || (page + 1) * 30 < total) && <div className="flex justify-between text-xs">
                  <button type="button" disabled={page === 0 || loading || !!cancelling || batchBusy} onClick={() => setPage(v => v - 1)}>{copy.prev}</button>
                  <button type="button" disabled={(page + 1) * 30 >= total || loading || !!cancelling || batchBusy} onClick={() => setPage(v => v + 1)}>{copy.next}</button>
                </div>}
              </div>
              {canCreate && <>
              <div className="grid grid-cols-2 gap-2">
                {presets.map((p, i) => (
                  <button
                    key={p.label}
                    onClick={() => { void fire(p.ms === -1 ? tomorrowAt9() : Date.now() + p.ms); }}
                    disabled={saving || batchBusy}
                    className="px-3 py-2.5 rounded-xl bg-secondary/60 hover:bg-secondary text-sm text-foreground text-left transition-colors"
                  >
                    {localeCopy.presets[i]}
                  </button>
                ))}
              </div>

              <div className="space-y-1.5">
                <label className="text-[11px] uppercase tracking-wide text-muted-foreground">
                  {localeCopy.custom}
                </label>
                <div className="flex gap-2">
                  <input
                    type="datetime-local"
                    value={custom}
                    onChange={(e) => setCustom(e.target.value)}
                    className="glass-input flex-1 py-2 px-3 text-sm"
                  />
                  <button
                    onClick={() => {
                      if (!custom) return;
                      const ts = new Date(custom).getTime();
                      void fire(ts);
                    }}
                    disabled={!custom || saving || batchBusy}
                    className="px-3 py-2 rounded-xl bg-primary text-primary-foreground text-sm disabled:opacity-40"
                  >
                    {localeCopy.set}
                  </button>
                </div>
              </div>
              </>}
              {saveError && <p role="alert" className="text-xs text-destructive break-words">{saveError}</p>}
              {saving && <p role="status" className="text-xs text-muted-foreground">{localeCopy.saving}</p>}
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
};

export default ScheduleSheet;
