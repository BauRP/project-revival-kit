package com.baurp.trivochat.tor;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;
import java.io.IOException;
import java.net.ServerSocket;
import java.net.Socket;
import org.junit.Test;

public final class TorLocalListenerTest {
    @Test public void reopensPublishedPortAfterListenerFailure() throws Exception {
        int port;
        try (ServerSocket original = TorLocalListener.bind(0)) {
            port = original.getLocalPort();
            assertTrue(original.getInetAddress().isLoopbackAddress());
        }
        try (ServerSocket repaired = TorLocalListener.bind(port);
             Socket client = new Socket("127.0.0.1", port)) {
            repaired.setSoTimeout(2000);
            try (Socket accepted = repaired.accept()) {
                assertEquals(port, repaired.getLocalPort());
                assertTrue(accepted.getInetAddress().isLoopbackAddress());
            }
        }
    }

    @Test public void publicationStillOwnsFailedOriginalButNeverReplacement() throws Exception {
        try (ServerSocket original = TorLocalListener.bind(0)) {
            int port = original.getLocalPort();
            original.close();
            assertTrue(TorLocalListener.matchesPublication(original, original, port));
            try (ServerSocket replacement = TorLocalListener.bind(port)) {
                assertTrue(!TorLocalListener.matchesPublication(original, replacement, port));
                assertTrue(!TorLocalListener.matchesPublication(original, null, port));
                assertTrue(!TorLocalListener.matchesPublication(original, original, 0));
            }
        }
    }

    @Test public void rejectsInvalidPortAndDoesNotReplaceLiveListener() throws Exception {
        try { TorLocalListener.bind(-1); fail("Invalid port accepted"); }
        catch (IOException expected) { }
        try (ServerSocket original = TorLocalListener.bind(0)) {
            try (ServerSocket duplicate = TorLocalListener.bind(original.getLocalPort())) {
                fail("Existing listener replaced");
            } catch (IOException expected) { }
            assertTrue(!original.isClosed());
        }
    }
}
