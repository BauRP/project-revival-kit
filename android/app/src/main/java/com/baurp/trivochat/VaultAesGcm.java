package com.baurp.trivochat;

import javax.crypto.Cipher;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Shared native vault codec. AndroidKeyStore must generate the encryption IV
 * itself; supplying an IV fails for keys requiring randomized encryption.
 * Keep the original 12-byte IV / 128-bit tag format for existing records. */
final class VaultAesGcm {
    private static final int IV_BYTES = 12;
    private static final int TAG_BYTES = 16;

    static final class Sealed {
        final byte[] iv;
        final byte[] ciphertext;
        Sealed(byte[] iv, byte[] ciphertext) {
            this.iv = iv;
            this.ciphertext = ciphertext;
        }
    }

    static Sealed seal(SecretKey key, byte[] plaintext, byte[] aad, int maxBytes) throws Exception {
        if (maxBytes < 0 || plaintext.length > maxBytes)
            throw new IllegalArgumentException("Vault plaintext too large");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key);
        byte[] iv = cipher.getIV();
        if (iv == null || iv.length != IV_BYTES)
            throw new IllegalStateException("Unexpected vault IV length");
        if (aad != null) cipher.updateAAD(aad);
        byte[] ciphertext = cipher.doFinal(plaintext);
        if (ciphertext.length != plaintext.length + TAG_BYTES)
            throw new IllegalStateException("Unexpected vault tag length");
        return new Sealed(iv, ciphertext);
    }

    static byte[] open(SecretKey key, byte[] iv, byte[] ciphertext, byte[] aad, int maxBytes) throws Exception {
        if (maxBytes < 0 || iv.length != IV_BYTES || ciphertext.length < TAG_BYTES ||
                (long) ciphertext.length > (long) maxBytes + TAG_BYTES)
            throw new IllegalArgumentException("Invalid vault ciphertext length");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(TAG_BYTES * 8, iv));
        if (aad != null) cipher.updateAAD(aad);
        return cipher.doFinal(ciphertext);
    }

    private VaultAesGcm() {}
}
