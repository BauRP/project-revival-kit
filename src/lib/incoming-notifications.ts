/** A single notification subscription for all signed-in workspace screens.
 * No push server: only locally committed authenticated P2P messages.
 * Native background reception with the WebView destroyed is separate work.
 */
import { onP2PMessage, getChatMeta, type P2PMessage } from "./p2p";
import { dxdb, type StoredMessage } from "./dexie-db";
import { getChatPreferences } from "./chat-preferences";
import { shouldBlockIncoming } from "./contacts-filter";
import { deletedMessageKey, hasStoredDeletedMessageMarker, messageMediaFileId } from "./message-deletion-policy";
import { consumedMediaKey, hasStoredConsumedMediaMarker } from "./one-time-policy";
import { removedContactKey, hasStoredContactRevocation } from "./contact-removal-policy";
import { isMessageWithinRetention } from "./message-retention";
import { isValidOnion } from "./onion-id";
import { notifyIncomingMessage, startNativeNotificationRecovery } from "./notifications";
import { shouldNotifyChat, notificationLabels, currentNotificationLanguage, captureNotificationExpiry, notificationExpiryCurrent, readNotificationSnapshot, type NotificationPolicyInput } from "./notification-policy";
import { openMessageBody, hasProtectedMessageBody, sameMessageBody, useAuthenticatedBody } from "./protected-message-body";

type Policy = Omit<NotificationPolicyInput, "enabled">;

export function startIncomingNotificationMonitor(self: string): () => void {
  let active = true;
  const stopRecovery = startNativeNotificationRecovery();
  const attempted = new Set<string>();
  const inFlight = new Set<string>();
  const unsubscribe = onP2PMessage(async (message: P2PMessage) => {
    if (!active || message.to !== self || message.from === self ||
        !isValidOnion(message.from) || message.silent === true || message.status === "read" ||
        !isMessageWithinRetention(message) || shouldBlockIncoming(message.from) ||
        typeof message.id !== "string" || !message.id || message.id.length > 128 ||
        attempted.has(message.id) || inFlight.has(message.id)) return;
    const elapsedExpiry=captureNotificationExpiry(message.deleteAt);
    const unexpired=()=>notificationExpiryCurrent(message.deleteAt,elapsedExpiry);
    inFlight.add(message.id);
    const recheck = async (): Promise<Policy | null> => {
      if (!active || !unexpired() || shouldBlockIncoming(message.from)) return null;
      const readCurrent = () => dxdb.transaction("r", [dxdb.messages, dxdb.lifecycle], async () => {
        const current = await dxdb.messages.get(message.id);
        if (!current || hasStoredDeletedMessageMarker(
          await dxdb.lifecycle.get(deletedMessageKey(message.id)),
        ) || hasStoredContactRevocation(
          await dxdb.lifecycle.get(removedContactKey(message.from)),
        )) return undefined;
        const fileId = messageMediaFileId(current);
        // The consumed-file tombstone is authoritative even if the old
        // message row has not yet been sanitized after a crash or restore.
        if (fileId && hasStoredConsumedMediaMarker(
          await dxdb.lifecycle.get(consumedMediaKey(fileId)),
        )) return undefined;
        if (fileId !== messageMediaFileId(message)) return undefined;
        return current;
      });
      const snapshot = await readCurrent();
      if (!snapshot) return null;
      const opened = hasProtectedMessageBody(snapshot) ? await openMessageBody(snapshot) : snapshot;
      // Read preferences after potentially slow decryption, then revalidate
      // the exact stored body and privacy flags after that asynchronous read.
      const prefs = await getChatPreferences(message.from);
      const current = await readCurrent();
      if (!current || current.status === "read" || !sameMessageBody(snapshot, current) ||
          current.oneTimeView !== message.oneTimeView ||
          (current.oneTimeView !== undefined && typeof current.oneTimeView !== "boolean") ||
          (current.oneTimeConsumed !== undefined && current.oneTimeConsumed !== false))
        return null;
      const stored = useAuthenticatedBody(current, snapshot, opened);
      // The UI event is a previously opened record, not authorization to
      // display an older preview. Compare the whole authenticated privacy
      // binding and descriptor, not just the filename ID and text. ACK/read
      // progress is deliberately excluded by sameMessageBody.
      const event: StoredMessage = { ...message };
      if (!sameMessageBody(event, stored) || !sameMessageBody(stored, event)) return null;
      // Do not show content captured before deletion, expiry or identity
      // changes, even when Android permission checks take a long time.
      if (!active || !unexpired() || !stored || stored.from !== message.from || stored.to !== self ||
          stored.text !== message.text || stored.timestamp !== message.timestamp ||
          !isMessageWithinRetention(stored) ||
          shouldBlockIncoming(message.from)) return null;
      return {
        mutedUntil: prefs.mutedUntil, blocked: prefs.blocked,
        silent: stored.silent as boolean | undefined,
        ...(typeof stored.deleteAt==="number"?{expiresAt:stored.deleteAt,elapsedExpiresAt:elapsedExpiry}:{}),
      };
    };
    try {
      // The initial privacy read precedes system notification admission.
      // Bound it as well; unknown privacy state never posts.
      const policy = await readNotificationSnapshot(recheck);
      if (!policy || !active || !unexpired() || !shouldNotifyChat({ ...policy, enabled: true })) return;
      // Optional display metadata cannot block delivery indefinitely.
      // The final system-notification privacy recheck stays authoritative.
      const meta = await readNotificationSnapshot(() => getChatMeta(message.from)).catch(() => undefined);
      if (!active || !unexpired() || !shouldNotifyChat({ ...policy, enabled: true })) return;
      // Do not expose the name of a one-time attachment in a system preview.
      const labels = notificationLabels(currentNotificationLanguage());
      const body = message.oneTimeView === true
        ? labels.once
        : message.text || (message.media ? labels.attachment : labels.message);
      // At most one notification attempt per committed message within this
      // bounded workspace session. Native replay and concurrent callbacks
      // must not create multiple alerts for the same message ID.
      attempted.add(message.id);
      if (attempted.size > 2048) {
        const oldest = attempted.values().next().value;
        if (oldest !== undefined) attempted.delete(oldest);
      }
      await notifyIncomingMessage(meta?.friendName || "Trivo Chat", body, policy, recheck);
    } catch {
      // A failed privacy/storage check must never produce a notification.
      // Delivery is already committed; notification is a best-effort effect.
      console.warn("[notifications] incoming notification policy unavailable");
    } finally {
      inFlight.delete(message.id);
    }
  });
  return () => {
    active = false;
    attempted.clear();
    inFlight.clear();
    unsubscribe();
    stopRecovery();
  };
}
