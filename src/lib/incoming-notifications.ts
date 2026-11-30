/** A single notification subscription for all signed-in workspace screens.
 * No push server: only locally committed authenticated P2P messages.
 * Native background reception with the WebView destroyed is separate work.
 */
import { onP2PMessage, getChatMeta, type P2PMessage } from "./p2p";
import { dxdb, type StoredMessage } from "./dexie-db";
import { getChatPreferences } from "./chat-preferences";
import { shouldBlockIncoming } from "./contacts-filter";
import { deletedMessageKey, hasStoredDeletedMessageMarker } from "./message-deletion-policy";
import { isMessageWithinRetention } from "./message-retention";
import { isValidOnion } from "./onion-id";
import { notifyIncomingMessage } from "./notifications";
import { shouldNotifyChat, type NotificationPolicyInput } from "./notification-policy";
import { openMessageBody, hasProtectedMessageBody, sameMessageBody } from "./protected-message-body";

type Policy = Omit<NotificationPolicyInput, "enabled">;

export function startIncomingNotificationMonitor(self: string): () => void {
  let active = true;
  const unsubscribe = onP2PMessage(async (message: P2PMessage) => {
    if (!active || message.to !== self || message.from === self ||
        !isValidOnion(message.from) || message.silent === true ||
        !isMessageWithinRetention(message) || shouldBlockIncoming(message.from)) return;
    const recheck = async (): Promise<Policy | null> => {
      if (!active || shouldBlockIncoming(message.from)) return null;
      const readCurrent = () => dxdb.transaction("r", [dxdb.messages, dxdb.lifecycle], async () => {
        const current = await dxdb.messages.get(message.id);
        if (!current || hasStoredDeletedMessageMarker(
          await dxdb.lifecycle.get(deletedMessageKey(message.id)),
        )) return undefined;
        return current;
      });
      const snapshot = await readCurrent();
      if (!snapshot) return null;
      const opened = hasProtectedMessageBody(snapshot) ? await openMessageBody(snapshot) : snapshot;
      // Read preferences after potentially slow decryption, then revalidate
      // the exact stored body and privacy flags after that asynchronous read.
      const prefs = await getChatPreferences(message.from);
      const current = await readCurrent();
      if (!current || !sameMessageBody(snapshot, current) ||
          current.oneTimeView !== message.oneTimeView || current.oneTimeConsumed === true)
        return null;
      const stored: StoredMessage = { ...current, text: opened.text };
      // Do not show content captured before deletion, expiry or identity
      // changes, even when Android permission checks take a long time.
      if (!active || !stored || stored.from !== message.from || stored.to !== self ||
          stored.text !== message.text || stored.timestamp !== message.timestamp ||
          !isMessageWithinRetention(stored) ||
          shouldBlockIncoming(message.from)) return null;
      return {
        mutedUntil: prefs.mutedUntil, blocked: prefs.blocked,
        silent: stored.silent as boolean | undefined,
      };
    };
    try {
      const policy = await recheck();
      if (!policy || !shouldNotifyChat({ ...policy, enabled: true })) return;
      const meta = await getChatMeta(message.from);
      if (!active) return;
      // Do not expose the name of a one-time attachment in a system preview.
      const body = message.oneTimeView === true
        ? "Одноразовое вложение"
        : message.text || (message.media ? "Новое вложение" : "Новое сообщение");
      await notifyIncomingMessage(meta?.friendName || "Trivo Chat", body, policy, recheck);
    } catch {
      // A failed privacy/storage check must never produce a notification.
      // Delivery is already committed; notification is a best-effort effect.
      console.warn("[notifications] incoming notification policy unavailable");
    }
  });
  return () => {
    active = false;
    unsubscribe();
  };
}
