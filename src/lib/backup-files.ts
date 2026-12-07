import { assertBackupFileSize } from "./backup-input-policy";

/** Timestamped manual and automatic archives have separate namespaces. */
const LEGACY = "TrivoBackup.tvc";
const PREFIX_MANUAL = "TrivoBackup-";
const PREFIX_AUTO = "TrivoAutoBackup-";
const NAME = /^(TrivoBackup|TrivoAutoBackup)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)-([a-f0-9]{8})\.tvc$/;

export function createDatedBackupFilename(
  date: Date = new Date(), kind: "manual" | "auto" = "manual",
): string {
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear()<0 || date.getUTCFullYear()>9999) throw new Error("Invalid backup timestamp");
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
function filenameDate(name:string):number|null {
  const stamp=NAME.exec(name)?.[2];
  if (!stamp) return null;
  const iso=stamp.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, "T$1:$2:$3.$4Z");
  const time=Date.parse(iso);
  return Number.isFinite(time) && new Date(time).toISOString()===iso ? time : null;
}
export function isSafeBackupFilename(name: string): boolean {
  return name === LEGACY || filenameDate(name)!==null;
}
export function isAutomaticBackupFilename(name: string): boolean {
  return NAME.exec(name)?.[1] === "TrivoAutoBackup" && filenameDate(name)!==null;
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
  const copies = [...new Set(names.filter(isAutomaticBackupFilename))].sort((a, b) =>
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
  /** Provider modification timestamp, when available. */
  modifiedAt?: number;
}
export function listLocalBackupEntries(items: readonly unknown[], maxBytes: number): LocalBackupEntry[] {
  const entries = new Map<string, LocalBackupEntry>();
  const conflicts = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as { name?: unknown; type?: unknown; size?: unknown; mtime?: unknown };
    if (typeof row.name !== "string" || !isSafeBackupFilename(row.name)) continue;
    if (row.type !== "file" || typeof row.size !== "number" || !Number.isSafeInteger(row.size) ||
        row.size <= 0 || row.size > maxBytes) {
      // A contradictory directory/invalid size for a canonical filename
      // is not proof that its valid-looking duplicate can be used safely.
      entries.delete(row.name);
      conflicts.add(row.name);
      continue;
    }
    const match = NAME.exec(row.name);
    const stamp = match?.[2];
    let createdAt: number | null = null;
    if (stamp) {
      const iso = stamp.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, "T$1:$2:$3.$4Z");
      const time = Date.parse(iso);
      if (!Number.isFinite(time) || new Date(time).toISOString() !== iso) continue;
      createdAt = time;
    }
    if (conflicts.has(row.name)) continue;
    const modifiedAt = typeof row.mtime === "number" && Number.isSafeInteger(row.mtime) &&
      row.mtime > 0 ? row.mtime : undefined;
    const previous = entries.get(row.name);
    if (previous && (previous.size !== row.size ||
        (previous.modifiedAt !== undefined && modifiedAt !== undefined && previous.modifiedAt !== modifiedAt))) {
      // Contradictory listings cannot authorize restoration or deletion.
      entries.delete(row.name);
      conflicts.add(row.name);
      continue;
    }
    entries.set(row.name, { filename: row.name, kind: row.name === LEGACY ? "legacy" :
      isAutomaticBackupFilename(row.name) ? "auto" : "manual", createdAt, size: row.size,
      ...((modifiedAt ?? previous?.modifiedAt) === undefined ? {} : {modifiedAt: modifiedAt ?? previous?.modifiedAt}) });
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
  return automaticBackupPruneCandidates(items, savedFilename, maxBytes, keep).map(entry => entry.filename);
}

/** Retain the listing snapshot so a changed candidate cannot be deleted on
 * the basis of an obsolete size observation. This is not atomic with external writes. */
export function automaticBackupPruneCandidates(
  items: readonly unknown[], savedFilename: string, maxBytes: number, keep = 7,
): LocalBackupEntry[] {
  if (!Number.isSafeInteger(keep) || keep < 1) throw new Error("Invalid backup retention");
  const copies = listLocalBackupEntries(items, maxBytes).filter(entry => entry.kind === "auto");
  if (!copies.some(entry => entry.filename === savedFilename)) return [];
  return copies.filter(entry => entry.filename !== savedFilename).slice(keep - 1);
}

