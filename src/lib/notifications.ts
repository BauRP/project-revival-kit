import { LocalNotifications } from "@capacitor/local-notifications";
import { Translation } from "@capacitor-mlkit/translation";
import {
  detectLanguage,
  getTranslationSettings,
  translateWithBundledDictionary,
} from "@/lib/translation-config";
import { isNative } from "@/lib/platform";
import { isStorageAvailable } from "@/lib/safe-storage";
import { safeNotificationText, shouldNotifyChat, nextLocalNotificationId, notificationPreferenceUnavailable, readNotificationPreference, currentNotificationLanguage, NATIVE_TRAY_CLEANUP_KEY, NATIVE_TRAY_OWNER_KEY, storedTrayCleanupRequired, watchNotificationExpiry, captureNotificationExpiry, notificationExpiryCurrent, checkPostedNotificationPrivacy, visitPostedAlerts, readNotificationSnapshot, type NotificationPolicyInput } from "./notification-policy";

import { publishPrivacyChange, subscribePrivacyChanges } from "./privacy-change-signal";

function preference(key: string, fallback: boolean): boolean {
  // The boot guard may replace blocked DOM storage with a fresh in-memory
  // map that returns null. That must NOT turn a user's disabled notifications
  // back on or show their private message preview on the lock screen.
  if (!isStorageAvailable("localStorage"))
    return notificationPreferenceUnavailable(key, fallback);
  try {
    const value = localStorage.getItem(key);
    return readNotificationPreference(key, value, fallback);
  } catch {
    // Storage failure cannot be treated as permission to expose private data.
    return notificationPreferenceUnavailable(key, fallback);
  }
}

// A restrictive preference change revokes outstanding permission checks and
// waits for native schedules already submitted before clearing the OS tray.
let notificationRevision = 0;
let clearingNotifications: Promise<void> | null = null;
// Failed tray cleanup remains an admission barrier until the next successful
// cleanup. Do not add new previews while an old private alert is unresolved.
let nativeCleanupRequired = false;
const nativeSchedules = new Set<Promise<unknown>>();
const browserNotifications = new Set<Notification>();
const browserPrivacyChecks = new Map<Notification, () => Promise<boolean>>();
let browserPrivacyOwners = 0;
let sweepingBrowserPrivacy = false;
let browserSweepRequested = false;
// Only active workspace alerts are tracked; never persist message text or
// a second notification database. Bound retained recheck closures.
const nativePrivacyChecks = new Map<number, () => Promise<boolean>>();
let nativePrivacyOwners = 0;
let sweepingNativePrivacy = false;
let nativeSweepRequested = false;
let workspaceTrayOwned = false;
let notificationAdmissionClosed=false;
const expiryWatches=new Map<number|Notification,()=>void>();
function forgetExpiry(key:number|Notification):void {
  expiryWatches.get(key)?.();
  expiryWatches.delete(key);
}
function trackExpiry(key:number|Notification,deadline:number|undefined,elapsed?:number):void {
  forgetExpiry(key);
  if(deadline===undefined)return;
  expiryWatches.set(key,watchNotificationExpiry(deadline,()=>{
    expiryWatches.delete(key);
    // Expiry is terminal independently of a stalled DB/permission read.
    // Remove tracking first so an in-flight sweep cannot retain this alert.
    if(typeof key==="number"){
      if(!nativePrivacyChecks.delete(key)||clearingNotifications)return;
      void withdrawNativeNotification(key).catch(()=>{
        // Withdrawal itself records the durable cleanup barrier.
        publishPrivacyChange();
      });
    }else{
      browserPrivacyChecks.delete(key);
      browserNotifications.delete(key);
      try{key.close();}catch{/* already closed */}
    }
  },elapsed));
}
function clearExpiryWatches():void {
  for(const stop of expiryWatches.values())stop();
  expiryWatches.clear();
}

/** Wipe/identity replacement permanently closes this WebView admission.
 * Await native pending/delivered cleanup before deleting its durable marker. */
export function closeNotificationsForAccountWipe():Promise<void>{
  notificationAdmissionClosed=true;
  return clearPrivateNotifications();
}

function claimWorkspaceTray(): void {
  if (workspaceTrayOwned) return;
  if (!isStorageAvailable("localStorage")) throw new Error("Notification recovery storage unavailable");
  localStorage.setItem(NATIVE_TRAY_OWNER_KEY,"owned");
  if (localStorage.getItem(NATIVE_TRAY_OWNER_KEY)!=="owned")
    throw new Error("Notification recovery ownership not committed");
  workspaceTrayOwned=true;
}
function previousWorkspaceTrayExists(): boolean {
  try { return !isStorageAvailable("localStorage") || localStorage.getItem(NATIVE_TRAY_OWNER_KEY)!==null; }
  catch { return true; }
}

