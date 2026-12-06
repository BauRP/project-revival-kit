/** Local invalidation only: no peer identity or message content. */
const listeners = new Set<() => void>();
export function subscribePrivacyChanges(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function publishPrivacyChange(): void {
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* committed state remains authoritative */ }
  }
}

/** Explicit successful unblock is a separate wake, not authorization to send.
 * No peer identity or content crosses this process-local signal. */
const outboundPermissionListeners = new Set<() => void>();
export function subscribeOutboundPermissionChanges(listener: () => void): () => void {
  outboundPermissionListeners.add(listener);
  return () => { outboundPermissionListeners.delete(listener); };
}
export function publishOutboundPermissionChange(): void {
  for (const listener of [...outboundPermissionListeners]) {
    try { listener(); } catch { /* settings commit is already durable */ }
  }
}
