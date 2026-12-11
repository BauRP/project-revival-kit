import type { TorStatus } from "./tor-native";
import { isValidOnion } from "./onion-id";

/** Do not treat the absence of a native listener signal as proof of readiness.
 * An older native bridge or a failed status read must remain unverified.
 */
export function unavailableTorStatus(reason: string): TorStatus {
  return {
    running: false, bootstrapped: false, bootstrapPercent: 0,
    onion: null, socksPort: 0, servicePort: 0, inboundListening: false,
    lastError: reason,
  };
}

export function verifyLocalTorStatus(status: TorStatus, expectedOnion: string | null): TorStatus {
  if (!status || typeof status !== "object" || Array.isArray(status) || typeof status.running !== "boolean" ||
      typeof status.bootstrapped !== "boolean" ||
      !Number.isSafeInteger(status.bootstrapPercent) ||
      status.bootstrapPercent < 0 || status.bootstrapPercent > 100 ||
      (status.onion !== null && typeof status.onion !== "string") ||
      !Number.isSafeInteger(status.socksPort) || status.socksPort < 0 || status.socksPort > 65535 ||
      !Number.isSafeInteger(status.servicePort) || status.servicePort < 0 || status.servicePort > 65535 ||
      (status.inboundListening !== undefined && typeof status.inboundListening !== "boolean") ||
      !validTorNetworkSession(status.networkSession) ||
      (status.lastError !== undefined && status.lastError !== null && typeof status.lastError !== "string")) {
    return unavailableTorStatus("Invalid native Tor status");
  }
  if (status.onion !== null &&
      (!expectedOnion || status.onion !== expectedOnion || !isValidOnion(status.onion))) {
    return unavailableTorStatus("Published onion does not match the local identity key");
  }
  return { ...status };
}

/** A pending poll cannot supersede a later native event or explicit stop. */
export function isCurrentTorStatusRead(startRevision: number, currentRevision: number): boolean {
  return startRevision === currentRevision;
}

/** Final synchronous publication guard after a bridge result crosses
 * another promise boundary. */
export function mayPublishTorStatus(start:number,current:number,active:()=>boolean):boolean{
  return active()&&isCurrentTorStatusRead(start,current);
}

/** Coalesce callers in the existing status lane. An intervening native event
 * or shutdown revokes the result, even when the bridge returns successfully. */
export async function readCurrentTorStatus(
  read:()=>Promise<TorStatus>, revision:()=>number, active:()=>boolean,
):Promise<TorStatus|null> {
  if(!active())return null;
  const start=revision();
  let status:TorStatus;
  try {status=await read();}
  catch {status=unavailableTorStatus("Native Tor status unavailable");}
  if(!active()||!isCurrentTorStatusRead(start,revision()))return null;
  // Null is our stale-read sentinel, never a valid native status. A malformed
  // bridge response must invalidate previously trusted readiness.
  return status && typeof status==="object" && !Array.isArray(status)
    ?status:unavailableTorStatus("Invalid native Tor status");
}

/** Keep at most one outstanding native status read. A stalled read loses
 * authority after the deadline, but is not abandoned in favor of repeated
 * bridge calls. A late result is discarded; a fresh poll can recover once
 * the previous bridge request settles. This is read-only, never a stop/start. */
