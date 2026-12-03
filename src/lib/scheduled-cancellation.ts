import { dxdb } from "./dexie-db";
import { deletedMessageKey, LOCAL_DELETED_CHAT_KEY } from "./message-deletion-policy";
import { scheduledCancellationDisposition } from "./scheduled-policy";

/** Called only after authenticating the current scheduled row. Serialize
 * cancellation or expiry retirement with the existing outgoing text commit. This is a
 * deletion marker, not a second queue or permission to recall delivered data. */
export async function reserveScheduledCancellation(
  id: string, active: () => boolean,
): Promise<"cancelled" | "handed-off"> {
  const key = deletedMessageKey(id);
  return dxdb.transaction("rw", [dxdb.messages, dxdb.outbox, dxdb.lifecycle], async () => {
    if (!active()) throw new Error("Scheduled cancellation interrupted");
    const [message, queued, marker] = await Promise.all([
      dxdb.messages.get(id), dxdb.outbox.get(id), dxdb.lifecycle.get(key),
    ]);
    if (!active()) throw new Error("Scheduled cancellation interrupted");
    const decision = scheduledCancellationDisposition(message, queued, marker);
    if (decision !== "reserve") return decision;
    const now = Date.now();
    if (!Number.isSafeInteger(now) || now <= 0) throw new Error("Invalid cancellation time");
    await dxdb.lifecycle.add({
      key, chatKey: LOCAL_DELETED_CHAT_KEY, messageId:id,
      data:{deleted:true,deletedAt:now}, updatedAt:now,
    });
    return "cancelled";
  });
}
