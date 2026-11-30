/** Single-flight, readiness-aware recovery. No periodic work while stopped
 * or disconnected; no independent transmission of uncommitted data. */
export function createReactionRecoveryLoop(
  recover: (active: () => boolean) => Promise<unknown>,
  onError: (error: unknown) => void,
) {
  let active = true;
  let ready = false;
  let running = false;
  let pending = false;
  const allowed = () => active && ready;
  const tick = () => {
    if (!allowed()) return;
    if (running) { pending = true; return; }
    running = true;
    void Promise.resolve().then(() => {
      if (allowed()) return recover(allowed);
    }).catch(onError).finally(() => {
      running = false;
      if (pending) {
        pending = false;
        tick();
      }
    });
  };
  return {
    tick,
    setReady(next: boolean) {
      if (!active || next === ready) return;
      ready = next;
      if (ready) tick();
      else pending = false;
    },
    stop() { active = false; ready = false; pending = false; },
  };
}
