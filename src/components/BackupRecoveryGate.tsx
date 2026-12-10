import { useEffect,useRef,useState,type ReactNode } from "react";
import { useLanguage } from "@/contexts/LanguageContext";
import { importBackup,listAvailableBackups,preparePendingBackupRecovery,pendingBackupRecoveryStage } from "@/lib/backup";
import type { LocalBackupEntry } from "@/lib/backup-files";
import type { TransferRecoveryStage } from "@/lib/backup-transfer-retry";
import BootSplash from "./BootSplash";

/** Do not mount identity, Tor or auto-backup monitors during recovery. */
export default function BackupRecoveryGate({children}:{children:ReactNode}){
  const {language}=useLanguage();
  const [state,setState]=useState<"checking"|"ready"|"recovery"|"blocked">("checking");
  const [entries,setEntries]=useState<LocalBackupEntry[]>([]);
  const [selected,setSelected]=useState("");
  const [password,setPassword]=useState("");
  const [busy,setBusy]=useState(false);
  const [stage,setStage]=useState<TransferRecoveryStage|undefined>();
  const [error,setError]=useState(false);
  const flight=useRef(false);
  const copy=language==="kk"?{
    title:"Аккаунтты қалпына келтіру аяқталмаған",description:"Сол шифрланған сақтық көшірмені таңдап, құпиясөзді енгізіңіз. Қалпына келтіру аяқталғанша чаттар ашылмайды.",
    select:"Сақтық көшірмені таңдаңыз",password:"Құпиясөз",resume:"Жалғастыру",picker:"Файлды таңдау",busy:"Қалпына келтірілуде…",error:"Қалпына келтіру аяқталмады. Файл мен құпиясөзді тексеріп, қайталаңыз.",blocked:"Қалпына келтіру күйін тексеру мүмкін болмады.",retry:"Қайталау"
  }:language==="en"?{
    title:"Account recovery is incomplete",description:"Choose the same encrypted backup and enter its password. Chats remain closed until recovery finishes.",
    select:"Choose backup",password:"Password",resume:"Continue recovery",picker:"Choose file",busy:"Recovering…",error:"Recovery is incomplete. Check the file and password and try again.",blocked:"Could not verify recovery state.",retry:"Retry"
  }:{
    title:"Перенос аккаунта не завершён",description:"Выберите ту же зашифрованную резервную копию и введите пароль. Переписка будет доступна после завершения восстановления.",
    select:"Выберите копию",password:"Пароль",resume:"Продолжить восстановление",picker:"Выбрать файл",busy:"Восстановление…",error:"Не удалось завершить восстановление. Проверьте файл и пароль, затем повторите.",blocked:"Не удалось проверить состояние восстановления.",retry:"Повторить"
  };
  const stageCopy:Record<TransferRecoveryStage,string>=language==="kk"?{
    history:"1/6 · Аккаунт пен хаттар",preferences:"2/6 · Құпиялылық баптаулары",expiry:"3/6 · Мерзімі өткен хаттар",profile:"4/6 · Профиль",organization:"5/6 · Чат қалталары",complete:"6/6 · Аяқтау"
  }:language==="en"?{
    history:"1/6 · Account and history",preferences:"2/6 · Privacy settings",expiry:"3/6 · Expired messages",profile:"4/6 · Profile",organization:"5/6 · Chat folders",complete:"6/6 · Finalizing"
  }:{
    history:"1/6 · Аккаунт и переписка",preferences:"2/6 · Настройки приватности",expiry:"3/6 · Просроченные сообщения",profile:"4/6 · Профиль",organization:"5/6 · Папки чатов",complete:"6/6 · Завершение"
  };
  useEffect(()=>{
    let active=true;
    void preparePendingBackupRecovery().then(async pending=>{
      if(!active)return;
      setState(pending?"recovery":"ready");
      if(pending){
        setStage(pendingBackupRecoveryStage());
        try{const rows=await listAvailableBackups();if(active)setEntries(rows);}catch{/* picker remains available */}
      }
    }).catch(()=>{if(active)setState("blocked");});
    return ()=>{active=false;};
  },[]);
  const resume=async(source:"documents"|"picker")=>{
    if(flight.current||!password.trim()||state!=="recovery")return;
    const selection=source==="documents"?entries.find(row=>row.filename===selected):undefined;
    if(source==="documents"&&!selection)return;
    flight.current=true;setBusy(true);setError(false);
    try{
      const result=await importBackup(password,selection?.filename,{source,selection,requirePendingTransfer:true,onRecoveryStage:setStage});
      if(!result.identityChanged)throw new Error("Recovery checkpoint changed");
      window.location.reload();
    }catch{setStage(pendingBackupRecoveryStage());setError(true);}
    finally{setPassword("");flight.current=false;setBusy(false);}
  };
  if(state==="checking")return <BootSplash/>;
  if(state==="ready")return <>{children}</>;
  return <main className="min-h-[100dvh] bg-background text-foreground flex items-center justify-center p-5">
    <section className="w-full max-w-md rounded-xl border border-border p-5 space-y-4">
      <h1 className="text-lg font-semibold">{copy.title}</h1>
      {state==="blocked"?<><p role="alert">{copy.blocked}</p><button type="button" className="border rounded p-2" onClick={()=>window.location.reload()}>{copy.retry}</button></>:<>
        <p className="text-sm">{copy.description}</p>
        {stage&&<p role="status" className="text-sm text-muted-foreground">{stageCopy[stage]}</p>}
        {entries.length>0&&<select aria-label={copy.select} value={selected} disabled={busy} onChange={event=>setSelected(event.target.value)} className="w-full rounded border bg-background p-2 text-sm">
          <option value="">{copy.select}</option>{entries.map(row=><option key={row.filename} value={row.filename}>{row.filename}</option>)}
        </select>}
        <input aria-label={copy.password} type="password" autoComplete="off" value={password} disabled={busy} onChange={event=>setPassword(event.target.value)} className="w-full rounded border bg-background p-2" placeholder={copy.password}/>
        {entries.length>0&&<button type="button" disabled={busy||!selected||!password.trim()} onClick={()=>void resume("documents")} className="w-full rounded border p-2 disabled:opacity-40">{copy.resume}</button>}
        <button type="button" disabled={busy||!password.trim()} onClick={()=>void resume("picker")} className="w-full rounded border p-2 disabled:opacity-40">{copy.picker}</button>
        {busy&&<p role="status">{copy.busy}</p>}{error&&<p role="alert" className="text-sm">{copy.error}</p>}
      </>}
    </section>
  </main>;
}
