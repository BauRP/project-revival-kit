/**
 * Opt-in, offline automatic encrypted backups. A recovery passphrase is never
 * persisted unencrypted: SecureVault wraps it using Android Keystore.
 *
 * Snapshots run only when the Android WebView is alive and visible, including
 * reopening the application. Android WorkManager is NOT implemented here.
 */
import { registerPlugin } from "@capacitor/core";
import { dbGetStrict, dbPutStrict, dbPutIfUnchangedStrict, ConcurrentProtectedWriteError } from "./storage";
import { isNative } from "./platform";
import { getTotalBlobBytes } from "./dexie-db";
import { exportBackup } from "./backup";
import { Filesystem, Directory } from "@capacitor/filesystem";
import { automaticBackupPruneCandidates, matchesBackupPruneCandidate, createDatedBackupFilename, assertPublishedBackupSize, mayPruneAutomaticBackup } from "./backup-files";
import { backupOperationGate } from "./backup-operation-gate";
import { MAX_BACKUP_FILE_BYTES } from "./backup-input-policy";

const KEY = "trivo-auto-backup-v1";
export const AUTO_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RETRY_WAIT_MS = 15 * 60 * 1000;
// A giant snapshot can exhaust a mobile WebView: permit explicit/manual
// backups but do not attempt gigantic work automatically after startup.
const AUTO_MEDIA_LIMIT = 192 * 1024 * 1024;

interface AutoBackupState {
  sealed: string;
  lastSavedAt: number;
}
const vault = registerPlugin<{
  sealIdentity(options: { plaintext: string }): Promise<{ sealed: string }>;
  openIdentity(options: { sealed: string }): Promise<{ plaintext: string }>;
}>("SecureVault");

function isAutoBackupState(x: unknown): x is AutoBackupState {
  return !!x && typeof x === "object" && !Array.isArray(x) &&
    typeof (x as AutoBackupState).sealed === "string" &&
    (x as AutoBackupState).sealed.length > 0 &&
    Number.isSafeInteger((x as AutoBackupState).lastSavedAt) &&
    (x as AutoBackupState).lastSavedAt >= 0;
}
export function shouldRunAutomaticBackup(lastSavedAt: number, now = Date.now()): boolean {
  if (!Number.isSafeInteger(lastSavedAt) || lastSavedAt < 0 ||
      !Number.isSafeInteger(now) || now < 0) return false;
  // A device may boot with the wrong clock and later sync to the real time.
  // Do not silently stop all backups for months because lastSavedAt lies in
  // the future. A fresh encrypted snapshot is safer than a stale archive.
  if (lastSavedAt > now + 10 * 60_000) return true;
  return now >= lastSavedAt + AUTO_BACKUP_INTERVAL_MS;
}
/** Backwards system-clock corrections must not suppress backups forever. */
export function automaticBackupRetryDelay(lastFailedAt: number, now: number): number | null {
  if (!Number.isSafeInteger(lastFailedAt) || lastFailedAt <= 0 ||
      !Number.isSafeInteger(now) || now < lastFailedAt ||
      now - lastFailedAt >= RETRY_WAIT_MS) return null;
  return RETRY_WAIT_MS - (now - lastFailedAt);
}
export function shouldDelayAutomaticBackupRetry(
  lastFailedAt: number,
  now: number,
): boolean {
  return automaticBackupRetryDelay(lastFailedAt, now) !== null;
}
export interface AutomaticBackupStatus {
  enabled: boolean;
  /** Time of the last confirmed publication, not a guarantee the file still exists. */
  lastSavedAt: number | null;
}
export function automaticBackupStatusFromRecord(value: unknown): AutomaticBackupStatus {
  if (value === null || value === undefined) return { enabled: false, lastSavedAt: null };
  if (!isAutoBackupState(value) || value.lastSavedAt > 8_640_000_000_000_000)
    throw new Error("Automatic backup settings are unavailable");
  return { enabled: true, lastSavedAt: value.lastSavedAt > 0 ? value.lastSavedAt : null };
}
export async function readAutomaticBackupStatus(): Promise<AutomaticBackupStatus> {
  if (!isNative()) return { enabled: false, lastSavedAt: null };
  return automaticBackupStatusFromRecord(await dbGetStrict<unknown>("settings", KEY));
}
export async function isAutomaticBackupEnabled(): Promise<boolean> {
  return (await readAutomaticBackupStatus()).enabled;
}

/** In-memory invalidation, published only after a committed setting or
 * successful automatic snapshot. Never publish the wrapped passphrase. */
