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
  let generation = 0;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const cancelRetry = () => {
    if (retry !== undefined) clearTimeout(retry);
    retry = undefined;
  };
  const allowed = () => active && ready;
  const tick = () => {
    if (!allowed()) return;
    if (running) { pending = true; return; }
    cancelRetry();
    running = true;
    const revision = generation;
    const current = () => allowed() && revision === generation;
    void Promise.resolve().then(() => {
      if (current()) return recover(current);
    }).then(() => {
      if (current()) failures = 0;
    }).catch(error => {
      if (!current()) return;
      onError(error);
      // Wake requests accumulated during this failed generation are covered
      // by the retry timer, not an immediate second failed storage scan.
      pending = false;
      const delay = Math.min(60_000, 5_000 * 2 ** Math.min(failures++, 4));
      retry = setTimeout(() => {
        retry = undefined;
        if (current()) tick();
      }, delay);
    }).finally(() => {
      running = false;
      if (pending) {
        pending = false;
        tick();
      }
    });
  };
  return {
    tick,
    /** External wakes must not defeat the bounded retry after a failed scan. */
    wake() { if (retry === undefined) tick(); },
    setReady(next: boolean) {
      if (!active || next === ready) return;
      ready = next;
      generation++;
      cancelRetry();
      failures = 0;
      if (ready) tick();
      else pending = false;
    },
    stop() { active = false; ready = false; pending = false; generation++; cancelRetry(); },
  };
}
