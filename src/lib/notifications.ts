import { LocalNotifications } from "@capacitor/local-notifications";
import { Translation } from "@capacitor-mlkit/translation";
import {
  detectLanguage,
  getTranslationSettings,
  translateWithBundledDictionary,
} from "@/lib/translation-config";
import { isNative } from "@/lib/platform";
import { isStorageAvailable } from "@/lib/safe-storage";
import { safeNotificationText, shouldNotifyChat, nextLocalNotificationId, notificationPreferenceUnavailable, readNotificationPreference, type NotificationPolicyInput } from "./notification-policy";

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

/** Respect privacy preferences BEFORE constructing any notification payload. */
export async function notifyIncomingMessage(
  title: string, body: string, policy: Omit<NotificationPolicyInput, "enabled"> = {},
  recheck?: () => Promise<Omit<NotificationPolicyInput, "enabled"> | null>,
): Promise<void> {
  const allowedNow = async (): Promise<boolean> => {
    const current = recheck ? await recheck() : policy;
    return current !== null && shouldNotifyChat({
      ...current, enabled: preference("trivo-notifications", true),
    });
  };
  if (!shouldNotifyChat({ ...policy, enabled: preference("trivo-notifications", true) })) return;
  if (!isNative()) {
    // Browser notifications are best-effort UI side effects, not delivery or
    // persistence of the message itself. An unavailable or revoked browser
    // permission must never reject the incoming-message processing chain.
    try {
      if (typeof window === "undefined" || !("Notification" in window) ||
          Notification.permission !== "granted") return;
      if (!await allowedNow() || Notification.permission !== "granted") return;
      const { title: safeTitle, body: safeBody } =
        safeNotificationText(title, body, preference("trivo-hide-content", true));
      new Notification(safeTitle, { body: safeBody });
    } catch (error) {
      console.warn("[notifications] browser notification unavailable", error);
    }
    return;
  }

  try {
    const permission = await LocalNotifications.checkPermissions();
    if (permission.display !== "granted") return; // Permission requested in Settings, not per message.
    // Native permission checks yield to Settings/UI. The user may have
    // disabled alerts or hidden previews while the permission call ran.
    // Recheck both preferences immediately before scheduling private content.
    if (!await allowedNow()) return;
    const { title: safeTitle, body: safeBody } =
      safeNotificationText(title, body, preference("trivo-hide-content", true));
    await LocalNotifications.schedule({
      notifications: [
        {
          id: nextLocalNotificationId(),
          title: safeTitle,
          body: safeBody,
          smallIcon: "ic_launcher_foreground",
          sound: "trivo_elite_notification.wav",
        },
      ],
    });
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