function trayCleanupRequired(): boolean {
  if (nativeCleanupRequired) return true;
  try {
    // An unreadable marker is not proof that the private tray is clean.
    return !isStorageAvailable("localStorage") || storedTrayCleanupRequired(localStorage);
  } catch { return true; }
}
function requireNativeTrayCleanup(): void {
  nativeCleanupRequired = true;
  try {
    if (isStorageAvailable("localStorage"))
      localStorage.setItem(NATIVE_TRAY_CLEANUP_KEY, "pending");
  } catch { /* retain the in-process barrier even if durable storage fails */ }
}
function finishNativeTrayCleanup(): void {
  try {
    if (isStorageAvailable("localStorage")) {
      localStorage.removeItem(NATIVE_TRAY_OWNER_KEY);
      localStorage.removeItem(NATIVE_TRAY_CLEANUP_KEY);
    }
  } catch { /* a retained marker conservatively requests cleanup again */ }
  workspaceTrayOwned = false;
  nativeCleanupRequired = false;
}

export function clearPrivateNotifications(): Promise<void> {
  notificationRevision++;
  if (clearingNotifications) return clearingNotifications;
  nativePrivacyChecks.clear();
  clearExpiryWatches();
  if (isNative()) requireNativeTrayCleanup();
  const work = Promise.resolve().then(async () => {
    for (const notification of browserNotifications) {
      try { notification.close(); } catch { /* browser may have closed it */ }
    }
    browserNotifications.clear();
    browserPrivacyChecks.clear();
    await Promise.allSettled([...nativeSchedules]);
    if (!isNative()) return;
    // Both pending and delivered alerts can contain a previous private preview.
    // Attempt both even if one OS call fails, and report incomplete cleanup.
    // Cancel pending first: an alert could otherwise move to delivered
    // after a concurrent removeAll call already emptied the tray.
    let failed = false;
    try {
      const { notifications } = await readNotificationSnapshot(()=>LocalNotifications.getPending());
      if (notifications.length) await LocalNotifications.cancel({ notifications });
    } catch { failed = true; }
    try { await LocalNotifications.removeAllDeliveredNotifications(); }
    catch { failed = true; }
    if (failed)
      throw new Error("Unable to clear all previous notifications");
    finishNativeTrayCleanup();
  });
  clearingNotifications = work;
  const finish = () => {
    if (clearingNotifications === work) clearingNotifications = null;
  };
  void work.then(finish, finish);
  return work;
}

/** Revalidate already posted alerts against the current durable policy,
 * not just the instant at which Android accepted the schedule. Dismissed
 * OS alerts release their closures without another private data read. */
async function sweepNativePrivacy(): Promise<void> {
  if (sweepingNativePrivacy || !nativePrivacyOwners || !nativePrivacyChecks.size ||
      clearingNotifications || trayCleanupRequired()) return;
  sweepingNativePrivacy = true;
  const revision = notificationRevision;
  const active = () => nativePrivacyOwners > 0 && revision === notificationRevision && !clearingNotifications;
  const entries = [...nativePrivacyChecks];
  try {
    const [pending,delivered,permission] = await readNotificationSnapshot(()=>Promise.all([
      LocalNotifications.getPending(),LocalNotifications.getDeliveredNotifications(),LocalNotifications.checkPermissions(),
    ]));
    if (!active()) return;
    const existing = new Set([...pending.notifications,...delivered.notifications].map(row=>row.id));
    await visitPostedAlerts(entries,()=>active()&&!trayCleanupRequired(),async ([id,check])=>{
      if (!active() || nativePrivacyChecks.get(id) !== check) return;
      if (!existing.has(id)) { nativePrivacyChecks.delete(id); forgetExpiry(id); return; }
      let allowed = false;
      try { allowed = permission.display === "granted" && await checkPostedNotificationPrivacy(check); } catch { /* fail closed */ }
      if (!active() || nativePrivacyChecks.get(id) !== check) return;
      if (!allowed) {
        nativePrivacyChecks.delete(id);
        forgetExpiry(id);
        await withdrawNativeNotification(id);
      }
    });
  } catch {
    if (active()) requireNativeTrayCleanup();
    console.warn("[notifications] posted-alert privacy recovery deferred");
  } finally {
    sweepingNativePrivacy = false;
    if (nativeSweepRequested) {
      nativeSweepRequested = false;
      void sweepNativePrivacy();
    }
  }
}

