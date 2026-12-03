package com.baurp.trivochat.tor;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/** Pure JVM filename policy for Android AtomicFile's committed base and
 * recoverable legacy backup. A .new file alone is an unfinished write, NOT a
 * durably accepted frame: the sender must retry it.
 */
final class NativeInboundQueueFiles {
    private NativeInboundQueueFiles() {}

    /** Verify the exact persisted bytes, not a string with replacement characters. */
    static String decodeVerifiedFrame(byte[] bytes, String id) throws IOException {
        if (bytes == null || bytes.length == 0 || id == null || !id.matches("[a-f0-9]{64}"))
            throw new IOException("Invalid inbound frame identity");
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(bytes);
            StringBuilder hex = new StringBuilder(64);
            for (byte b : digest) {
                hex.append(Character.forDigit((b >>> 4) & 15, 16));
                hex.append(Character.forDigit(b & 15, 16));
            }
            if (!id.contentEquals(hex)) throw new IOException("Inbound frame hash mismatch");
            return StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(bytes)).toString();
        } catch (NoSuchAlgorithmException error) {
            throw new IOException("SHA-256 unavailable", error);
        }
    }

    static String[] candidateBaseNames(String[] names) {
        Set<String> found = new HashSet<>();
        for (String name : names) {
            if (name == null) continue;
            String base = name.endsWith(".bak")
                    ? name.substring(0, name.length() - 4) : name;
            if (base.matches("[a-f0-9]{64}\\.frame") &&
                    (name.equals(base) || name.equals(base + ".bak"))) {
                found.add(base);
            }
        }
        String[] bases = found.toArray(new String[0]);
        Arrays.sort(bases);
        return bases;
    }
}
