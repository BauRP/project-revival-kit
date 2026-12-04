package com.baurp.trivochat.tor;

/** One provisioning flight, bounded pre-ADD retries, and generation-fenced
 * wakeups. Caller serializes transitions under its service monitor. */
final class TorProvisioningGate {
    private long generation;
    private boolean busy, pending, waiting, blocked;
    private int failures;

    long request() {
        if (waiting || blocked) return -1;
        if (busy) { pending = true; return -1; }
        busy = true;
        pending = false;
        return generation;
    }

    boolean current(long expected) { return expected == generation; }

    void invalidate() {
        generation++;
        pending = waiting = blocked = false;
        failures = 0;
        // The old worker still owns the one flight until its finally runs.
    }

    long failed(long expected, boolean publicationStarted) {
        if (!current(expected)) return -1;
        pending = false;
        long delay = publicationStarted ? -1 : TorReconnectPolicy.delayMs(++failures);
        waiting = delay >= 0;
        blocked = !waiting;
        return delay;
    }

    boolean releaseRetry(long expected) {
        if (!current(expected) || !waiting) return false;
        waiting = false;
        return true;
    }

    boolean finish() {
        busy = false;
        boolean wake = pending && !waiting && !blocked;
        pending = false;
        return wake;
    }
}