/** Browser notifications may remain visible after the initial recheck. */
async function sweepBrowserPrivacy(): Promise<void> {
  if (sweepingBrowserPrivacy) { browserSweepRequested = true; return; }
  if (!browserPrivacyOwners || clearingNotifications || !browserPrivacyChecks.size) return;
  sweepingBrowserPrivacy = true;
  const revision = notificationRevision;
  try {
    const active=()=>browserPrivacyOwners>0&&revision===notificationRevision&&!clearingNotifications;
    await visitPostedAlerts([...browserPrivacyChecks],active,async ([notification,check])=>{
      if (!active() || browserPrivacyChecks.get(notification) !== check) return;
      let allowed = false;
      try { allowed = Notification.permission === "granted" && await checkPostedNotificationPrivacy(check); } catch { /* fail closed */ }
      if (!active() || browserPrivacyChecks.get(notification) !== check) return;
      if (!allowed) {
        browserPrivacyChecks.delete(notification);
        forgetExpiry(notification);
        browserNotifications.delete(notification);
        try { notification.close(); } catch { /* already closed */ }
      }
    });
  } catch {
    console.warn("[notifications] browser privacy recovery deferred");
  } finally {
    sweepingBrowserPrivacy = false;
    if (browserSweepRequested) {
      browserSweepRequested = false;
      void sweepBrowserPrivacy();
    }
  }
}
function startBrowserNotificationRecovery(): () => void {
  if (typeof document === "undefined") return () => {};
  browserPrivacyOwners++;
  const recover = () => { void sweepBrowserPrivacy(); };
  const unsubscribe = subscribePrivacyChanges(recover);
  document.addEventListener("visibilitychange", recover);
  const timer = setInterval(recover, 30_000);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    unsubscribe();
    clearInterval(timer);
    document.removeEventListener("visibilitychange", recover);
    if (--browserPrivacyOwners === 0) void clearPrivateNotifications();
  };
}

/** The signed-in workspace owns recovery of failed cleanup and ongoing
 * privacy of posted alerts, even when no other message arrives. */
export function startNativeNotificationRecovery(): () => void {
  if (!isNative()) return startBrowserNotificationRecovery();
  if (typeof document === "undefined") return () => {};
  // A killed WebView cannot run its teardown or retain per-alert checks.
  // On the first owner, revoke the old tray before accepting fresh alerts.
  if (nativePrivacyOwners===0 && previousWorkspaceTrayExists()) requireNativeTrayCleanup();
  nativePrivacyOwners++;
  const recover = () => {
    if (clearingNotifications) return;
    if (trayCleanupRequired()) {
      if (!document.hidden) void clearPrivateNotifications().catch(() => {
        console.warn("[notifications] private tray recovery deferred");
      });
      return;
    }
    if (sweepingNativePrivacy) nativeSweepRequested = true;
    else void sweepNativePrivacy();
  };
  const unsubscribe = subscribePrivacyChanges(recover);
  document.addEventListener("visibilitychange", recover);
  const timer = setInterval(recover, 30_000);
  recover();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", recover);
    unsubscribe();
    nativePrivacyOwners--;
    if (!nativePrivacyOwners && (workspaceTrayOwned || nativePrivacyChecks.size || nativeSchedules.size))
      void clearPrivateNotifications().catch(()=>console.warn("[notifications] workspace tray cleanup deferred"));
  };
}

/** Persist a notification setting before reporting the new state to the UI. */
export function saveNotificationPreference(
  key: "trivo-notifications" | "trivo-hide-content", value: boolean,
): void {
  if (!isStorageAvailable("localStorage")) throw new Error("Notification settings unavailable");
  localStorage.setItem(key, String(value));
  if (localStorage.getItem(key) !== String(value)) throw new Error("Notification setting was not saved");
  publishPrivacyChange();
}

/** Withdraw only our submitted alert, not unrelated chat notifications.
 * Native scheduling can complete after the message was deleted or consumed.
 * Both pending and delivered stores must be checked: Android may already
 * have moved the alert from one to the other. */
async function withdrawNativeNotification(id: number): Promise<void> {
  // A transient bridge failure must not abandon a stale private alert.
  // Repeat the entire pending-then-delivered sequence once. Neither pass
  // touches unrelated alerts. A persistent failure requires tray cleanup.
  for (let attempt = 0; attempt < 2; attempt++) {
    let failed = false;
    try { await LocalNotifications.cancel({ notifications: [{ id }] }); }
    catch { failed = true; }
    try {
      const delivered = await readNotificationSnapshot(()=>LocalNotifications.getDeliveredNotifications());
      const own = delivered.notifications.filter(row => row.id === id);
      if (own.length) await LocalNotifications.removeDeliveredNotifications({ notifications: own });
    } catch { failed = true; }
    if (!failed) return;
  }
  requireNativeTrayCleanup();
  throw new Error("Unable to withdraw stale notification");
}

