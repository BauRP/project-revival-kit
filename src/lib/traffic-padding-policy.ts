import { getConnectionKind } from "./data-saver";
import { isStorageAvailable } from "./safe-storage";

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
    if (!isStorageAvailable("localStorage")) return false;
    const saver = localStorage.getItem("trivo-data-saver");
    // A corrupt or unavailable preference is not permission for extra traffic.
    if (saver !== null && saver !== "true" && saver !== "false") return false;
    return allowsExtraTraffic(
      localStorage.getItem("trivo-cover-traffic") === "true",
      saver === "true",
      getConnectionKind(),
    );
  } catch {
    return false;
  }
}


/** Four bounded dummy payload sizes occupy the same ciphertext buckets as
 * real small messages. No claim of matching an observed traffic distribution. */
export function coverPayloadBytes(random: number): number {
  if (!Number.isSafeInteger(random) || random < 0 || random > 0xffffffff)
    throw new Error("Invalid cover size entropy");
  return [96, 550, 1200, 2400][random % 4];
}

/** Dummy traffic is deliberately not presence evidence in the application. */
export function updatesPeerPresence(kind: string): boolean {
  return kind !== "cover";
}
