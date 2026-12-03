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


export interface PeerRetryItem { id: string; createdAt: number }
function compareRetryItems(a: PeerRetryItem, b: PeerRetryItem): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Bounded fairness cursor only, not a second queue. Every attempt still
 * rereads the durable row and uses the authoritative per-frame send gate. */
export class PeerRetryWindow {
  private readonly cursors = new Map<string, PeerRetryItem>();
  clear(): void { this.cursors.clear(); }
  async run(peer: string, queue: readonly PeerRetryItem[], active: () => boolean,
    attempt: (item: PeerRetryItem) => Promise<OutboxAttemptOutcome>,
    report: () => void): Promise<void> {
    if (!active()) return;
    const sorted = [...queue].sort(compareRetryItems);
    const previous = this.cursors.get(peer);
    const start = previous ? sorted.findIndex(item => compareRetryItems(item, previous) > 0) : 0;
    const index = start < 0 ? 0 : start;
    let examined = 0, charged = 0;
    let last: PeerRetryItem | undefined;
    for (let i = index; i < sorted.length; i++) {
      if (!active()) return;
      const item = sorted[i];
      examined++;
      last = item;
      try {
        const outcome = await attempt(item);
        if (!active()) return;
        if (shouldStopPeerDrain(outcome)) {
          this.cursors.delete(peer);
          return; // genuine network failure: preserve normal peer backoff
        }
        if (outcome !== "skipped") charged++;
      } catch {
        if (!active()) return;
        // A failed local check/result write is not proof of a network
        // failure. Charge it conservatively but let other frames advance.
        charged++;
        report();
      }
      if (examined >= 64 || charged >= 16) {
        if (i + 1 < sorted.length && last) {
          this.cursors.delete(peer);
          this.cursors.set(peer, last);
          if (this.cursors.size > 1024) {
            const oldest = this.cursors.keys().next().value;
            if (oldest !== undefined) this.cursors.delete(oldest);
          }
        } else this.cursors.delete(peer);
        return;
      }
    }
    if (active()) this.cursors.delete(peer);
  }
}
