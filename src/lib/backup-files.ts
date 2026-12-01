/** Timestamped manual and automatic archives have separate namespaces. */
const LEGACY = "TrivoBackup.tvc";
const PREFIX_MANUAL = "TrivoBackup-";
const PREFIX_AUTO = "TrivoAutoBackup-";
const NAME = /^(TrivoBackup|TrivoAutoBackup)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)-([a-f0-9]{8})\.tvc$/;

export function createDatedBackupFilename(
  date: Date = new Date(), kind: "manual" | "auto" = "manual",
): string {
  if (Number.isNaN(date.getTime())) throw new Error("Invalid backup timestamp");
  const stamp = date.toISOString().replace(/[:.]/g, "-");
  const nonce = crypto.getRandomValues(new Uint8Array(4));
  const suffix = Array.from(nonce, (x) => x.toString(16).padStart(2, "0")).join("");
  return (kind === "auto" ? PREFIX_AUTO : PREFIX_MANUAL) + stamp + "-" + suffix + ".tvc";
}
/** An unfinished write is never a selectable recovery archive. */
export function pendingBackupFilename(name: string): string {
  if (!isSafeBackupFilename(name)) throw new Error("Invalid backup filename");
  return name + ".pending";
}
export function isSafeBackupFilename(name: string): boolean {
  return name === LEGACY || NAME.test(name);
}
export function isAutomaticBackupFilename(name: string): boolean {
  return NAME.exec(name)?.[1] === "TrivoAutoBackup";
}
function timestamp(name: string): string {
  return NAME.exec(name)?.[2] ?? "";
}
export function newestBackupFilename(names: readonly string[]): string | null {
  const dated = names.filter((x) => x !== LEGACY && isSafeBackupFilename(x))
    .sort((a, b) => timestamp(a).localeCompare(timestamp(b)) || a.localeCompare(b));
  return dated.at(-1) ?? (names.includes(LEGACY) ? LEGACY : null);
}
/** Only automatic archives are pruned; manual exports are user-controlled. */
export function automaticBackupsToPrune(names: readonly string[], keep = 7): string[] {
  if (!Number.isSafeInteger(keep) || keep < 1) throw new Error("Invalid backup retention");
  const copies = names.filter(isAutomaticBackupFilename).sort((a, b) =>
    timestamp(b).localeCompare(timestamp(a)) || b.localeCompare(a));
  return copies.slice(keep);
}

/** A directory listing is untrusted metadata. Never select directories,
 * incomplete writes, unknown paths or oversized archives for recovery. */
export interface LocalBackupEntry {
  filename: string;
  kind: "manual" | "auto" | "legacy";
  createdAt: number | null;
  size: number;
}
export function listLocalBackupEntries(items: readonly unknown[], maxBytes: number): LocalBackupEntry[] {
  const entries = new Map<string, LocalBackupEntry>();
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as { name?: unknown; type?: unknown; size?: unknown };
    if (row.type !== "file" || typeof row.name !== "string" || !isSafeBackupFilename(row.name) ||
        typeof row.size !== "number" || !Number.isSafeInteger(row.size) ||
        row.size <= 0 || row.size > maxBytes) continue;
    const match = NAME.exec(row.name);
    const stamp = match?.[2];
    let createdAt: number | null = null;
    if (stamp) {
      const iso = stamp.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, "T$1:$2:$3.$4Z");
      const time = Date.parse(iso);
      if (!Number.isFinite(time) || new Date(time).toISOString() !== iso) continue;
      createdAt = time;
    }
    entries.set(row.name, { filename: row.name, kind: row.name === LEGACY ? "legacy" :
      isAutomaticBackupFilename(row.name) ? "auto" : "manual", createdAt, size: row.size });
  }
  return [...entries.values()].sort((a,b) =>
    (b.createdAt ?? -1) - (a.createdAt ?? -1) || b.filename.localeCompare(a.filename));
}

/** Count only actual, validated files. Always retain the just-written
 * archive even when the device clock moved backwards. If publication is
 * absent from the listing, prune nothing. Unknown files are untouched. */
export function safeAutomaticBackupsToPrune(
  items: readonly unknown[], savedFilename: string, maxBytes: number, keep = 7,
): string[] {
  if (!Number.isSafeInteger(keep) || keep < 1) throw new Error("Invalid backup retention");
  const copies = listLocalBackupEntries(items, maxBytes).filter(entry => entry.kind === "auto");
  if (!copies.some(entry => entry.filename === savedFilename)) return [];
  return copies.filter(entry => entry.filename !== savedFilename)
    .slice(keep - 1).map(entry => entry.filename);
}