export function matchesBackupPruneCandidate(
  candidate: LocalBackupEntry, stat: { type?: unknown; size?: unknown; mtime?: unknown },
): boolean {
  return candidate.kind === "auto" && isAutomaticBackupFilename(candidate.filename) &&
    stat?.type === "file" && Number.isSafeInteger(candidate.size) &&
    candidate.size > 0 && stat.size === candidate.size &&
    (candidate.modifiedAt === undefined || stat.mtime === candidate.modifiedAt);
}

/** New V2 envelopes are ASCII JSON, so their string length is their exact
 * byte count. A size check is not a password/authentication check. */
export function assertPublishedBackupSize(stat: {type?:unknown;size?:unknown}, expectedBytes: number): void {
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 ||
      stat?.type !== "file" || stat.size !== expectedBytes)
    throw new Error("Encrypted backup write is incomplete");
}
/** The new encrypted V2 envelope is ASCII. Compare the actual saved bytes
 * in bounded sequential ranges; never materialize a second entire archive
 * in the mobile WebView. No password or plaintext is needed for verification. */
export const BACKUP_VERIFY_CHUNK_BYTES = 4 * 1024 * 1024;
/** V2 encrypted JSON is ASCII. Keep each bridge write bounded and ordered;
 * publication still authenticates exact saved bytes before rename. */
export async function writeEncryptedBackupRanges(
  encrypted:string,writeFirst:(chunk:string)=>Promise<void>,append:(chunk:string)=>Promise<void>,
  chunkBytes=BACKUP_VERIFY_CHUNK_BYTES,
):Promise<void>{
  if(typeof encrypted!=="string"||!encrypted.length||/[^\x00-\x7f]/.test(encrypted)||
      !Number.isSafeInteger(chunkBytes)||chunkBytes<1||chunkBytes>BACKUP_VERIFY_CHUNK_BYTES)
    throw new Error("Invalid encrypted backup write");
  assertBackupFileSize(encrypted.length);
  for(let offset=0;offset<encrypted.length;offset+=chunkBytes){
    const chunk=encrypted.slice(offset,offset+chunkBytes);
    if(offset===0)await writeFirst(chunk);
    else await append(chunk);
  }
}

export async function verifyEncryptedBackupContents(
  expected: string, read: (offset:number,length:number)=>Promise<unknown>,
  chunkBytes = BACKUP_VERIFY_CHUNK_BYTES,
): Promise<void> {
  if (typeof expected !== "string" || expected.length === 0 ||
      !Number.isSafeInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > BACKUP_VERIFY_CHUNK_BYTES)
    throw new Error("Invalid encrypted backup verification input");
  for(let offset=0;offset<expected.length;offset+=chunkBytes) {
    const length=Math.min(chunkBytes,expected.length-offset);
    const value=await read(offset,length);
    // Require exact range length as well as content. A bridge ignoring
    // offset/length must fail rather than authorize automatic rotation.
    if(typeof value!=="string" || value.length!==length ||
        value!==expected.slice(offset,offset+length))
      throw new Error("Encrypted backup content verification failed");
  }
}
/** Bound the size of each native bridge response during large restores.
 * Decode bytes incrementally so a UTF-8 character split across ranges is
 * preserved. The final encrypted JSON still has the existing size limit. */
