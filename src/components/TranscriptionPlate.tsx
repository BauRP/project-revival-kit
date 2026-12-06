import { useEffect, useRef, useState } from "react";
import { Languages } from "lucide-react";
import { useLanguage } from "@/contexts/LanguageContext";
import { getCachedTranscription, cacheTranscription, subscribeTranscriptionInvalidation } from "@/lib/stt-cache";
import { offlineSpeechAvailable, transcribeLocalSpeech } from "@/lib/offline-speech";
import { STT_MAX_SECONDS, speechFailureReason, watchSpeechPageExit, type SpeechFailureReason, type SpeechStage, type OfflineSpeechLanguage } from "@/lib/offline-speech-policy";

interface Props { audioUrl: string }
export default function TranscriptionPlate({audioUrl}:Props) {
  // React must not render the previous audio's private text during the
  // render before effects run when the parent reuses a message component.
  return <SpeechPlate key={audioUrl} audioUrl={audioUrl}/>;
}
function SpeechPlate({audioUrl}:Props) {
  const {language}=useLanguage();
  const [open,setOpen]=useState(false);
  const [selected,setSelected]=useState<OfflineSpeechLanguage>(language==="kk"?"kk":language==="en"?"en":"ru");
  const [text,setText]=useState("");
  const [error,setError]=useState<SpeechFailureReason|null>(null);
  const [done,setDone]=useState(false);
  const [busy,setBusy]=useState(false);
  const [progress,setProgress]=useState(0);
  const [stage,setStage]=useState<SpeechStage>("reading");
  const [preview,setPreview]=useState("");
  const stages:Record<SpeechStage,string>=language==="kk"?{reading:"Аудионы оқу",decoding:"Аудионы дайындау",model:"Офлайн модельді дайындау",recognizing:"Сөйлеуді тану",finishing:"Мәтінді аяқтау"}:language==="en"?{reading:"Reading audio",decoding:"Preparing audio",model:"Preparing offline model",recognizing:"Recognizing speech",finishing:"Finalizing transcript"}:{reading:"Чтение аудио",decoding:"Подготовка аудио",model:"Подготовка офлайн-модели",recognizing:"Распознавание речи",finishing:"Завершение расшифровки"};
  const previewLabel=language==="kk"?"Алдын ала мәтін":language==="en"?"Transcript in progress":"Предварительный текст";
  const job=useRef<AbortController|null>(null);
  const scope=useRef(audioUrl);scope.current=audioUrl;
  const copy=language==="kk"?{title:"Офлайн мәтінге айналдыру",start:"Мәтінге айналдыру",cancel:"Тоқтату",none:"Сөз анықталмады.",error:`Аудионы өңдеу мүмкін болмады. ${STT_MAX_SECONDS/60} минутқа дейінгі жүктелген хабарламаны таңдаңыз.`,unavailable:"Офлайн модель Android қолданбасында қолжетімді.",loading:"Өңдеу"}:language==="en"?{title:"Offline transcription",start:"Transcribe",cancel:"Cancel",none:"No speech detected.",error:`Unable to process audio. Select a downloaded voice message up to ${STT_MAX_SECONDS/60} minutes.`,unavailable:"Offline speech requires the Android app.",loading:"Processing"}:{title:"Офлайн-расшифровка",start:"Распознать речь",cancel:"Отменить",none:"Речь не обнаружена.",error:`Не удалось обработать аудио. Выберите загруженное сообщение до ${STT_MAX_SECONDS/60} минут.`,unavailable:"Офлайн-распознавание доступно в приложении Android.",loading:"Обработка"};
  const errors:Record<SpeechFailureReason,string> = language==="kk" ? {
    unavailable:copy.unavailable, busy:"Басқа хабарлама өңделуде. Аяқталған соң қайталап көріңіз.",
    audio:copy.error, model:"Офлайн модельді іске қосу мүмкін болмады. Қайталап көріңіз.",
    processing:"Сөйлеуді тану аяқталмады. Қайталап көріңіз.", timeout:"Өңдеу уақыты аяқталды. Қысқарақ хабарламаны таңдаңыз.",
  } : language==="en" ? {
    unavailable:copy.unavailable, busy:"Another message is being processed. Try again when it finishes.",
    audio:copy.error, model:"Could not start the offline model. Please try again.",
    processing:"Recognition did not complete. Please try again.", timeout:"Processing timed out. Choose a shorter recording.",
  } : {
    unavailable:copy.unavailable, busy:"Обрабатывается другое сообщение. Повторите после завершения.",
    audio:copy.error, model:"Не удалось запустить офлайн-модель. Повторите попытку.",
    processing:"Распознавание не завершилось. Повторите попытку.", timeout:"Время обработки истекло. Выберите более короткую запись.",
  };
  const cancel=()=>{job.current?.abort();job.current=null;setBusy(false);setProgress(0);setError(null);setPreview("");setStage("reading");};
  useEffect(()=>{
    setText("");setError(null);setDone(false);setBusy(false);setProgress(0);setOpen(false);setPreview("");setStage("reading");
    return ()=>{job.current?.abort();job.current=null;};
  },[audioUrl]);
  useEffect(()=>{
    return watchSpeechPageExit(document,window,()=>{cancel();setText("");setDone(false);setOpen(false);});
  },[]);
  useEffect(()=>subscribeTranscriptionInvalidation(url=>{
    if(url===undefined||url===audioUrl){job.current?.abort();job.current=null;setBusy(false);setText("");setDone(false);setError(null);setOpen(false);setPreview("");setStage("reading");}
  }),[audioUrl]);
  const showCached=(lang:OfflineSpeechLanguage)=>{
    const cached=getCachedTranscription(lang+":"+audioUrl);
    setText(cached??"");setDone(cached!==null);setError(null);setProgress(0);
  };
  const run=async()=>{
    if(job.current||document.hidden||!offlineSpeechAvailable())return;
    const cacheKey=selected+":"+audioUrl;
    const cached=getCachedTranscription(cacheKey);
    if(cached!==null){setText(cached);setDone(true);setError(null);return;}
    const controller=new AbortController();job.current=controller;
    setBusy(true);setText("");setError(null);setDone(false);setProgress(0);setPreview("");setStage("reading");
    const current=()=>job.current===controller && scope.current===audioUrl && !controller.signal.aborted;
    try {
      const result=await transcribeLocalSpeech(audioUrl,selected,controller.signal,
        p=>{if(current())setProgress(p);},
        next=>{if(current())setStage(next);},
        partial=>{if(current())setPreview(partial);});
      if(!current())return;
      cacheTranscription(cacheKey,result);
      setText(result);setDone(true);
    } catch (failure) {if(current())setError(speechFailureReason(failure));}
    finally {if(job.current===controller){job.current=null;setBusy(false);setPreview("");}}
  };
  return <div className="mt-1.5 flex flex-col items-start gap-1.5 w-full">
    <button type="button" onClick={()=>{if(open){cancel();setText("");setDone(false);}else if(!document.hidden&&offlineSpeechAvailable()){showCached(selected);}setOpen(!open);}} aria-label={copy.title} title={copy.title}
      className="self-end inline-flex h-7 w-7 items-center justify-center rounded-md border border-[#00FFFF]/40 bg-black text-[#00FFFF] hover:bg-[#00FFFF]/10"><Languages size={14}/></button>
    {open&&<div role="status" className="w-full rounded-lg border border-[#00FFFF]/60 bg-black/80 px-3 py-2 text-xs leading-relaxed text-[#E6FFFF]">
      {!offlineSpeechAvailable()?copy.unavailable:<>
        <div className="flex flex-wrap gap-2 items-center">
          <select aria-label={copy.title} disabled={busy} value={selected} onChange={e=>{const next=e.target.value as OfflineSpeechLanguage;setSelected(next);showCached(next);}} className="bg-black text-[#E6FFFF] border border-[#00FFFF]/40 rounded p-1">
            <option value="ru">Русский</option><option value="kk">Қазақша</option><option value="en">English</option>
          </select>
          <button type="button" onClick={()=>busy?cancel():void run()} className="border border-[#00FFFF]/40 rounded p-1">{busy?copy.cancel:copy.start}</button>
        </div>
        {busy&&<p>{stages[stage]}{stage==="recognizing"?": "+Math.round(progress*100)+"%":""}</p>}
        {busy&&preview&&<div className="mt-1"><p className="opacity-70">{previewLabel}</p><p className="whitespace-pre-wrap break-words">{preview}</p></div>}
        {error&&<p>{errors[error]}</p>}
        {done&&<p className="whitespace-pre-wrap break-words">{text||copy.none}</p>}
      </>}
    </div>}
  </div>;
}