/** Respect privacy preferences BEFORE constructing any notification payload. */
export async function notifyIncomingMessage(
  title: string, body: string, policy: Omit<NotificationPolicyInput, "enabled"> = {},
  recheck?: () => Promise<Omit<NotificationPolicyInput, "enabled"> | null>,
): Promise<void> {
  if (notificationAdmissionClosed || clearingNotifications) return;
  // Recover a failed OS privacy cleanup before admitting another alert.
  // A concurrent cleanup supersedes this event; do not replay stale content.
  if (isNative() && trayCleanupRequired()) {
    try { await clearPrivateNotifications(); }
    catch { return; }
    return;
  }
  const revision = notificationRevision;
  const localExpiry=captureNotificationExpiry(policy.expiresAt);
  const elapsedExpiry=localExpiry===undefined?undefined:
    Math.min(localExpiry,policy.elapsedExpiresAt??Infinity);
  const unexpired=()=>notificationExpiryCurrent(policy.expiresAt,elapsedExpiry);
  // Separate tray-wide ownership from admission. A concurrent withdrawal
  // failure revokes admission but does not itself own other posted alerts.
  const ownsWithdrawal = () => revision === notificationRevision && !clearingNotifications;
  const stillCurrent = () => !notificationAdmissionClosed && ownsWithdrawal() && (!isNative() || !trayCleanupRequired()) && unexpired();
  const allowedNow = async (): Promise<boolean> => {
    const current = recheck ? await recheck() : policy;
    return stillCurrent() && current !== null &&
      shouldNotifyChat({enabled:true,expiresAt:policy.expiresAt}) &&
      shouldNotifyChat({...current,enabled:preference("trivo-notifications", true)});
  };
  if (!unexpired() || !shouldNotifyChat({ ...policy, enabled: preference("trivo-notifications", true) })) return;
  if (!isNative()) {
    // Browser notifications are best-effort UI side effects, not delivery or
    // persistence of the message itself. An unavailable or revoked browser
    // permission must never reject the incoming-message processing chain.
    try {
      if (typeof window === "undefined" || !("Notification" in window) ||
          Notification.permission !== "granted") return;
      if (!await checkPostedNotificationPrivacy(allowedNow,policy.expiresAt,elapsedExpiry) ||
          !stillCurrent() || Notification.permission !== "granted") return;
      const hidePreview = preference("trivo-hide-content", true);
      const { title: safeTitle, body: safeBody } =
        safeNotificationText(title, body, hidePreview, currentNotificationLanguage());
      const notification = new Notification(safeTitle, { body: safeBody });
      if (typeof notification.close === "function") {
        browserNotifications.add(notification);
        notification.addEventListener?.("close", () => {
          browserNotifications.delete(notification);
          browserPrivacyChecks.delete(notification);
          forgetExpiry(notification);
        }, { once: true });
        if (browserNotifications.size > 128) {
          const oldest = browserNotifications.values().next().value;
          if (oldest) {
            browserNotifications.delete(oldest);
            browserPrivacyChecks.delete(oldest);
            forgetExpiry(oldest);
            oldest.close();
          }
        }
      }
      if (ownsWithdrawal()) {
        let allowed = false;
        try {
          allowed = await checkPostedNotificationPrivacy(async()=>await allowedNow() &&
            Notification.permission === "granted" &&
            (hidePreview || !preference("trivo-hide-content", true)),policy.expiresAt,elapsedExpiry);
        } catch { /* fail closed */ }
        if ((!allowed || !stillCurrent()) && ownsWithdrawal() && typeof notification.close === "function") {
          browserNotifications.delete(notification);
          browserPrivacyChecks.delete(notification);
          forgetExpiry(notification);
          notification.close();
        } else if (allowed && stillCurrent() && browserPrivacyOwners > 0 &&
            browserNotifications.has(notification)) {
          browserPrivacyChecks.set(notification, async () => await allowedNow() &&
            (hidePreview || !preference("trivo-hide-content", true)));
          trackExpiry(notification,policy.expiresAt,elapsedExpiry);
        }
      }
    } catch (error) {
      console.warn("[notifications] browser notification unavailable", error);
    }
    return;
  }

  try {
    // Both permission and durable policy are read-only. A stalled bridge
    // must not retain incoming alert work indefinitely or admit a late
    // notification. No timeout is applied to the actual OS schedule write.
    const admitted=await checkPostedNotificationPrivacy(async()=>{
      const permission=await LocalNotifications.checkPermissions();
      return permission.display==="granted" && stillCurrent() && await allowedNow();
    },policy.expiresAt,elapsedExpiry);
    if (!admitted || !stillCurrent()) return;
    const hidePreview = preference("trivo-hide-content", true);
    const { title: safeTitle, body: safeBody } =
      safeNotificationText(title, body, hidePreview, currentNotificationLanguage());
    // Commit only the non-sensitive ownership marker before the OS call.
    // A process death or teardown during the final recheck leaves evidence.
    if (nativePrivacyOwners>0) claimWorkspaceTray();
    const id = nextLocalNotificationId();
    const pending = LocalNotifications.schedule({
      notifications: [
        {
          id,
          title: safeTitle,
          body: safeBody,
          smallIcon: "ic_launcher_foreground",
          sound: "trivo_elite_notification.wav",
        },
      ],
    });
    nativeSchedules.add(pending);
    try { await pending; }
    catch (error) {
      // Android may already have posted the alert before a bridge rejection.
      if (ownsWithdrawal()) await withdrawNativeNotification(id);
      throw error;
    }
    finally { nativeSchedules.delete(pending); }
    // A global privacy cleanup already owns its own tray-wide withdrawal.
    // Otherwise verify the durable state again after native scheduling.
    // A failed recheck is not permission to keep a private alert visible.
    if (ownsWithdrawal()) {
      let allowed = false;
      try {
        allowed = await checkPostedNotificationPrivacy(async()=>{
          const permission = await LocalNotifications.checkPermissions();
          return permission.display === "granted" && await allowedNow() &&
            (hidePreview || !preference("trivo-hide-content", true));
        },policy.expiresAt,elapsedExpiry);
      } catch { /* fail closed */ }
      if ((!allowed || !stillCurrent()) && ownsWithdrawal()) await withdrawNativeNotification(id);
      else if (allowed && stillCurrent() && nativePrivacyOwners > 0 && (recheck || policy.expiresAt!==undefined)) {
        nativePrivacyChecks.set(id, async () => await allowedNow() &&
          (hidePreview || !preference("trivo-hide-content", true)));
        trackExpiry(id,policy.expiresAt,elapsedExpiry);
        if (nativePrivacyChecks.size > 128) {
          const oldest = nativePrivacyChecks.keys().next().value;
          if (oldest !== undefined) {
            nativePrivacyChecks.delete(oldest);
            forgetExpiry(oldest);
            if (ownsWithdrawal()) await withdrawNativeNotification(oldest);
          }
        }
      }
    }
  } catch (error) {
    console.warn("[notifications] unable to show notification", error);
  }
}

