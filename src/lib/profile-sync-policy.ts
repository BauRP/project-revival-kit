/** Local profile synchronization metadata. The signed profile payload and
 * recipient-side monotonic timestamps remain unchanged. */
export function chooseProfileQueueAction(
  pending: readonly { id: string; profileRevision?: number }[], revision: number,
): { reuseId?: string; retireIds: string[] } {
  if (!Number.isSafeInteger(revision) || revision <= 0)
    throw new Error("Invalid local profile revision");
  let newest: { id: string; profileRevision?: number } | undefined;
  for (const row of pending) {
    const value = row.profileRevision;
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= revision &&
        (!newest || value > newest.profileRevision!)) newest = row;
  }
  if (newest) return { reuseId: newest.id, retireIds: [] };
  return { retireIds: pending.map(row => row.id) };
}

/** Bounded reconnect suppression. A newer local revision is never delayed
 * by a previous revision's cooldown; errors can release only their own claim. */
export class ProfileReconnectGate {
  private readonly entries = new Map<string, { revision: number; at: number }>();
  begin(peer: string, revision: number, now: number): boolean {
    if (!peer || !Number.isSafeInteger(revision) || revision <= 0 ||
        !Number.isSafeInteger(now) || now <= 0) return false;
    const prior = this.entries.get(peer);
    if (prior && (prior.revision > revision ||
        (prior.revision === revision && now >= prior.at && now - prior.at < 60_000))) return false;
    this.entries.delete(peer);
    this.entries.set(peer, { revision, at: now });
    if (this.entries.size > 1024) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return true;
  }
  failed(peer: string, revision: number): void {
    if (this.entries.get(peer)?.revision === revision) this.entries.delete(peer);
  }
}

/** An opaque profile frame may only be shipped for the current authenticated
 * local revision. Missing/corrupt/future state must not authorize disclosure. */
export function profileRetryDecision(queuedRevision: unknown, currentRevision: unknown):
  "send" | "replace" | "hold" {
  if (typeof currentRevision !== "number" || !Number.isSafeInteger(currentRevision) || currentRevision <= 0)
    return "hold";
  if (queuedRevision === undefined) return "replace";
  if (typeof queuedRevision !== "number" || !Number.isSafeInteger(queuedRevision) || queuedRevision <= 0 ||
      queuedRevision > currentRevision) return "hold";
  return queuedRevision === currentRevision ? "send" : "replace";
}
