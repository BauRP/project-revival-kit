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
