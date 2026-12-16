/** Pure, offline-only notification delivery policy. */
export interface NotificationPolicyInput {
  enabled: boolean;
  mutedUntil?: number | null;
  blocked?: boolean;
  silent?: boolean;
  expiresAt?: number;
  /** Process-local retention bound from the initial authenticated event.
   * Never persisted, sent over the wire or used to extend wall expiry. */
  elapsedExpiresAt?: number;
}
export function shouldNotifyChat(input: NotificationPolicyInput, now: number = Date.now()): boolean {
  if (input.enabled !== true || !Number.isSafeInteger(now) || now < 0) return false;
  // Corrupted persisted preferences must not silently unmute a private chat.
  // Only absence (undefined) is the legacy default; malformed values fail closed.
  if (input.expiresAt !== undefined &&
      (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now)) return false;
  if (input.blocked !== undefined && typeof input.blocked !== "boolean") return false;
  if (input.silent !== undefined && typeof input.silent !== "boolean") return false;
  if (input.mutedUntil !== undefined && input.mutedUntil !== null &&
      (!Number.isSafeInteger(input.mutedUntil) || input.mutedUntil < 0)) return false;
  return input.blocked !== true && input.silent !== true &&
    !(typeof input.mutedUntil === "number" && input.mutedUntil > now);
}
/** Only visible Unicode text is allowed into system notifications. */
function visibleText(value: unknown, max: number, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value.replace(/[^\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}]/gu, " ")
    .replace(/\s+/g, " ").trim().slice(0, max);
  return cleaned || fallback;
}
/** Match the interface language for generic, non-sensitive previews.
 * Unsupported languages use English; an unreadable setting is harmless. */
export function notificationLabels(language: unknown) {
  if (language === "ru") return { message: "Новое сообщение", attachment: "Новое вложение", once: "Одноразовое вложение" };
  if (language === "kk") return { message: "Жаңа хабарлама", attachment: "Жаңа тіркеме", once: "Бір реттік тіркеме" };
  return { message: "New message", attachment: "New attachment", once: "View-once attachment" };
}
export function currentNotificationLanguage(): string | null {
  try { return localStorage.getItem("app-language"); }
  catch { return null; }
}
export function safeNotificationText(
  title: unknown, body: unknown, hideContent: unknown, language: unknown = "ru",
): { title: string; body: string } {
  // Only an explicit user preference false permits previews. Invalid or
  // missing privacy settings must not expose a contact on the lock screen.
  const fallback = notificationLabels(language).message;
  return hideContent !== false
    ? { title: "Trivo Chat", body: fallback }
    : {
      title: visibleText(title, 120, "Trivo Chat"),
      body: visibleText(body, 500, fallback),
    };
}

/** Avoid overwriting back-to-back Android notifications within one process. */
let lastNotificationId = 0;
export function nextLocalNotificationId(): number {
  const max = 2_147_483_646;
  if (lastNotificationId === 0) {
    lastNotificationId = crypto.getRandomValues(new Uint32Array(1))[0] % max + 1;
  } else {
    lastNotificationId = lastNotificationId % max + 1;
  }
  return lastNotificationId;
}

/** Only actual boolean strings are accepted from untrusted DOM storage.
 * In particular a damaged "hide-content" value must NOT be interpreted as
 * permission to display private content in a lock-screen notification.
 */
export function readNotificationPreference(
  key: string,
  value: string | null,
  fallback: boolean,
): boolean {
  if (value === null) return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  return notificationPreferenceUnavailable(key, fallback);
}

/** A failed privacy preference read must not reveal notifications. */
export function notificationPreferenceUnavailable(key: string, fallback: boolean): boolean {
  if (key === "trivo-notifications") return false;
  if (key === "trivo-hide-content") return true;
  return fallback;
}


// Only non-sensitive cleanup intent is persisted. The OS tray owns actual
// alerts; this flag is not a second notification store.
export const NATIVE_TRAY_CLEANUP_KEY = "trivo-native-tray-cleanup-v1";
// Non-sensitive crash-recovery evidence, independent of live cleanup admission.
export const NATIVE_TRAY_OWNER_KEY = "trivo-native-tray-owner-v1";
export function storedTrayCleanupRequired(storage: Pick<Storage,"getItem">): boolean {
  try { return storage.getItem(NATIVE_TRAY_CLEANUP_KEY) !== null; }
  catch { return true; }
}

/** Schedule an expiry recheck while the workspace lives. Long delays are
 * bounded to notice forward clock changes; backwards adjustments cannot
 * extend the original elapsed retention window. No message data retained. */
