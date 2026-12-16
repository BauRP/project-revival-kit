import { getConnectionKind, isSystemDataSaverEnabled } from "./data-saver";
import { isValidOnion } from "./onion-id";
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
  systemSaver = false,
): boolean {
  return optedIn && !systemSaver && (!saver || connection === "wifi");
}

export type CoverPreferenceStatus="off"|"unknown"|"system-saver"|"app-saver"|"allowed";
export function coverPreferenceStatus(optIn:unknown,saver:unknown,
  connection:"wifi"|"cellular"|"unknown",systemSaver:boolean):CoverPreferenceStatus {
  if((optIn!==null && optIn!=="true" && optIn!=="false") ||
      (saver!==null && saver!=="true" && saver!=="false"))return "unknown";
  if(optIn!=="true")return "off";
  if(systemSaver)return "system-saver";
  return allowsExtraTraffic(true,saver==="true",connection,false)?"allowed":"app-saver";
}
export function readCoverPreferenceStatus():CoverPreferenceStatus {
  try {
    if(!isStorageAvailable("localStorage"))return "unknown";
    return coverPreferenceStatus(localStorage.getItem("trivo-cover-traffic"),
      localStorage.getItem("trivo-data-saver"),getConnectionKind(),isSystemDataSaverEnabled());
  }catch{return "unknown";}
}
export function isTorPaddingEnabled(): boolean {
  return readCoverPreferenceStatus()==="allowed";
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

/** Cover sends may only try a bounded subset of already reachable canonical
 * peers. Select a random starting position without reading/decrypting the
 * entire contact database. Membership/block are checked at send time. */
export function coverPeerCandidates(
  reachable: Iterable<string>, self: string | null, random: number, limit = 8,
): string[] {
  if (!Number.isSafeInteger(random) || random < 0 || random > 0xffffffff ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 16)
    throw new Error("Invalid cover candidate selection");
  if (!self) return [];
  const peers = [...new Set(reachable)].filter(peer =>
    peer !== self && /^[a-z2-7]{56}\.onion$/.test(peer) && isValidOnion(peer));
  if (!peers.length) return [];
  const start = random % peers.length;
  return Array.from({length: Math.min(limit, peers.length)},
    (_, index) => peers[(start + index) % peers.length]);
}

/** A process-local limit for optional dummy socket attempts, independent of
 * timer restarts and manual triggers. Failed sockets spend their allowance
 * too: retries must not consume unlimited traffic. No limit on real frames. */
export class CoverAttemptBudget {
  private attempts: number[] = [];
  private lastClock = -1;
  constructor(
    private readonly minimumIntervalMs = 60_000,
    private readonly hourlyLimit = 30,
  ) {
    if (!Number.isSafeInteger(minimumIntervalMs) || minimumIntervalMs < 1 ||
        minimumIntervalMs > 3_600_000 || !Number.isSafeInteger(hourlyLimit) ||
        hourlyLimit < 1 || hourlyLimit > 60)
      throw new Error("Invalid cover attempt budget");
  }
  available(now: number): boolean {
    if (!Number.isFinite(now) || now < 0 || now < this.lastClock) return false;
    this.lastClock = now;
    this.attempts = this.attempts.filter(at => now - at < 3_600_000);
    const last = this.attempts[this.attempts.length - 1];
    return this.attempts.length < this.hourlyLimit &&
      (last === undefined || now - last >= this.minimumIntervalMs);
  }
  /** Read-only local usage; never grants or reserves a socket attempt. */
  snapshot(now:number):{used:number;limit:number;nextInMs:number}|null {
    if(!Number.isFinite(now)||now<0||now<this.lastClock)return null;
    const recent=this.attempts.filter(at=>now-at<3_600_000);
    const last=recent.at(-1);
    const interval=last===undefined?0:Math.max(0,last+this.minimumIntervalMs-now);
    const hourly=recent.length>=this.hourlyLimit?Math.max(0,recent[0]+3_600_000-now):0;
    return {used:recent.length,limit:this.hourlyLimit,nextInMs:Math.max(interval,hourly)};
  }
  reserve(now: number): boolean {
    if (!this.available(now)) return false;
    this.attempts.push(now);
    return true;
  }
}

/** Optional cover traffic yields to real traffic without inspecting message
 * contents. Unknown storage state is handled as busy by the caller. */
export function coverMayUseTransport(
  outgoing: number, dispatching: number, downloading: number, hasDue: boolean,
): boolean {
  return outgoing === 0 && dispatching === 0 && downloading === 0 && hasDue === false;
}

/** A second authority read follows the asynchronous storage-idle check.
 * The final synchronous permission check includes the original Tor epoch. */
export async function coverFinalAdmission(
  idle: ()=>Promise<boolean>, authorized: ()=>Promise<boolean>, permitted: ()=>boolean,
): Promise<boolean> {
  try {
    return permitted() && await idle() && permitted() &&
      await authorized() && permitted();
  } catch { return false; }
}

/** A failed or malformed native ACK/inbound count is not permission for cover traffic.
 * This read never removes or mutates the existing native ACK journal. */
export async function nativeAckQueueIdle(read: () => Promise<{count:number}>): Promise<boolean> {
  try { const snapshot = await read(); return snapshot?.count === 0; }
  catch { return false; }
}

/** Receive work can generate committed ACKs even before a JS send starts.
 * Do not add optional traffic while either sealed receive journal has work. */
export async function inboundCoverIdle(readNative:()=>Promise<{count:number}>,
  readRaw:()=>Promise<readonly unknown[]>):Promise<boolean> {
  if (!await nativeAckQueueIdle(readNative)) return false;
  try { const keys=await readRaw(); return Array.isArray(keys) && keys.length===0; }
  catch { return false; }
}

/** Optional cover admission never monopolizes the timer on a stalled
 * read or accumulates replacement native reads. A timed-out read remains
 * owned until it settles; it cannot grant permission afterwards. */
export class CoverIdleReader {
  private inFlight=false;
  constructor(private readonly timeoutMs=5_000){}
  async read(work:(active:()=>boolean)=>Promise<boolean>):Promise<boolean>{
    if(this.inFlight)return false;
    this.inFlight=true;
    let allowed=true;
    const deadline=performance.now()+this.timeoutMs;
    const current=()=>allowed&&performance.now()<deadline;
    let timer:ReturnType<typeof setTimeout>|undefined;
    const task=Promise.resolve().then(()=>current()?work(current):false);
    void task.then(()=>{this.inFlight=false;},()=>{this.inFlight=false;});
    try{
      return await Promise.race([
        task.then(result=>current()&&result===true,()=>false),
        new Promise<boolean>(resolve=>{
          timer=setTimeout(()=>{allowed=false;resolve(false);},this.timeoutMs);
        }),
      ]);
    }finally{allowed=false;if(timer!==undefined)clearTimeout(timer);}
  }
}
