import { getConnectionKind, isDataSaverEnabled } from "./data-saver";

/** Padding is optional, bounded and inside the authenticated ciphertext.
 * Existing v2 readers parse trailing JSON whitespace without a protocol change.
 */
export function padTorPlaintext(bytes: Uint8Array, enabled: boolean): Uint8Array {
  if (!enabled) return bytes;
  const bucket = [512, 1024, 2048, 4096].find((size) => size >= bytes.length);
  if (bucket === undefined || bucket === bytes.length) return bytes;
  const padded = new Uint8Array(bucket);
  padded.fill(0x20);
  padded.set(bytes);
  return padded;
}

export function allowsExtraTraffic(
  optedIn: boolean, saver: boolean, connection: "wifi" | "cellular" | "unknown",
): boolean {
  return optedIn && (!saver || connection === "wifi");
}

export function isTorPaddingEnabled(): boolean {
  try {
    return allowsExtraTraffic(
      localStorage.getItem("trivo-cover-traffic") === "true",
      isDataSaverEnabled(),
      getConnectionKind(),
    );
  } catch {
    return false;
  }
}
