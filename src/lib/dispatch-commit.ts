import { duplicateMessageMatches, type InboundIdentityMessage } from "./inbound-identity";
import { isMessageWithinRetention } from "./message-retention";

/** A durable acknowledgement is evidence of an accepted, persisted event.
 * Invalid/unrecognized payloads must NOT be marked delivered to the sender.
 * A duplicate is accepted but should not re-trigger UI side effects.
 */
export type DispatchCommitResult = "committed" | "duplicate" | "rejected";

export function shouldAckDispatch(result: DispatchCommitResult): boolean {
  return result !== "rejected";
}

export function shouldNotifyDispatch(result: DispatchCommitResult): boolean {
  return result === "committed";
}

export function isValidDispatchId(id: unknown): id is string {
  return typeof id === "string" && id.length >= 1 && id.length <= 128 &&
    !/[\u0000-\u001f\u007f]/.test(id);
}

/** A reused dispatch ID must never silently redirect an in-flight encrypted
 * frame to another peer or a different event category.
 */
export function sameOutgoingDispatchRoute(
  expected: { peer: string; kind: string },
  actual: { peer: string; kind: string },
): boolean {
  return expected.peer === actual.peer && expected.kind === actual.kind;
}

/** Decide only after authenticating the current private body and reading the
 * deletion marker, message and outbox in the same write transaction. */
export function planOutgoingTextCommit(
  incoming: InboundIdentityMessage,
  existing: (InboundIdentityMessage & { status: string }) | undefined,
  queued: { peer: string; kind: string } | undefined,
  deleted: boolean,
  now = Date.now(),
): "insert-both" | "insert-frame" | "retry" | "delivered" {
  if (deleted || !isMessageWithinRetention(incoming, now) ||
      (existing && !isMessageWithinRetention(existing, now)))
    throw new Error("Message removed or expired before enqueue");
  if (queued && (!existing || queued.peer !== incoming.to || queued.kind !== "text_message"))
    throw new Error("Outgoing frame has no matching message or route");
  if (!existing) return "insert-both";
  if (!duplicateMessageMatches(existing, incoming))
    throw new Error("Outbound message ID collision");
  if (existing.status === "delivered" || existing.status === "read") return "delivered";
  return queued ? "retry" : "insert-frame";
}

/** A durable handoff must not hold its caller's queue on remote socket I/O.
 * Only a prior authenticated delivery or a real socket result can return true. */
export async function finishCommittedTextDispatch(
  alreadyDelivered: boolean, queueOnly: boolean,
  attempt: () => Promise<boolean>, onError: () => void,
): Promise<boolean> {
  if (alreadyDelivered) return true;
  if (queueOnly) return false;
  try { return await attempt(); }
  catch { onError(); return false; }
}

/** Scheduled callers recheck the exact encrypted row and current recipient
 * policy after asynchronous preparation, outside the Dexie transaction.
 * Cancellation tombstones remain the authoritative atomic final gate. */
export async function assertTextHandoffAllowed(guard?: () => Promise<boolean>): Promise<void> {
  if (guard && !await guard()) throw new Error("Scheduled handoff no longer authorized");
}


/** Final synchronous admission for a NEW scheduled history/frame write.
 * A clock rollback between the async authority check and Dexie commit
 * must not release a future message. Ordinary live messages are unaffected. */
export function assertScheduledCommitDue(timestamp:number,now=Date.now()):void{
  if(!Number.isSafeInteger(timestamp)||timestamp<=0||
      !Number.isSafeInteger(now)||now<timestamp)
    throw new Error("Scheduled handoff is not due");
}

/** A scheduled local-only message uses the same authenticated identity
 * contract as a Tor text handoff, but has no network frame. Reuse an exact
 * existing body; never overwrite a conflicting or expired local record. */
export function planLocalScheduledTextCommit(
  incoming: InboundIdentityMessage,
  existing: InboundIdentityMessage | undefined,
  deleted: boolean,
  now = Date.now(),
): "insert" | "existing" {
  if (deleted || !isMessageWithinRetention(incoming, now) ||
      (existing && !isMessageWithinRetention(existing, now)))
    throw new Error("Scheduled local message removed or expired");
  if (!existing) {
    assertScheduledCommitDue(incoming.timestamp,now);
    return "insert";
  }
  if (!duplicateMessageMatches(existing, incoming) ||
      !duplicateMessageMatches(incoming, existing))
    throw new Error("Scheduled local message ID collision");
  return "existing";
}
