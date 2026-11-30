package com.baurp.trivochat.tor;

import java.util.ArrayDeque;
import java.util.Iterator;
import java.io.IOException;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.util.ArrayList;
import java.util.List;

/** Bounded service-owned retry queue for already committed delivery ACKs.
 * Contains only sealed frames. Not a persistent user-message outbox.
 * Persistent instances use wall-clock expiry across service/process restart.
 * Clock rollback before creation discards the affected entry.
 */
public final class NativeAckQueue {
    public static final int MAX_FRAME_CHARS = 16 * 1024;
    private static final int MAX_ENTRIES = 128;
    private static final int MAX_ATTEMPTS = 5;
    private static final long TTL_MS = 10 * 60_000L;
    private final ArrayDeque<Entry> pending = new ArrayDeque<>();
    private Entry inFlight;
    private boolean closed;
    private boolean loaded;
    private boolean dirty;
    private long flightStarted;
    private final Store store;
    public static final int MAX_JOURNAL_BYTES = 3 * 1024 * 1024;
    public interface Store {
        byte[] read() throws IOException;
        void write(byte[] bytes) throws IOException;
    }
    public NativeAckQueue() { this(null); }
    public NativeAckQueue(Store store) { this.store = store; }

    private boolean load() {
        if (loaded) return true;
        try {
            if (store != null) pending.addAll(decode(store.read()));
            loaded = true;
            return true;
        } catch (IOException | RuntimeException failure) { return false; }
    }

    private boolean flush() {
        if (store == null) { dirty = false; return true; }
        try {
            List<Entry> snapshot = new ArrayList<>(pending);
            if (inFlight != null) {
                Entry reserved = new Entry(inFlight.owner, inFlight.peer, inFlight.frame, inFlight.created);
                reserved.attempts = inFlight.attempts + 1;
                reserved.due = flightStarted + (2000L << inFlight.attempts);
                if (reserved.attempts < MAX_ATTEMPTS) snapshot.add(reserved);
            }
            store.write(encode(snapshot));
            dirty = false;
            return true;
        } catch (IOException | RuntimeException failure) { dirty = true; return false; }
    }

    static byte[] encode(List<Entry> entries) throws IOException {
        if (entries.size() > MAX_ENTRIES) throw new IOException("ACK journal capacity");
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (DataOutputStream out = new DataOutputStream(bytes)) {
            out.writeInt(0x54414331); // TAC1
            out.writeInt(entries.size());
            for (Entry e : entries) {
                out.writeUTF(e.owner); out.writeUTF(e.peer); out.writeUTF(e.frame);
                out.writeLong(e.created); out.writeLong(e.due); out.writeInt(e.attempts);
            }
        }
        if (bytes.size() > MAX_JOURNAL_BYTES) throw new IOException("ACK journal too large");
        return bytes.toByteArray();
    }

    static List<Entry> decode(byte[] bytes) throws IOException {
        List<Entry> result = new ArrayList<>();
        if (bytes == null) return result;
        if (bytes.length > MAX_JOURNAL_BYTES) throw new IOException("ACK journal too large");
        try (DataInputStream in = new DataInputStream(new ByteArrayInputStream(bytes))) {
            if (in.readInt() != 0x54414331) throw new IOException("Unknown ACK journal");
            int count = in.readInt();
            if (count < 0 || count > MAX_ENTRIES) throw new IOException("ACK journal count");
            for (int j = 0; j < count; j++) {
                String owner = in.readUTF(), peer = in.readUTF(), frame = in.readUTF();
                long created = in.readLong(), due = in.readLong(); int attempts = in.readInt();
                if (!validRoute(owner, peer) || frame.isEmpty() || frame.length() > MAX_FRAME_CHARS
                        || created < 0 || due < created || attempts < 0 || attempts >= MAX_ATTEMPTS)
                    throw new IOException("Invalid ACK journal record");
                Entry e = new Entry(owner, peer, frame, created);
                e.due = due; e.attempts = attempts; result.add(e);
            }
            if (in.read() != -1) throw new IOException("Trailing ACK journal bytes");
        }
        return result;
    }

    public static int storedCount(Store store) throws IOException { return decode(store.read()).size(); }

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
        if (!load() || (dirty && !flush())) return false;
        pending.removeIf(e -> expired(e, now));
        if (inFlight != null && inFlight.owner.equals(owner) && inFlight.peer.equals(peer)
                && inFlight.frame.equals(frame)) return true;
        for (Entry e : pending) {
            if (e.owner.equals(owner) && e.peer.equals(peer) && e.frame.equals(frame)) return true;
        }
        if (pending.size() + (inFlight == null ? 0 : 1) >= MAX_ENTRIES) return false;
        Entry added = new Entry(owner, peer, frame, now);
        pending.addLast(added);
        if (flush()) return true;
        pending.remove(added);
        return false;
    }

    public synchronized Entry take(String owner, long now) {
        if (closed || owner == null || inFlight != null || !load() || (dirty && !flush())) return null;
        boolean removed = false;
        Iterator<Entry> iter = pending.iterator();
        while (iter.hasNext()) {
            Entry e = iter.next();
            if (expired(e, now) || !owner.equals(e.owner)) {
                iter.remove(); removed = true;
            } else if (e.due <= now) {
                iter.remove();
                inFlight = e;
                flightStarted = now;
                if (flush()) return e;
                inFlight = null;
                pending.addFirst(e);
                return null;
            }
        }
        if (removed) flush();
        return null;
    }

    public synchronized void finish(Entry e, boolean accepted, long now) {
        if (inFlight != e || e == null) return;
        inFlight = null;
        if (!closed && !accepted && !expired(e, now) && ++e.attempts < MAX_ATTEMPTS) {
            e.due = now + (2000L << (e.attempts - 1));
            pending.addLast(e);
        }
        if (!closed) flush();
    }

    public synchronized void close() {
        // The durable snapshot already includes any reserved attempt.
        // Never erase it on an ordinary service stop.
        if (loaded && dirty) flush();
        closed = true;
        pending.clear();
        inFlight = null;
    }
}
