package com.baurp.trivochat.tor;
import java.net.Socket;
import java.util.HashSet;
import java.util.Set;
import java.util.function.BooleanSupplier;

/** Bounded generation-scoped sockets, not a second message queue. */
final class NativeSocketPool {
    private final int limit;
    private final Set<Socket> active = new HashSet<>();
    private long generation;
    NativeSocketPool(int limit) {
        if (limit < 1) throw new IllegalArgumentException("Socket capacity");
        this.limit = limit;
    }
    synchronized long generation() { return generation; }
    synchronized boolean current(long expected) { return generation == expected; }
    synchronized Socket acquire(long expected, BooleanSupplier ready) {
        if (generation != expected || active.size() >= limit || !ready.getAsBoolean()) return null;
        Socket socket = new Socket();
        active.add(socket);
        return socket;
    }
    synchronized void release(Socket socket) {
        active.remove(socket);
        Socks5Client.closeQuietly(socket);
    }
    synchronized void invalidate() {
        generation++;
        for (Socket socket : active) Socks5Client.closeQuietly(socket);
        active.clear();
    }
}