const statusListeners = new Set<() => void>();
export function subscribeAutomaticBackupStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => { statusListeners.delete(listener); };
}
function publishAutomaticBackupStatus(): void {
  for (const listener of [...statusListeners]) {
    try { listener(); } catch { /* observer cannot invalidate a durable backup */ }
  }
}

/** Verify the actual device-bound credential before enabling unattended
 * backups. A nonempty native wrapper alone is not proof it can be reopened. */
export async function verifiedBackupCredential(password: string,
  seal: (value:string)=>Promise<{sealed:string}>, open: (value:string)=>Promise<{plaintext:string}>): Promise<string> {
  const result = await seal(password);
  if (typeof result?.sealed!=="string" || !result.sealed)
    throw new Error("Android Keystore did not seal the backup passphrase");
  const decoded=await open(result.sealed);
  if (decoded?.plaintext!==password) throw new Error("Backup passphrase verification failed");
  return result.sealed;
}

/** Call only AFTER the initial password-encrypted portable backup succeeded. */
// Serialize preference writes in user-action order. Android Keystore sealing
// yields control, so an earlier slow "enable" must never run AFTER a later
// completed "disable" and silently switch backups back on.
let preferenceMutationTail: Promise<void> = Promise.resolve();
function changeAutoBackupPreference<T>(work: () => Promise<T>): Promise<T> {
  const pending = preferenceMutationTail.then(work, work);
  preferenceMutationTail = pending.then(() => undefined, () => undefined);
  return pending;
}

export async function enableAutomaticBackups(password: string): Promise<void> {
  if (!isNative()) throw new Error("Automatic encrypted copies require the Android app");
  if (password.trim().length < 12 || password.length > 1024)
    throw new Error("A recovery password of 12–1024 characters is required");
  await changeAutoBackupPreference(async () => {
    if (wiping) throw new Error("Account is being erased");
    const sealed = await verifiedBackupCredential(password,
      plaintext=>vault.sealIdentity({plaintext}),sealed=>vault.openIdentity({sealed}));
    if (wiping) throw new Error("Account is being erased");
    const next = { sealed, lastSavedAt: Date.now() } satisfies AutoBackupState;
    await dbPutStrict("settings", KEY, next);
    const committed = await dbGetStrict<unknown>("settings",KEY);
    if (!isAutoBackupState(committed) || committed.sealed!==next.sealed || committed.lastSavedAt!==next.lastSavedAt)
      throw new Error("Automatic backup preference was not committed");
    publishAutomaticBackupStatus();
  });
}

export async function disableAutomaticBackups(): Promise<void> {
  await changeAutoBackupPreference(async () => {
    await dbPutStrict("settings", KEY, null);
    if (await dbGetStrict<unknown>("settings",KEY)!==null)
      throw new Error("Automatic backup disable was not committed");
    publishAutomaticBackupStatus();
  });
}

let running: Promise<void> | null = null;
let lastFailedAt = 0;
let wiping = false;
const monitors = new Set<() => void>();

