package com.baurp.trivochat.tor;

import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;

/** Reopen the existing loopback port without changing the Tor publication. */
final class TorLocalListener {
    private TorLocalListener() { }

    /** A closed original listener still owns its published mapping and may
     * be repaired on the same port. A replacement socket never owns it. */
    static boolean matchesPublication(ServerSocket expected, ServerSocket current, int port) {
        return expected != null && expected == current && port > 0 &&
                expected.getLocalPort() == port;
    }

    static ServerSocket bind(int port) throws IOException {
        if (port < 0 || port > 65535) throw new IOException("Invalid Tor listener port");
        ServerSocket socket = new ServerSocket();
        try {
            socket.setReuseAddress(true);
            socket.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 50);
            return socket;
        } catch (IOException | RuntimeException failure) {
            try { socket.close(); } catch (IOException ignored) { }
            throw failure;
        }
    }
}
