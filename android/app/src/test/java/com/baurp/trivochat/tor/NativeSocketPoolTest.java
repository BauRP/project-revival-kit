package com.baurp.trivochat.tor;
import java.net.Socket;
import org.junit.Test;
import static org.junit.Assert.*;
public final class NativeSocketPoolTest {
    @Test public void closesOldSocketsAndRejectsQueuedRequestsAfterReconnect() {
        NativeSocketPool pool = new NativeSocketPool(2);
        long old = pool.generation();
        Socket a = pool.acquire(old, () -> true);
        Socket b = pool.acquire(old, () -> true);
        assertNotNull(a);
        assertNotNull(b);
        assertNull(pool.acquire(old, () -> true));
        pool.invalidate();
        assertTrue(a.isClosed());
        assertTrue(b.isClosed());
        assertFalse(pool.current(old));
        assertNull(pool.acquire(old, () -> true));
        long fresh = pool.generation();
        assertNull(pool.acquire(fresh, () -> false));
        Socket c = pool.acquire(fresh, () -> true);
        assertNotNull(c);
        pool.release(a);
        assertFalse(c.isClosed());
        pool.release(c);
        assertTrue(c.isClosed());
    }
}