export function captureNotificationExpiry(deadline:number|undefined):number|undefined {
  if(deadline===undefined)return undefined;
  return Number.isSafeInteger(deadline)&&deadline>0
    ?performance.now()+Math.max(0,deadline-Date.now()):Number.NEGATIVE_INFINITY;
}
export function notificationExpiryCurrent(deadline:number|undefined,elapsed:number|undefined):boolean{
  return deadline===undefined?elapsed===undefined:
    Number.isSafeInteger(deadline)&&Date.now()<deadline&&elapsed!==undefined&&performance.now()<elapsed;
}
export function watchNotificationExpiry(deadline:number, wake:()=>void, capturedElapsed?:number):()=>void {
  if(!Number.isSafeInteger(deadline)||deadline<=0)throw new Error("Invalid notification expiry");
  let timer:ReturnType<typeof setTimeout>|undefined;
  let stopped=false;
  const elapsedDeadline=Math.min(capturedElapsed??Infinity,performance.now()+Math.max(0,deadline-Date.now()));
  const remainingTime=()=>Math.min(deadline-Date.now(),elapsedDeadline-performance.now());
  const tick=()=>{
    if(stopped)return;
    const remaining=remainingTime();
    if(remaining<=0){stopped=true;timer=undefined;wake();return;}
    timer=setTimeout(tick,Math.max(1,Math.min(Math.ceil(remaining),30_000)));
  };
  timer=setTimeout(tick,Math.max(0,Math.min(Math.ceil(remainingTime()),30_000)));
  return ()=>{stopped=true;if(timer!==undefined)clearTimeout(timer);};
}

/** An unavailable or stalled read is not permission to retain a preview.
 * This bounds read-only privacy checks, never abandons an OS write. */
export const POSTED_NOTIFICATION_CHECK_MS=5_000;
export async function checkPostedNotificationPrivacy(check:()=>Promise<boolean>,deadline?:number,capturedElapsed?:number):Promise<boolean>{
  let timer:ReturnType<typeof setTimeout>|undefined;
  if(deadline!==undefined&&(!Number.isSafeInteger(deadline)||deadline<=Date.now()))return false;
  const elapsedDeadline=Math.min(capturedElapsed??Infinity,performance.now()+Math.min(POSTED_NOTIFICATION_CHECK_MS,
    deadline===undefined?POSTED_NOTIFICATION_CHECK_MS:Math.max(0,deadline-Date.now())));
  if(!(performance.now()<elapsedDeadline))return false;
  const current=()=>performance.now()<elapsedDeadline&&
    (deadline===undefined||Date.now()<deadline);
  const wait=Math.max(0,elapsedDeadline-performance.now());
  try{
    return await Promise.race([
      Promise.resolve().then(check).then(result=>result===true&&current(),()=>false),
      new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),wait);}),
    ]);
  }finally{if(timer!==undefined)clearTimeout(timer);}
}

/** Bounded independent posted-alert checks. One stalled private DB read
 * cannot serialize every other alert behind its five-second timeout. */
export async function visitPostedAlerts<T>(entries:readonly T[],active:()=>boolean,
  visit:(entry:T)=>Promise<void>):Promise<void>{
  let next=0,failed=false;
  const worker=async()=>{
    while(active()&&next<entries.length){
      const entry=entries[next++];
      // A failed individual withdrawal must not consume this worker for
      // the rest of the page. The caller's active/cleanup gate still owns
      // the decision to stop after a global native tray failure.
      try{await visit(entry);}catch{failed=true;}
    }
  };
  // Wait for all owned workers, even when one withdrawal fails. The caller
  // must not release the sweep generation while another OS write is live.
  const results=await Promise.allSettled(Array.from({length:Math.min(4,entries.length)},worker));
  if(failed||results.some(result=>result.status==="rejected"))throw new Error("Posted alert recovery incomplete");
}

/** Bound only read-only bridge snapshots. A late read cannot authorize
 * retained private previews or block independent cleanup forever. */
export async function readNotificationSnapshot<T>(read:()=>Promise<T>):Promise<T>{
  const deadline=performance.now()+POSTED_NOTIFICATION_CHECK_MS;
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
    return await Promise.race([
      Promise.resolve().then(read).then(value=>{
        if(performance.now()>=deadline)throw Error("Notification snapshot timed out");
        return value;
      }),
      new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>reject(Error("Notification snapshot timed out")),POSTED_NOTIFICATION_CHECK_MS);
      }),
    ]);
  }finally{if(timer!==undefined)clearTimeout(timer);}
}
