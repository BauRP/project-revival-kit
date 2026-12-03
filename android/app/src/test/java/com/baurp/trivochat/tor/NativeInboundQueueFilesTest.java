package com.baurp.trivochat.tor;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

import org.junit.Test;

/** Runs on the JVM in CI, no emulator or Android runtime required. */
public final class NativeInboundQueueFilesTest {
    private static final String A = "a".repeat(64) + ".frame";
    private static final String B = "b".repeat(64) + ".frame";

    @Test public void recognizesCommittedAndRecoverableBackupOnce() {
        assertArrayEquals(new String[] { A, B },
                NativeInboundQueueFiles.candidateBaseNames(new String[] {
                        B + ".bak", A, B, A + ".bak"
                }));
    }

    @Test public void neverReplaysUncommittedNewFile() {
        assertArrayEquals(new String[0],
                NativeInboundQueueFiles.candidateBaseNames(new String[] {
                        A + ".new", B + ".new", "pending.tmp",
                        "lost.frame", "x".repeat(64) + ".frame.tmp"
                }));
    }

    @Test public void rejectsPathTraversalAndUntrustedNames() {
        assertArrayEquals(new String[] { B },
                NativeInboundQueueFiles.candidateBaseNames(new String[] {
                        "../" + A, A + ".bak.bak", A.toUpperCase(),
                        B, "not-a-hash.frame", null
                }));
    }

    @Test public void countsBackupOnlyFramesWithoutDuplicatingIds() {
        assertArrayEquals(new String[] { A },
                NativeInboundQueueFiles.candidateBaseNames(new String[] {
                        A + ".bak", A + ".bak", A + ".new"
                }));
    }

    private static String hash(byte[] bytes) throws Exception {
        StringBuilder hex = new StringBuilder();
        for (byte b : MessageDigest.getInstance("SHA-256").digest(bytes))
            hex.append(String.format(java.util.Locale.ROOT, "%02x", b & 0xff));
        return hex.toString();
    }

    @Test public void verifiesExactBytesAndStrictUtf8() throws Exception {
        byte[] valid = "{\"message\":\"Привет\"}".getBytes(StandardCharsets.UTF_8);
        assertEquals("{\"message\":\"Привет\"}", NativeInboundQueueFiles.decodeVerifiedFrame(valid, hash(valid)));
        byte[] invalid = {(byte) 0xc0, (byte) 0x80};
        String invalidHash = hash(invalid);
        assertThrows(IOException.class, () -> NativeInboundQueueFiles.decodeVerifiedFrame(invalid, invalidHash));
        String validHash = hash(valid);
        valid[0] ^= 1;
        assertThrows(IOException.class, () -> NativeInboundQueueFiles.decodeVerifiedFrame(valid, validHash));
    }
}
