package com.baurp.trivochat.tor;

import static org.junit.Assert.*;
import org.junit.Test;

public final class NativeAckQueueTest {
    private static String onion(char c) {
        char[] chars = new char[56];
        java.util.Arrays.fill(chars, c);
        return new String(chars) + ".onion";
    }
    private final String owner = onion('a'), peer = onion('b');

    @Test public void retriesWithoutBlockingOtherPeers() {
        NativeAckQueue q = new NativeAckQueue();
        assertTrue(q.offer(owner, peer, "one", 0));
        assertTrue(q.offer(owner, peer, "two", 0));
        NativeAckQueue.Entry first = q.take(owner, 0);
        assertEquals("one", first.frame);
        assertNull(q.take(owner, 0));
        q.finish(first, false, 1);
        NativeAckQueue.Entry second = q.take(owner, 1);
        assertEquals("two", second.frame);
        q.finish(second, true, 2);
        assertNull(q.take(owner, 2000));
        assertSame(first, q.take(owner, 2001));
    }
    @Test public void boundsRetriesAndExpiry() {
        NativeAckQueue q = new NativeAckQueue();
        assertTrue(q.offer(owner, peer, "one", 0));
        long now = 0;
        for (int i = 0; i < 5; i++) {
            NativeAckQueue.Entry e = q.take(owner, now);
            assertNotNull(e);
            q.finish(e, false, now);
            now += 2000L << i;
        }
        assertNull(q.take(owner, now));
        assertTrue(q.offer(owner, peer, "old", 0));
        assertNull(q.take(owner, 600000));
    }
    @Test public void deduplicatesAndCapsPendingAndInFlight() {
        NativeAckQueue q = new NativeAckQueue();
        for (int i=0;i<128;i++) assertTrue(q.offer(owner, peer, "frame"+i, 0));
        NativeAckQueue.Entry e = q.take(owner, 0);
        assertTrue(q.offer(owner, peer, e.frame, 0));
        assertFalse(q.offer(owner, peer, "extra", 0));
        q.finish(e, true, 1);
        assertTrue(q.offer(owner, peer, "extra", 1));
    }
    private static final class MemoryStore implements NativeAckQueue.Store {
        byte[] bytes;
        boolean fail;
        public byte[] read() { return bytes == null ? null : bytes.clone(); }
        public void write(byte[] next) throws java.io.IOException {
            if (fail) throw new java.io.IOException("storage unavailable");
            bytes = next.clone();
        }
    }

    @Test public void restoresPendingAndReservedAttemptAfterServiceRestart() throws Exception {
        MemoryStore store = new MemoryStore();
        NativeAckQueue q = new NativeAckQueue(store);
        assertTrue(q.offer(owner, peer, "one", 100));
        assertEquals(1, NativeAckQueue.storedCount(store));
        NativeAckQueue.Entry first = q.take(owner, 100);
        assertNotNull(first);
        q.close();
        NativeAckQueue restarted = new NativeAckQueue(store);
        assertNull(restarted.take(owner, 2099));
        NativeAckQueue.Entry retry = restarted.take(owner, 2100);
        assertNotNull(retry);
        assertEquals(1, retry.attempts);
        restarted.finish(retry, true, 2101);
        assertEquals(0, NativeAckQueue.storedCount(store));
    }

    @Test public void refusesUncommittedOfferOrAttemptAndRecoversStorage() throws Exception {
        MemoryStore store = new MemoryStore();
        NativeAckQueue q = new NativeAckQueue(store);
        store.fail = true;
        assertFalse(q.offer(owner, peer, "one", 100));
        store.fail = false;
        assertTrue(q.offer(owner, peer, "one", 101));
        store.fail = true;
        assertNull(q.take(owner, 101));
        store.fail = false;
        assertNotNull(q.take(owner, 102));
    }

    @Test public void corruptJournalFailsClosedAndClockRollbackExpires() throws Exception {
        MemoryStore store = new MemoryStore();
        store.bytes = new byte[]{1,2,3};
        NativeAckQueue q = new NativeAckQueue(store);
        assertFalse(q.offer(owner, peer, "one", 100));
        assertNull(q.take(owner, 100));
        try { NativeAckQueue.storedCount(store); fail("corrupt journal must not look empty"); }
        catch (java.io.IOException expected) {}
        store.bytes = null;
        assertTrue(q.offer(owner, peer, "one", 100));
        q.close();
        NativeAckQueue restarted = new NativeAckQueue(store);
        assertNull(restarted.take(owner, 99));
        assertEquals(0, NativeAckQueue.storedCount(store));
    }

    @Test public void rejectsBadRoutesAndNeverRestartsClosedWork() {
        NativeAckQueue q = new NativeAckQueue();
        assertFalse(q.offer(owner, "example.com", "one", 0));
        assertFalse(q.offer(owner, owner, "one", 0));
        assertTrue(q.offer(owner, peer, "one", 0));
        assertNull(q.take(onion('c'), 0));
        assertTrue(q.offer(owner, peer, "two", 1));
        NativeAckQueue.Entry e = q.take(owner, 1);
        q.close();
        q.finish(e, false, 2);
        assertNull(q.take(owner, 10000));
        assertFalse(q.offer(owner, peer, "three", 2));
    }
}
