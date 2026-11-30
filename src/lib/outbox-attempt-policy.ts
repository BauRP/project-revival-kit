import { isMessageWithinRetention } from "./message-retention";
import type { StoredMessage } from "./dexie-db";

/** Local skips are not transport failures. In particular they must not
 * starve later control frames addressed to the same peer. */
export type OutboxAttemptOutcome = "sent" | "failed" | "skipped";
export function shouldStopPeerDrain(outcome: OutboxAttemptOutcome): boolean {
  return outcome === "failed";
}

export function textOutboxDisposition(
  message: StoredMessage | undefined,
  frame: { id: string; peer: string },
  self: string | null,
  deleted: boolean,
  now = Date.now(),
): "send" | "retire" | "defer" {
  if (deleted || !message) return "retire";
  // Do not destroy a pending frame while identity is still initializing,
  // or a conflicting row needs investigation. Never ship such a frame.
  if (!self || message.id !== frame.id || message.from !== self || message.to !== frame.peer)
    return "defer";
  if (message.status === "delivered" || message.status === "read") return "retire";
  if (!Number.isSafeInteger(now) || now < 0) return "defer";
  if (!isMessageWithinRetention(message, now)) {
    const deadline = message.deleteAt;
    return typeof deadline === "number" && Number.isSafeInteger(deadline) &&
      deadline > 0 && deadline <= now ? "retire" : "defer";
  }
  return message.status === "pending" || message.status === "sent" ? "send" : "defer";
}