export async function readEncryptedBackupRanges(
  size:number,read:(offset:number,length:number)=>Promise<unknown>,
  chunkBytes=BACKUP_VERIFY_CHUNK_BYTES,
):Promise<string>{
  assertBackupFileSize(size);
  if(size<=0||!Number.isSafeInteger(chunkBytes)||chunkBytes<1||chunkBytes>BACKUP_VERIFY_CHUNK_BYTES)
    throw new Error("Invalid encrypted backup read range");
  const decoder=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
  const parts:string[]=[];
  for(let offset=0;offset<size;offset+=chunkBytes){
    const length=Math.min(chunkBytes,size-offset);
    const value=await read(offset,length);
    if(typeof value!=="string"||value.length!==4*Math.ceil(length/3))
      throw new Error("Incomplete encrypted backup range");
    const raw=atob(value);
    if(raw.length!==length)throw new Error("Incomplete encrypted backup range");
    const bytes=new Uint8Array(length);
    try{
      for(let i=0;i<length;i++)bytes[i]=raw.charCodeAt(i);
      parts.push(decoder.decode(bytes,{stream:true}));
    }finally{bytes.fill(0);}
  }
  parts.push(decoder.decode());
  return parts.join("");
}
export async function publishVerifiedBackup(
  filename: string, expectedBytes: number,
  io: {
    write: (pending:string)=>Promise<void>;
    stat: (path:string)=>Promise<{type?:unknown;size?:unknown;mtime?:unknown}>;
    verifyPending: (path:string)=>Promise<void>;
    rename: (pending:string,final:string)=>Promise<void>;
    removePending: (pending:string)=>Promise<void>;
  },
): Promise<void> {
  const pending = pendingBackupFilename(filename);
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0)
    throw new Error("Invalid encrypted backup size");
  try {
    await io.write(pending);
    const before=await io.stat(pending);
    assertPublishedBackupSize(before,expectedBytes);
    await io.verifyPending(pending);
    // Reject a changed file during range verification before publication.
    assertBackupReadUnchanged(before,await io.stat(pending),expectedBytes);
    await io.rename(pending,filename);
    assertPublishedBackupSize(await io.stat(filename),expectedBytes);
  } catch (error) {
    // Never delete the final path: a failed rename or stat might refer to
    // an earlier valid archive. Automatic rotation must not run on failure.
    try { await io.removePending(pending); } catch { /* preserve original error */ }
    throw error;
  }
}


/** A read is not an atomic filesystem snapshot. Detect provider-reported
 * replacement/truncation before parsing or applying any backup data.
 * Decoded UTF-16 units may be fewer than the actual UTF-8 byte count. */
export function assertBackupReadUnchanged(
  before: {type?:unknown;size?:unknown;mtime?:unknown},
  after: {type?:unknown;size?:unknown;mtime?:unknown},
  decodedLength?: number,
): void {
  if (before.type !== "file" || after.type !== "file" ||
      typeof before.size !== "number" || !Number.isSafeInteger(before.size) ||
      before.size <= 0 || after.size !== before.size ||
      (typeof before.mtime === "number" && Number.isSafeInteger(before.mtime) &&
        before.mtime > 0 && after.mtime !== before.mtime) ||
      (decodedLength !== undefined && (!Number.isSafeInteger(decodedLength) ||
        decodedLength <= 0 || decodedLength > before.size)))
    throw new Error("Backup file changed during read");
}

/** The user-selected row must still identify the same observed native file.
 * Do not silently substitute a newly published archive with the same name. */
export function assertSelectedBackupUnchanged(selection: LocalBackupEntry, filename: string,
  stat: {type?:unknown;size?:unknown;mtime?:unknown}): void {
  if (!selection || !isSafeBackupFilename(filename) || selection.filename !== filename ||
      (selection.modifiedAt !== undefined && (!Number.isSafeInteger(selection.modifiedAt) || selection.modifiedAt <= 0)))
    throw new Error("Backup file changed during read");
  assertBackupReadUnchanged({type:"file",size:selection.size,mtime:selection.modifiedAt},stat);
}

/** Recheck after filesystem awaits: a new setting or wipe revokes pruning.
 * The caller retains the single backup operation gate. */
export async function mayPruneAutomaticBackup(
  active: () => boolean, savedFileValid: () => Promise<void>, currentPreferenceMatches: () => Promise<boolean>,
  candidateUnchanged: () => Promise<boolean> = async () => true,
): Promise<boolean> {
  if (!active()) return false;
  await savedFileValid();
  return active() && await currentPreferenceMatches() && active() &&
    await candidateUnchanged() && active();
}