/** Stop exports before closing IndexedDB during account deletion. */
export async function pauseAutomaticBackupsForWipe(): Promise<void> {
  wiping = true;
  for (const stop of monitors) stop();
  monitors.clear();
  // Closes admission synchronously, even if a manual file picker or restore
  // is already active. Do not erase databases/keys under a running restore.
  await backupOperationGate.closeAndWait();
  if (running) await running;
  await preferenceMutationTail;
}
export function runAutomaticBackupIfDue(): Promise<void> {
  if (running) return running;
  const work = (async () => {
    if (wiping || !isNative() || typeof document === "undefined" || document.hidden) return;
    const now = Date.now();
    if (shouldDelayAutomaticBackupRetry(lastFailedAt, now)) return;
    try {
      const state = await dbGetStrict<unknown>("settings", KEY);
      if (!isAutoBackupState(state) || !shouldRunAutomaticBackup(state.lastSavedAt, now)) return;
      // Read only the tiny sealed credential, not cleartext from settings.
      const { plaintext } = await vault.openIdentity({ sealed: state.sealed });
      if (plaintext.trim().length < 12 || plaintext.length > 1024)
        throw new Error("Stored backup credential is invalid");
      if (await getTotalBlobBytes() > AUTO_MEDIA_LIMIT)
        throw new Error("Automatic backup skipped: media exceeds safe memory limit");
      if (wiping) return;
      // Export and its preference commit are one serialized operation with
      // enable/disable. Previously disable() could report success while a
      // stale automatic export was still writing a NEW archive afterwards.
      // The user-visible disable completes only after an in-flight export.
      // Cross-WebView settings still use IndexedDB compare-and-swap.
      const committedState = await changeAutoBackupPreference(async (): Promise<{ state: AutoBackupState; filename: string; sizeBytes: number } | null> => {
        if (wiping || document.hidden) return null;
        const beforeExport = await dbGetStrict<unknown>("settings", KEY);
        if (!isAutoBackupState(beforeExport) ||
            beforeExport.sealed !== state.sealed ||
            beforeExport.lastSavedAt !== state.lastSavedAt || document.hidden || wiping) return null;
        const saved = await exportBackup(plaintext, createDatedBackupFilename(new Date(), "auto"));
        const committed = { ...state, lastSavedAt: Date.now() };
        try {
          await dbPutIfUnchangedStrict("settings", KEY, state, committed);
        } catch (error) {
          if (error instanceof ConcurrentProtectedWriteError) return null;
          throw error;
        }
        return { state: committed, filename: saved.filename, sizeBytes: saved.sizeBytes };
      });
      if (!committedState) return;
      lastFailedAt = 0;
      publishAutomaticBackupStatus();
      try {
        // Serialize rotation with preference changes and manual restore.
        // A busy manual operation wins; pruning can wait until next export.
        await changeAutoBackupPreference(async () => {
          if (wiping) return;
          await backupOperationGate.run(async () => {
            const { files } = await Filesystem.readdir({ path: "", directory: Directory.Documents });
            const { state: savedState, filename: savedFilename, sizeBytes } = committedState;
            // Refuse rotation if the just-written archive vanished or was truncated.
            assertPublishedBackupSize(await Filesystem.stat({path:savedFilename,directory:Directory.Documents}),sizeBytes);
            for (const candidate of automaticBackupPruneCandidates(files, savedFilename, MAX_BACKUP_FILE_BYTES, 7)) {
              const filename = candidate.filename;
              if (wiping) return;
              const current = await dbGetStrict<unknown>("settings", KEY);
              if (!isAutoBackupState(current) ||
                  current.sealed !== savedState.sealed ||
                  current.lastSavedAt !== savedState.lastSavedAt) return;
              const stat = await Filesystem.stat({ path: filename, directory: Directory.Documents });
              if (!matchesBackupPruneCandidate(candidate, stat)) continue;
              if (wiping) return;
              if (!await mayPruneAutomaticBackup(() => !wiping,
                async () => assertPublishedBackupSize(await Filesystem.stat({path:savedFilename,directory:Directory.Documents}),sizeBytes),
                async () => {
                  const latest = await dbGetStrict<unknown>("settings", KEY);
                  return isAutoBackupState(latest) && latest.sealed === savedState.sealed &&
                    latest.lastSavedAt === savedState.lastSavedAt;
                },
                // The candidate can change during preceding async checks.
                async () => matchesBackupPruneCandidate(candidate, await Filesystem.stat({
                  path:filename,directory:Directory.Documents,
                })))) return;
              await Filesystem.deleteFile({ path: filename, directory: Directory.Documents });
            }
            publishAutomaticBackupStatus();
          });
        });
      } catch (error) {
        console.warn("[backup] unable to prune older automatic snapshots", error);
      }
    } catch (error) {
      lastFailedAt = Date.now();
      console.warn("[backup] automatic encrypted snapshot unavailable:", error);
    }
  })();
  running = work;
  void work.finally(() => { if (running === work) running = null; }).catch(() => undefined);
  return work;
}

export function startAutomaticBackupMonitor(): () => void {
  if (wiping || !isNative() || typeof window === "undefined") return () => {};
  let active = true;
  let revision = 0;
  let retryTimer: number | undefined;
  const clearRetry = () => {
    if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    retryTimer = undefined;
  };
  const run = () => {
    const generation = ++revision;
    clearRetry();
    if (!active || wiping || document.hidden) return;
    void runAutomaticBackupIfDue().catch(() => {
      console.warn("[backup] unable to check snapshot schedule");
    }).finally(() => {
      if (!active || wiping || document.hidden || generation !== revision) return;
      // The existing 15-minute cooldown becomes a real wake, rather than
      // waiting for the next hourly scan or a user foreground transition.
      const delay = automaticBackupRetryDelay(lastFailedAt, Date.now());
      if (delay !== null) retryTimer = window.setTimeout(run, delay);
    });
  };
  const initial = window.setTimeout(run, 12_000);
  const timer = window.setInterval(run, 60 * 60 * 1000);
  document.addEventListener("visibilitychange", run);
  const stop = () => {
    active = false;
    revision++;
    clearRetry();
    window.clearTimeout(initial);
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", run);
    monitors.delete(stop);
  };
  monitors.add(stop);
  return stop;
}
