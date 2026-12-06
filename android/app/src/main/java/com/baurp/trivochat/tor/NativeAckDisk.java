package com.baurp.trivochat.tor;

import android.content.Context;
import android.util.AtomicFile;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.Arrays;

/** Private, non-backed-up journal; all writes are atomic and verified.
 * Only sealed frames and retry metadata are persisted.
 */
public final class NativeAckDisk implements NativeAckQueue.Store {
    private static final Object LOCK = new Object();
    private final File file;
    public NativeAckDisk(Context context) {
        file = new File(context.getNoBackupFilesDir(), "tor-committed-acks-v1");
    }
    @Override public byte[] read() throws IOException {
        synchronized (LOCK) {
            if (!file.exists() && !new File(file.getPath()+".bak").exists()) return null;
            try (FileInputStream in = new AtomicFile(file).openRead()) {
                long length = in.getChannel().size();
                if (length < 8 || length > NativeAckQueue.MAX_JOURNAL_BYTES)
                    throw new IOException("Invalid ACK journal length");
                byte[] bytes = new byte[(int)length];
                int offset = 0;
                while (offset < bytes.length) {
                    int n = in.read(bytes, offset, bytes.length-offset);
                    if (n <= 0) throw new IOException("Truncated ACK journal");
                    offset += n;
                }
                if (in.read() != -1) throw new IOException("Changed ACK journal length");
                return bytes;
            }
        }
    }
    @Override public byte[] readForCount() throws IOException {
        synchronized (LOCK) {
            // Count admission is stricter than replay. A lone .new was
            // never committed; allow a verified service to replace it on
            // the next offer, but do not use it as proof of an empty queue.
            if (!file.exists() && !new File(file.getPath()+".bak").exists()
                    && new File(file.getPath()+".new").exists())
                throw new IOException("Unresolved ACK journal write");
            return read();
        }
    }
    @Override public void write(byte[] bytes) throws IOException {
        synchronized (LOCK) {
            AtomicFile atomic = new AtomicFile(file);
            FileOutputStream out = null;
            try {
                out = atomic.startWrite();
                out.write(bytes);
                out.getFD().sync();
                atomic.finishWrite(out);
            } catch (IOException failure) {
                if (out != null) atomic.failWrite(out);
                throw failure;
            }
            if (!Arrays.equals(bytes, read())) throw new IOException("ACK journal commit not verified");
        }
    }
    public void clear() throws IOException {
        synchronized (LOCK) {
            new AtomicFile(file).delete();
            if (file.exists() || new File(file.getPath()+".bak").exists()
                    || new File(file.getPath()+".new").exists())
                throw new IOException("Cannot clear ACK journal");
        }
    }
}
