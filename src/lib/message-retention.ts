/**
 * Expiry decisions are independent of UI rendering. A power-off device may
 * miss its deletion deadline, so purge on startup and when returning to the
 * foreground, with a one-minute watchdog while the WebView is alive.
 */
export function hasExpiredMessage(deleteAt: unknown, now: number): boolean {
  return typeof deleteAt === "number" && Number.isSafeInteger(deleteAt) &&
    deleteAt > 0 && Number.isSafeInteger(now) && deleteAt <= now;
}

/** A private message is eligible for use only before its valid deadline.
 * Missing deadlines retain legacy behavior; malformed explicit deadlines
 * cannot be used to extend private content indefinitely.
 */
export function isMessageWithinRetention(message: unknown, now = Date.now()): boolean {
  if (!Number.isSafeInteger(now) || now < 0 ||
      !message || typeof message !== "object" || Array.isArray(message)) return false;
  const deadline = (message as { deleteAt?: unknown }).deleteAt;
  if (deadline === undefined || deadline === null) return true;
  return typeof deadline === "number" && Number.isSafeInteger(deadline) &&
    deadline > 0 && deadline > now;
}

let liveMonitors = 0;
let timer: ReturnType<typeof setInterval> | null = null;
let removeVisibility: (() => void) | null = null;
import { LocalMaintenanceGate } from "./local-maintenance-gate";
const retentionGate = new LocalMaintenanceGate();

async function purge(): Promise<void> {
  try {
    await retentionGate.run("expiry", async () => {
      const { purgeExpiredLocalMessages } = await import("./p2p");
      if (!retentionGate.isClosed) await purgeExpiredLocalMessages();
    });
  } catch {
    console.warn("[retention] unable to purge expired messages");
  }
}

export function startMessageRetentionMonitor(): () => void {
  if (typeof window === "undefined" || retentionGate.isClosed) return () => {};
  liveMonitors++;
  if (!timer) {
    const wake = () => { if (!document.hidden) void purge(); };
    const watchdog = () => { void purge(); };
    document.addEventListener("visibilitychange", wake);
    removeVisibility = () => document.removeEventListener("visibilitychange", wake);
    timer = setInterval(watchdog, 60_000);
    watchdog(); // replay after process death, even with no chat screen open
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    liveMonitors--;
    if (liveMonitors === 0) {
      if (timer) clearInterval(timer);
      timer = null;
      removeVisibility?.();
      removeVisibility = null;
    }
  };
}

/** Only this monitor's tracked purge is awaited; no claim about all DB calls. */
export async function stopMessageRetentionForWipe(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  removeVisibility?.();
  removeVisibility = null;
  await retentionGate.closeAndWait();
}
