package com.baurp.trivochat.tor;

import java.util.ArrayDeque;
import java.util.Iterator;

/** Bounded service-owned retry queue for already committed delivery ACKs.
 * Contains only sealed frames. Not a persistent user-message outbox.
 * Clock arguments are monotonic elapsed time, never wall-clock time.
 */
public final class NativeAckQueue {
    public static final int MAX_FRAME_CHARS = 16 * 1024;
    private static final int MAX_ENTRIES = 128;
    private static final int MAX_ATTEMPTS = 5;
    private static final long TTL_MS = 10 * 60_000L;
    private final ArrayDeque<Entry> pending = new ArrayDeque<>();
    private Entry inFlight;
    private boolean closed;

    public static final class Entry {
        public final String owner, peer, frame;
        final long created;
        long due;
        int attempts;
        Entry(String owner, String peer, String frame, long now) {
            this.owner = owner;
            this.peer = peer;
            this.frame = frame;
            this.created = now;
            this.due = now;
        }
    }

    public static boolean validRoute(String owner, String peer) {
        return owner != null && peer != null && !owner.equals(peer)
                && owner.matches("[a-z2-7]{56}\\.onion")
                && peer.matches("[a-z2-7]{56}\\.onion");
    }

    private static boolean expired(Entry e, long now) {
        return now < e.created || now - e.created >= TTL_MS;
    }

    public synchronized boolean offer(String owner, String peer, String frame, long now) {
        if (closed || !validRoute(owner, peer) || frame == null || frame.isEmpty()
                || frame.length() > MAX_FRAME_CHARS || now < 0) return false;
        pending.removeIf(e -> expired(e, now));
        if (inFlight != null && inFlight.owner.equals(owner) && inFlight.peer.equals(peer)
                && inFlight.frame.equals(frame)) return true;
        for (Entry e : pending) {
            if (e.owner.equals(owner) && e.peer.equals(peer) && e.frame.equals(frame)) return true;
        }
        if (pending.size() + (inFlight == null ? 0 : 1) >= MAX_ENTRIES) return false;
        pending.addLast(new Entry(owner, peer, frame, now));
        return true;
    }

    public synchronized Entry take(String owner, long now) {
        if (closed || owner == null || inFlight != null) return null;
        Iterator<Entry> iter = pending.iterator();
        while (iter.hasNext()) {
            Entry e = iter.next();
            if (expired(e, now) || !owner.equals(e.owner)) {
                iter.remove();
            } else if (e.due <= now) {
                iter.remove();
                inFlight = e;
                return e;
            }
        }
        return null;
    }

    public synchronized void finish(Entry e, boolean accepted, long now) {
        if (inFlight != e || e == null) return;
        inFlight = null;
        if (closed || accepted || expired(e, now) || ++e.attempts >= MAX_ATTEMPTS) return;
        e.due = now + (2000L << (e.attempts - 1));
        pending.addLast(e);
    }

    public synchronized void close() {
        closed = true;
        pending.clear();
        inFlight = null;
    }
}