export class BoundedTorStatusReader {
  private flight: Promise<TorStatus> | undefined;
  constructor(private readonly timeoutMs = 5_000) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)
      throw new Error("Invalid Tor status read timeout");
  }
  async read(readNative: () => Promise<TorStatus>): Promise<TorStatus> {
    if (this.flight) return unavailableTorStatus("Native Tor status read pending");
    const flight = Promise.resolve().then(readNative);
    this.flight = flight;
    const deadline=performance.now()+this.timeoutMs;
    const release = () => { if (this.flight === flight) this.flight = undefined; };
    void flight.then(release, release);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        flight.then(status=>performance.now()<deadline?status:unavailableTorStatus("Native Tor status read timed out")),
        new Promise<TorStatus>(resolve => {
          timer = setTimeout(() => resolve(unavailableTorStatus("Native Tor status read timed out")), this.timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

/** Older bridges may omit the token; malformed advertised tokens are not trusted. */
export function validTorNetworkSession(value: unknown): boolean {
  return value === undefined || (typeof value === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}:[0-9]{1,19}$/.test(value));
}

/** A published-looking address alone does not prove Tor is actually usable. */
export function isTorServiceReady(status: TorStatus): boolean {
  return status.running === true &&
    status.bootstrapped === true &&
    status.bootstrapPercent === 100 &&
    status.inboundListening === true &&
    validTorNetworkSession(status.networkSession) &&
    typeof status.onion === "string" &&
    /^[a-z2-7]{56}\.onion$/.test(status.onion) &&
    isValidOnion(status.onion) &&
    Number.isSafeInteger(status.socksPort) &&
    status.socksPort > 0 && status.socksPort <= 65535 &&
    Number.isSafeInteger(status.servicePort) &&
    status.servicePort > 0 && status.servicePort <= 65535 &&
    (status.lastError === undefined || status.lastError === null || status.lastError === "");
}

/** A failed native count is unknown, never an empty queue. Counts represent
 * stored sealed frames/ACK records (including damaged inbound entries),
 * not individual messages or proof of delivery. */
export interface TorQueueSnapshot {
  inbound: number | null;
  committedAcks: number | null;
}
export async function readTorQueueSnapshot(
  readInbound: () => Promise<{count:number}>,
  readAcks: () => Promise<{count:number}>,
): Promise<TorQueueSnapshot> {
  const read = async (count: () => Promise<{count:number}>) => {
    try {
      const result = await count();
      return result && Number.isSafeInteger(result.count) && result.count >= 0 ? result.count : null;
    } catch { return null; }
  };
  const [inbound,committedAcks] = await Promise.all([read(readInbound),read(readAcks)]);
  return {inbound,committedAcks};
}

/** Independent, bounded read-only native queue diagnostics. A stalled
 * count stays owned until the bridge settles, without masking the other
 * journal or creating another bridge request on each settings refresh. */
class BoundedQueueCount {
  private flight:Promise<{count:number}>|undefined;
  constructor(private readonly timeoutMs:number){}
  async read(native:()=>Promise<{count:number}>):Promise<number|null>{
    if(this.flight)return null;
    const task=Promise.resolve().then(native);
    this.flight=task;
    const deadline=performance.now()+this.timeoutMs;
    const release=()=>{if(this.flight===task)this.flight=undefined;};
    void task.then(release,release);
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      return await Promise.race([
        task.then(row=>performance.now()<deadline&&row&&Number.isSafeInteger(row.count)&&row.count>=0?row.count:null,()=>null),
        new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),this.timeoutMs);}),
      ]);
    }finally{if(timer!==undefined)clearTimeout(timer);}
  }
}
export class TorQueueSnapshotReader {
  private readonly inbound:BoundedQueueCount;
  private readonly acks:BoundedQueueCount;
  constructor(timeoutMs=4_000){
    if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>=5_000)
      throw new Error("Invalid native queue diagnostic timeout");
    this.inbound=new BoundedQueueCount(timeoutMs);
    this.acks=new BoundedQueueCount(timeoutMs);
  }
  async read(readInbound:()=>Promise<{count:number}>,readAcks:()=>Promise<{count:number}>):Promise<TorQueueSnapshot>{
    const [inbound,committedAcks]=await Promise.all([this.inbound.read(readInbound),this.acks.read(readAcks)]);
    return {inbound,committedAcks};
  }
}

/** Reachability is transient process state. Wall-clock adjustments must
 * not keep a stale peer online or alter the persisted last-seen timestamp. */
export function isFreshTorObservation(observed: number | undefined, now: number, ttl: number): boolean {
  return typeof observed === "number" && Number.isFinite(observed) && observed >= 0 &&
    Number.isFinite(now) && Number.isFinite(ttl) && ttl > 0 && now >= observed && now - observed < ttl;
}

/** Untrusted bridge responses cannot turn a truthy string or number into
 * socket acceptance, peer presence or a durable native ACK reservation. */
export function nativeTorResultFlag(result: unknown, key: "delivered" | "reachable" | "accepted"): boolean | null {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const flag = (result as Record<string, unknown>)[key];
  return typeof flag === "boolean" ? flag : null;
}