export async function translateIncomingMessage(text: string): Promise<string | null> {
  const settings = await getTranslationSettings();
  if (!settings.autoTranslateIncoming || !text.trim()) return null;

  const detected = detectLanguage(text);
  if (!detected || detected !== settings.sourceLanguage) return null;

  return runTranslation(text, settings.sourceLanguage, settings.targetLanguage);
}

/**
 * Mirror-Inverse outgoing translator (V6 spec §3).
 * Inverts the user's configured incoming pair (source→target) into (target→source)
 * so an EN→RU listener sends in RU but their original RU input is replaced with EN.
 * Returns the translated string, or the original text if translation is unavailable
 * (caller decides whether to send original or block).
 */
export async function translateOutgoingInverse(text: string): Promise<string | null> {
  if (!text.trim()) return null;
  const settings = await getTranslationSettings();
  // Inverse: outgoing source = incoming target, outgoing target = incoming source.
  const outSource = settings.targetLanguage;
  const outTarget = settings.sourceLanguage;
  return runTranslation(text, outSource, outTarget);
}

async function runTranslation(
  text: string,
  sourceLanguage: string,
  targetLanguage: string,
): Promise<string | null> {
  // Offline only: never forward private messages to a cloud translation API.
  // Prefer the bundled on-device phrase dictionary.
  const bundled = translateWithBundledDictionary(text, sourceLanguage, targetLanguage);
  if (bundled) return bundled;

  // Fallback 2: on-device ML Kit (native only).
  if (!isNative()) return null;
  try {
    const { text: translated } = await Translation.translate({
      text,
      sourceLanguage: sourceLanguage as any,
      targetLanguage: targetLanguage as any,
    });
    return translated;
  } catch {
    return null;
  }
}
