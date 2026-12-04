package com.baurp.trivochat.tor;

import static org.junit.Assert.*;
import org.junit.Test;

public final class TorProvisioningGateTest {
    @Test public void retriesPrePublicationOnlyAndBoundsDuplicateSignals() {
        TorProvisioningGate gate = new TorProvisioningGate();
        long epoch = gate.request();
        assertEquals(-1, gate.request());
        for (long delay : new long[]{3000,6000,12000}) {
            assertEquals(delay, gate.failed(epoch,false));
            assertFalse(gate.finish());
            assertEquals(-1, gate.request());
            assertTrue(gate.releaseRetry(epoch));
            assertEquals(epoch, gate.request());
        }
        assertEquals(-1, gate.failed(epoch,false));
        assertFalse(gate.finish());
        assertEquals(-1, gate.request());
    }

    @Test public void newGenerationKeepsWakeAndRejectsOldRetryOrUncertainAdd() {
        TorProvisioningGate gate = new TorProvisioningGate();
        long old = gate.request();
        gate.invalidate();
        assertFalse(gate.current(old));
        assertEquals(-1,gate.request());
        assertEquals(-1,gate.failed(old,false));
        assertTrue(gate.finish());
        long current = gate.request();
        assertTrue(current != old);
        assertFalse(gate.releaseRetry(old));
        assertEquals(-1,gate.failed(current,true));
        assertFalse(gate.finish());
        assertEquals(-1,gate.request());
        gate.invalidate();
        assertTrue(gate.request() >= 0);
    }
}
