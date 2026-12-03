// Phase 3 §4 — Data Saver: detects connection type and gates auto-download.
// Uses the Network Information API on Android Chrome / WebView (API 36 OK).

import { isStorageAvailable } from "./safe-storage";

export type ConnectionKind = "wifi" | "cellular" | "unknown";

const STORAGE_KEY = "trivo-data-saver";

export function isDataSaverEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function setDataSaverEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, String(enabled));
    window.dispatchEvent(new CustomEvent("trivo:data-saver", { detail: enabled }));
  } catch {
    /* ignore */
  }
}

export function getConnectionKind(): ConnectionKind {
  try {
    const c =
      (navigator as any).connection ||
      (navigator as any).mozConnection ||
      (navigator as any).webkitConnection;
    if (!c) return "unknown";
    // ConnectivityManager-equivalent: type === "wifi" | "cellular" | "ethernet" | ...
    if (c.type === "wifi" || c.type === "ethernet") return "wifi";
    if (c.type === "cellular" || c.saveData === true) return "cellular";
    // An effectiveType of "4g" is a SPEED estimate, NOT proof of Wi-Fi.
    // Privacy/data-saver mode must fail closed when the transport is unknown.
    if (typeof c.effectiveType === "string") return "unknown";
    return "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Returns true when media of the given kind should auto-download.
 * Cellular + DataSaver ON = block all auto-download → "Tap to download" placeholder.
 */
export function allowsAutomaticMediaDownload(preference: unknown, connection: ConnectionKind, systemSaver: boolean): boolean {
  // Unknown storage state must not turn privacy/data-saving protection off.
  if (preference !== null && preference !== "true" && preference !== "false") return false;
  if (systemSaver) return false;
  return preference !== "true" || connection === "wifi";
}
/** Read the system hint independently of the app preference and connection type. */
export function isSystemDataSaverEnabled(): boolean {
  try {
    const connection = (navigator as any).connection ||
      (navigator as any).mozConnection || (navigator as any).webkitConnection;
    if (!connection) return false; // Older WebViews expose no system hint.
    const hint = connection.saveData;
    return hint !== undefined && hint !== false;
  } catch { return true; } // An unreadable hint cannot authorize optional traffic.
}
export function shouldAutoDownload(_kind: "image" | "video" | "file" | "audio"): boolean {
  try {
    if (!isStorageAvailable("localStorage")) return false;
    return allowsAutomaticMediaDownload(localStorage.getItem(STORAGE_KEY),
      getConnectionKind(), isSystemDataSaverEnabled());
  } catch { return false; }
}
