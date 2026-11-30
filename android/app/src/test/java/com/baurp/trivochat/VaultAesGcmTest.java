package com.baurp.trivochat;

import static org.junit.Assert.*;
import org.junit.Test;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

public final class VaultAesGcmTest {
    private SecretKey key() throws Exception {
        KeyGenerator generator = KeyGenerator.getInstance("AES");
        generator.init(256);
        return generator.generateKey();
    }
    private byte[] bytes(String text) {
        return text.getBytes(StandardCharsets.UTF_8);
    }
    @Test public void providerGeneratesDifferentIvsAndRoundTripsUnicode() throws Exception {
        SecretKey key = key();
        byte[] message = bytes("Қазақша 🔒");
        VaultAesGcm.Sealed a = VaultAesGcm.seal(key, message, null, 1024);
        VaultAesGcm.Sealed b = VaultAesGcm.seal(key, message, null, 1024);
        assertEquals(12, a.iv.length);
        assertEquals(message.length + 16, a.ciphertext.length);
        assertFalse(Arrays.equals(a.iv, b.iv));
        assertArrayEquals(message, VaultAesGcm.open(key, a.iv, a.ciphertext, null, 1024));
        assertArrayEquals(message, VaultAesGcm.open(key, b.iv, b.ciphertext, null, 1024));
    }
    @Test public void readsLegacyExplicitIvRecords() throws Exception {
        SecretKey key = key();
        byte[] iv = new byte[12];
        new java.security.SecureRandom().nextBytes(iv);
        Cipher legacy = Cipher.getInstance("AES/GCM/NoPadding");
        legacy.init(Cipher.ENCRYPT_MODE, key, new GCMParameterSpec(128, iv));
        byte[] data = bytes("legacy");
        assertArrayEquals(data, VaultAesGcm.open(key, iv, legacy.doFinal(data), null, 1024));
    }
    @Test public void rejectsChangedContextCiphertextAndKey() throws Exception {
        SecretKey key = key();
        byte[] aad = bytes("schedule-context");
        byte[] data = bytes("message");
        VaultAesGcm.Sealed sealed = VaultAesGcm.seal(key, data, aad, 1024);
        assertArrayEquals(data, VaultAesGcm.open(key, sealed.iv, sealed.ciphertext, aad, 1024));
        assertThrows(Exception.class, () -> VaultAesGcm.open(key, sealed.iv, sealed.ciphertext, bytes("other"), 1024));
        assertThrows(Exception.class, () -> VaultAesGcm.open(key, sealed.iv, sealed.ciphertext, null, 1024));
        assertThrows(Exception.class, () -> VaultAesGcm.open(key(), sealed.iv, sealed.ciphertext, aad, 1024));
        sealed.ciphertext[0] ^= 1;
        assertThrows(Exception.class, () -> VaultAesGcm.open(key, sealed.iv, sealed.ciphertext, aad, 1024));
    }
    @Test public void enforcesPlaintextAndCiphertextBounds() throws Exception {
        SecretKey key = key();
        assertThrows(IllegalArgumentException.class, () -> VaultAesGcm.seal(key, new byte[33], null, 32));
        VaultAesGcm.Sealed sealed = VaultAesGcm.seal(key, new byte[32], null, 32);
        assertThrows(IllegalArgumentException.class, () -> VaultAesGcm.open(key, sealed.iv, sealed.ciphertext, null, 31));
        assertThrows(IllegalArgumentException.class, () -> VaultAesGcm.open(key, new byte[11], sealed.ciphertext, null, 32));
        assertThrows(IllegalArgumentException.class, () -> VaultAesGcm.open(key, sealed.iv, new byte[15], null, 32));
    }
}
