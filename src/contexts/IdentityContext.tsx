import { createContext, useContext, useState, useEffect, ReactNode, useCallback } from "react";
import { getOrCreateIdentity, getKeyFingerprint, eraseIdentityVault, type IdentityKeys } from "@/lib/crypto";
import { getOrCreateUserId } from "@/lib/identity";
import { migrateLegacyMessages } from "@/lib/p2p";
import { recoverPendingReactionSync } from "@/lib/reactions";
import { scrubLegacyHiddenMessageBodies } from "@/lib/hidden-message-migration";
import { recoverInbox, onionStopForAccountDeletion, onionClearNativeInboxForAccountDeletion } from "@/lib/onion-engine";
import { runAccountWipe } from "@/lib/account-wipe";
import { closeNotificationsForAccountWipe } from "@/lib/notifications";
import { nukeAllData } from "@/lib/storage";
import { safeStorage } from "@/lib/safe-storage";
import { reportFatalError } from "@/lib/boot-guard";
import { startAutomaticBackupMonitor, pauseAutomaticBackupsForWipe } from "@/lib/auto-backup";
import { startNetworkNoise, stopNetworkNoise } from "@/lib/stealth";
import { isNative } from "@/lib/platform";
import { startMessageRetentionMonitor, stopMessageRetentionForWipe } from "@/lib/message-retention";
import { startChatPreferenceMigration, stopChatPreferenceMigrationForWipe } from "@/lib/chat-preference-migration";
import { startScheduledOutbox,suspendScheduledOutboxForTransfer } from "@/lib/outbox";

interface IdentityContextType {
  identity: IdentityKeys | null;
  userId: string;
  fingerprint: string;
  isLoading: boolean;
  stealthMode: boolean;
  toggleStealth: () => void;
  deleteAccount: () => Promise<void>;
}

const IdentityContext = createContext<IdentityContextType | undefined>(undefined);

export const IdentityProvider = ({ children }: { children: ReactNode }) => {
  const [identity, setIdentity] = useState<IdentityKeys | null>(null);
  const [userId, setUserId] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [stealthMode, setStealthMode] = useState(() => safeStorage.get("trivo-stealth") === "true");

  useEffect(() => {
    let cancelled = false;
    let initTimer: number | undefined;

    const initIdentity = async () => {
      try {
        const keys = await getOrCreateIdentity();
        const nextUserId = await getOrCreateUserId();
        if (cancelled) return;

        // Privacy-critical migration must commit BEFORE showing any chat UI.
        // Otherwise legacy "deleted" plaintext would briefly be rendered
        // while the background recovery still runs.
        await migrateLegacyMessages();
        const scrubbed = await scrubLegacyHiddenMessageBodies(nextUserId);
        if (scrubbed) console.info(`[trivo] scrubbed ${scrubbed} legacy hidden messages`);
        if (cancelled) return;
        startScheduledOutbox();
        setIdentity(keys);
        setUserId(nextUserId);
        setIsLoading(false);

        // Incoming authenticated frames can be recovered after first paint.
        try {
          const recovered = await recoverInbox();
          if (recovered > 0) console.info(`[trivo] recovered ${recovered} inbound frame(s)`);
          void recoverPendingReactionSync().catch((error) =>
            console.warn("[trivo] pending reaction recovery unavailable", error));
        } catch (error) {
          console.warn("[trivo] inbox recovery failed:", error);
        }
      } catch (error) {
        console.error("Критическая ошибка инициализации личности:", error);
        if (!cancelled) {
          // Show the existing diagnostic screen, never a fake empty account.
          // The recovery error does not delete keys or user data.
          reportFatalError(error, "manual");
          setIsLoading(false);
        }
      }
    };

    const paintFrame = window.requestAnimationFrame(() => {
      initTimer = window.setTimeout(() => {
        void initIdentity();
      }, 50);
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(paintFrame);
      if (initTimer !== undefined) window.clearTimeout(initTimer);
    };
  }, []);

  // Enforce disappearing-message deadlines without relying on the chat
  // screen being open. Crash/restart and foreground recovery run immediately.
  useEffect(() => {
    if (!identity) return;
    return startMessageRetentionMonitor();
  }, [identity]);

  // Catch up untouched legacy privacy settings after first paint. This is
  // independent from inbox recovery, and failures retain the old records.
  useEffect(() => {
    if (!identity || !isNative()) return;
    const migrate = () => {
      if (document.hidden) return;
      void import("@/lib/protected-organization").then(m => m.migrateOrganizationSettings())
        .catch(() => console.warn("[trivo] organization migration deferred"));
      void import("@/lib/legacy-reaction-migration").then(m => m.migrateAllLegacyReactions())
        .catch(() => console.warn("[trivo] legacy reaction migration deferred"));
      void startChatPreferenceMigration().catch((error) =>
        console.warn("[trivo] protected chat settings migration paused", error));
    };
    const id = window.setTimeout(migrate, 150);
    document.addEventListener("visibilitychange", migrate);
    return () => {
      window.clearTimeout(id);
      document.removeEventListener("visibilitychange", migrate);
    };
  }, [identity]);

  // Run only after the local identity has been initialized; never block the
  // first paint or attempt expensive snapshots when the app is backgrounded.
  useEffect(() => {
    if (!identity) return;
    return startAutomaticBackupMonitor();
  }, [identity]);

  useEffect(() => {
    if (!identity || !isNative() || safeStorage.get("trivo-cover-traffic") !== "true") return;
    startNetworkNoise();
    return stopNetworkNoise;
  }, [identity]);

  useEffect(() => {
    safeStorage.set("trivo-stealth", String(stealthMode));
  }, [stealthMode]);

  const toggleStealth = useCallback(() => setStealthMode((p) => !p), []);

  const deleteAccount = useCallback(async () => {
    // Never erase the identity keys while the databases still exist.
    // On an interrupted wipe, retaining the keys is safer than orphaning
    // existing encrypted messages and making recovery impossible.
    stopNetworkNoise();
    await suspendScheduledOutboxForTransfer();
    await stopMessageRetentionForWipe();
    await stopChatPreferenceMigrationForWipe();
    await pauseAutomaticBackupsForWipe();
    await runAccountWipe({
      stopTransport: async () => {
        await onionStopForAccountDeletion();
        await closeNotificationsForAccountWipe();
      },
      deleteDatabases: nukeAllData,
      clearNativeInbound: onionClearNativeInboxForAccountDeletion,
      eraseIdentityKeys: eraseIdentityVault,
    });
    try {
      localStorage.clear();
    } catch {
      safeStorage.remove("trivo-stealth");
    }
    window.location.reload();
  }, []);

  const fingerprint = identity ? getKeyFingerprint(identity.signing.publicKey) : "";

  return (
    <IdentityContext.Provider
      value={{
        identity,
        userId,
        fingerprint,
        isLoading,
        stealthMode,
        toggleStealth,
        deleteAccount,
      }}
    >
      {children}
    </IdentityContext.Provider>
  );
};

export const useIdentity = () => {
  const ctx = useContext(IdentityContext);
  if (!ctx) throw new Error("useIdentity must be used within IdentityProvider");
  return ctx;
};