/** A bridge session rejection is local transport evidence, not peer
 * reachability. Older bridges may omit the optional response session. */
export function nativeTorObservationFlag(result:unknown,key:"delivered"|"reachable",
  expectedSession:string|undefined):boolean|null{
  if(!result||typeof result!=="object"||Array.isArray(result))return null;
  const row=result as Record<string,unknown>;
  if(row.reason==="network session changed" || row.reason==="transport not started" ||
      row.reason==="tor not bootstrapped" || row.reason==="local socket unavailable")return null;
  if(row.networkSession!==undefined &&
      (!validTorNetworkSession(row.networkSession) ||
        (expectedSession!==undefined && row.networkSession!==expectedSession)))return null;
  return nativeTorResultFlag(result,key);
}

/** A ready-to-ready endpoint replacement invalidates prior socket evidence. */
export function torReadyEndpointsChanged(previous: TorStatus, next: TorStatus): boolean {
  return previous.onion !== next.onion || previous.socksPort !== next.socksPort ||
    previous.servicePort !== next.servicePort || previous.networkSession !== next.networkSession;
}

/** Recovery subscribers observe a new epoch even when Tor replaces its
 * endpoints without first publishing an offline status. Repeated identical
 * status polls never restart a healthy recovery pass. */
export function createTorReadinessObserver(onReady: (owner: string | null) => void,
  expectedOwner?: string): (status: TorStatus) => void {
  let previous: TorStatus | null = null;
  return status => {
    const next = isTorServiceReady(status) && status.onion &&
      (expectedOwner === undefined || status.onion === expectedOwner) ? { ...status } : null;
    const old = previous;
    previous = next;
    if (old && (!next || torReadyEndpointsChanged(old, next))) onReady(null);
    if (next && (!old || torReadyEndpointsChanged(old, next))) onReady(next.onion);
  };
}

/** A native service-absent response is distinct from a failed bridge read,
 * bootstrapping service, identity mismatch or unavailable browser runtime. */
export function isConfirmedMissingTorService(value: TorStatus): boolean {
  return !!value && value.running===false && value.bootstrapped===false &&
    value.bootstrapPercent===0 && value.onion===null && value.socksPort===0 &&
    value.servicePort===0 && value.inboundListening===false &&
    value.networkSession===undefined && value.lastError==="service not started";
}

/** Metadata-only diagnostics: no message bodies, IDs, peers or keys.
 * Each read can fail independently, and a stuck bridge must not freeze UI. */
export interface TransportQueueDiagnostics extends TorQueueSnapshot {
  outgoing: number | null;
  rawIncoming: number | null;
  scheduled: number | null;
}
export async function readTransportQueueDiagnostics(
  readNative: () => Promise<TorQueueSnapshot>,
  readLocal: () => Promise<{outgoing:number;rawIncoming:number}>,
  readScheduled: () => Promise<number>,
  active: () => boolean,
  timeoutMs = 5_000,
): Promise<TransportQueueDiagnostics | null> {
  if (!active()) return null;
  const count = (value: unknown): number | null =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const bounded = async <T>(read: () => Promise<T>): Promise<T | null> => {
    const deadline=performance.now()+timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(read).then(value=>performance.now()<deadline?value:null),
        new Promise<null>(resolve => {timer = setTimeout(() => resolve(null),timeoutMs);}),
      ]);
    } catch { return null; }
    finally { if (timer !== undefined) clearTimeout(timer); }
  };
  const [native,local,scheduled] = await Promise.all([
    bounded(readNative),bounded(readLocal),bounded(readScheduled),
  ]);
  if (!active()) return null;
  return {inbound:count(native?.inbound),committedAcks:count(native?.committedAcks),
    outgoing:count(local?.outgoing),rawIncoming:count(local?.rawIncoming),scheduled:count(scheduled)};
}

/** A count snapshot is invalidated on a transport state/session replacement,
 * not on a repeated identical status poll. */
export function sameQueueDiagnosticSession(a: TorStatus,b: TorStatus): boolean {
  return a.running === b.running && a.bootstrapped === b.bootstrapped &&
    a.inboundListening === b.inboundListening && a.lastError === b.lastError &&
    !torReadyEndpointsChanged(a,b);
}
