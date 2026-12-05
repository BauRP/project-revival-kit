import { onionOnStatus, onionOnConnectionChange } from "./onion-engine";
import { isTorNativeAvailable } from "./tor-native";
import { createTorReadinessObserver } from "./tor-status-policy";
import { recoverPendingReactionSync } from "./reactions";
import { createReactionRecoveryLoop } from "./reaction-recovery-loop";

/** Recover pending durable reaction events without reopening a conversation. */
export function startReactionRecoveryMonitor(self: string): () => void {
  if (!isTorNativeAvailable()) return () => {};
  const loop = createReactionRecoveryLoop(
    active => recoverPendingReactionSync(active, self),
    () => console.warn("[reactions] recovery deferred"),
  );
  const offStatus = onionOnStatus(createTorReadinessObserver(owner => loop.setReady(owner === self), self));
  const offPeer = onionOnConnectionChange((_peer, connected) => {
    if (connected) loop.tick();
  });
  const timer = setInterval(loop.tick, 60_000);
  return () => {
    loop.stop();
    clearInterval(timer);
    offStatus();
    offPeer();
  };
}
