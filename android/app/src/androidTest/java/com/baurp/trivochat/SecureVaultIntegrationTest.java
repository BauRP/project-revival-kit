package com.baurp.trivochat;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import org.junit.Test;
import org.junit.runner.RunWith;
import java.util.UUID;
import java.security.SecureRandom;
import java.util.Arrays;
import javax.crypto.SecretKey;
import static org.junit.Assert.*;

/** Actual AndroidKeyStore, using only disposable random test aliases. */
@RunWith(AndroidJUnit4.class)
public class SecureVaultIntegrationTest {
    @Test public void localVaultAuthenticatesAndErasesIndependentKeystoreKeys() throws Exception {
        String identity = "trivo-ci-identity-" + UUID.randomUUID();
        String data = "trivo-ci-data-" + UUID.randomUUID();
        byte[] raw = new byte[32];
        new SecureRandom().nextBytes(raw);
        try {
            SecretKey identityKey = SecureVaultPlugin.generateKeystoreKey(identity);
            SecretKey dataKey = SecureVaultPlugin.generateKeystoreKey(data);
            assertNull(dataKey.getEncoded());
            VaultAesGcm.Sealed wrapped = VaultAesGcm.seal(dataKey, raw, null, 128);
            VaultAesGcm.Sealed second = VaultAesGcm.seal(dataKey, raw, null, 128);
            assertFalse(Arrays.equals(wrapped.iv, second.iv));
            byte[] opened = VaultAesGcm.open(SecureVaultPlugin.requireExistingKey(data),
                    wrapped.iv, wrapped.ciphertext, null, 128);
            try { assertArrayEquals(raw, opened); }
            finally { Arrays.fill(opened, (byte) 0); }
            try {
                VaultAesGcm.open(identityKey, wrapped.iv, wrapped.ciphertext, null, 128);
                fail("Independent identity key must not decrypt local data");
            } catch (java.security.GeneralSecurityException expected) { /* authenticated failure */ }
            SecureVaultPlugin.deleteKeystoreAlias(data);
            SecureVaultPlugin.deleteKeystoreAlias(data); // retry is idempotent
            try {
                SecureVaultPlugin.requireExistingKey(data);
                fail("Deleted key must never be recreated on open");
            } catch (IllegalStateException expected) { /* missing alias */ }
            assertNotNull(SecureVaultPlugin.requireExistingKey(identity));
        } finally {
            Arrays.fill(raw, (byte) 0);
            try { SecureVaultPlugin.deleteKeystoreAlias(data); }
            finally { SecureVaultPlugin.deleteKeystoreAlias(identity); }
        }
    }
}
