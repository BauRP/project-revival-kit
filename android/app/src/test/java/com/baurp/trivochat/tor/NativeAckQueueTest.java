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

    @Test public void lastReservedAttemptRemainsOutstandingUntilSocketSettles() throws Exception {
        MemoryStore store = new MemoryStore();
        NativeAckQueue q = new NativeAckQueue(store, 3);
        assertTrue(q.offer(owner, peer, "last", 100));
        long now = 100;
        for (int i = 0; i < 4; i++) {
            NativeAckQueue.Entry e = q.take(owner, now);
            assertNotNull(e);
            q.finish(e, false, now);
            now += 2000L << i;
        }
        NativeAckQueue.Entry last = q.take(owner, now);
        assertNotNull(last);
        assertEquals(0, NativeAckQueue.storedCount(store));
        assertEquals(1, q.outstandingCount());
        q.finish(last, true, now);
        assertEquals(0, q.outstandingCount());
        q.close();
        assertThrows(java.io.IOException.class, q::outstandingCount);
    }

    @Test public void refusesIdleEvidenceWhenJournalWriteFailed() throws Exception {
        MemoryStore store = new MemoryStore();
        NativeAckQueue q = new NativeAckQueue(store);
        assertTrue(q.offer(owner, peer, "ack", 100));
        NativeAckQueue.Entry e = q.take(owner, 100);
        store.fail = true;
        q.finish(e, true, 101);
        assertThrows(java.io.IOException.class, q::outstandingCount);
        store.fail = false;
        assertNull(q.take(owner, 102));
        assertEquals(0, q.outstandingCount());
    }

    @Test public void unresolvedUncommittedWriteBlocksCountButNotVerifiedServiceRecovery() throws Exception {
        final boolean[] orphan = {true};
        MemoryStore backing = new MemoryStore();
        NativeAckQueue.Store store = new NativeAckQueue.Store() {
            public byte[] read() { return backing.read(); }
            public byte[] readForCount() throws java.io.IOException {
                if (orphan[0]) throw new java.io.IOException("unresolved");
                return read();
            }
            public void write(byte[] bytes) throws java.io.IOException {
                backing.write(bytes); orphan[0] = false;
            }
        };
        NativeAckQueue q = new NativeAckQueue(store);
        assertThrows(java.io.IOException.class, q::outstandingCount);
        assertTrue(q.offer(owner, peer, "new", 100));
        assertEquals(1, q.outstandingCount());
    }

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

    @Test public void parallelServiceRetriesIsolatePeersAndPreserveEveryReservation() throws Exception {
        MemoryStore store = new MemoryStore();
        NativeAckQueue q = new NativeAckQueue(store, 3);
        String p2 = onion('c'), p3 = onion('d'), p4 = onion('e');
        assertTrue(q.offer(owner, peer, "slow", 100));
        assertTrue(q.offer(owner, peer, "same-peer", 100));
        assertTrue(q.offer(owner, p2, "fast", 100));
        assertTrue(q.offer(owner, p3, "third", 100));
        assertTrue(q.offer(owner, p4, "fourth", 100));
        NativeAckQueue.Entry slow = q.take(owner, 100);
        NativeAckQueue.Entry fast = q.take(owner, 100);
        NativeAckQueue.Entry third = q.take(owner, 100);
        assertEquals("slow", slow.frame);
        assertEquals("fast", fast.frame);
        assertEquals("third", third.frame);
        assertNull(q.take(owner, 100));
        assertTrue(q.offer(owner, peer, "slow", 100));
        assertEquals(5, NativeAckQueue.storedCount(store));
        q.finish(fast, true, 101);
        NativeAckQueue.Entry fourth = q.take(owner, 101);
        assertEquals("fourth", fourth.frame);
        q.close();
        q.finish(slow, true, 102); // old worker cannot modify journal
        NativeAckQueue restarted = new NativeAckQueue(store, 3);
        assertEquals(4, NativeAckQueue.storedCount(store));
        assertEquals("same-peer", restarted.take(owner, 102).frame);
        assertEquals("third", restarted.take(owner, 2100).frame);
        assertEquals("fourth", restarted.take(owner, 2101).frame);
        assertNull(restarted.take(owner, 2101));
    }

    @Test public void failedSecondReservationDoesNotLoseFirstOrOpenSocketAdmission() throws Exception {
        MemoryStore store = new MemoryStore();
        NativeAckQueue q = new NativeAckQueue(store, 3);
        assertTrue(q.offer(owner, peer, "first", 100));
        assertTrue(q.offer(owner, onion('c'), "second", 100));
        NativeAckQueue.Entry first = q.take(owner, 100);
        store.fail = true;
        assertNull(q.take(owner, 100));
        assertEquals(2, NativeAckQueue.storedCount(store));
        store.fail = false;
        NativeAckQueue.Entry second = q.take(owner, 101);
        assertNotNull(second);
        assertEquals("second", second.frame);
        q.finish(second, true, 102);
        q.finish(first, true, 103);
        assertEquals(0, NativeAckQueue.storedCount(store));
    }

    @Test public void revokedAdmissionPreservesAttemptBudgetAcrossRestart() throws Exception {
        MemoryStore store = new MemoryStore();
        NativeAckQueue q = new NativeAckQueue(store, 3);
        assertTrue(q.offer(owner, peer, "ack", 100));
        long now = 100;
        for (int i = 0; i < 8; i++) {
            NativeAckQueue.Entry e = q.take(owner, now);
            assertNotNull(e);
            assertEquals(0, e.attempts);
            q.deferBeforeSend(e, now);
            assertNull(q.take(owner, now));
            now += 2000;
        }
        q.close();
        NativeAckQueue restarted = new NativeAckQueue(store);
        NativeAckQueue.Entry next = restarted.take(owner, now);
        assertNotNull(next);
        assertEquals(0, next.attempts);
        restarted.finish(next, false, now);
        assertEquals(1, restarted.take(owner, now + 2000).attempts);
    }

    @Test public void deferredReservationDoesNotDisturbOtherFlightsOrReviveExpiredAck() throws Exception {
        MemoryStore store = new MemoryStore();
        NativeAckQueue q = new NativeAckQueue(store, 3);
        assertTrue(q.offer(owner, peer, "a", 100));
        assertTrue(q.offer(owner, onion('c'), "b", 100));
        NativeAckQueue.Entry a = q.take(owner, 100), b = q.take(owner, 100);
        q.deferBeforeSend(a, 101);
        q.finish(b, true, 102);
        assertEquals(1, NativeAckQueue.storedCount(store));
        NativeAckQueue.Entry later = q.take(owner, 2101);
        assertSame(a, later);
        q.deferBeforeSend(later, 600100);
        assertEquals(0, NativeAckQueue.storedCount(store));
        assertNull(q.take(owner, 600101));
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
