import { onionOnStatus, onionOnConnectionChange } from "./onion-engine";
import { isTorNativeAvailable } from "./tor-native";
import { createTorReadinessObserver } from "./tor-status-policy";
import { recoverPendingReactionSync, subscribeReactionRecoveryWake } from "./reactions";
import { createReactionRecoveryLoop } from "./reaction-recovery-loop";
import { subscribeOutboundPermissionChanges } from "./privacy-change-signal";
import { watchTransportResume } from "./transport-startup";
import { subscribeContactMembershipChanges } from "./contact-membership-policy";

/** Recover pending durable reaction events without reopening a conversation. */
export function startReactionRecoveryMonitor(self: string): () => void {
  if (!isTorNativeAvailable()) return () => {};
  const loop = createReactionRecoveryLoop(
    active => recoverPendingReactionSync(active, self),
    () => console.warn("[reactions] recovery deferred"),
  );
  const offStatus = onionOnStatus(createTorReadinessObserver(owner => loop.setReady(owner === self), self));
  const offPeer = onionOnConnectionChange((_peer, connected) => {
    if (connected) loop.wake();
  });
  const offPermission = subscribeOutboundPermissionChanges(loop.wake);
  const offMembership=subscribeContactMembershipChanges(({added})=>{if(added)loop.wake();});
  const offLocalFailure=subscribeReactionRecoveryWake(loop.wake);
  // A verified ready session can survive a short network interruption.
  // Wake pending local intents on return/foreground, with existing backoff.
  const stopResume=typeof document!=="undefined"&&typeof window!=="undefined"?
    watchTransportResume(document,window,loop.wake):()=>{};
  const timer = setInterval(loop.wake, 60_000);
  return () => {
    loop.stop();
    clearInterval(timer);
    offStatus();
    offPeer();
    offPermission();
    offMembership();
    offLocalFailure();
    stopResume();
  };
}
