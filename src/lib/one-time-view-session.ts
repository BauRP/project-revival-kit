import { registerPlugin } from "@capacitor/core";
import { isNative } from "./platform";
import { subscribePrivacyChanges } from "./privacy-change-signal";
import { awaitOneTimePreparation } from "./one-time-policy";

const secureView = registerPlugin<{ setSecure(options: { enabled: boolean }): Promise<void> }>("SecureView");

export function oneTimeViewKind(mime: unknown, type: unknown): "image" | "video" | "audio" | null {
  if (typeof mime !== "string") return null;
  if (mime.startsWith("image/") && type === "image") return "image";
  if (mime.startsWith("video/") && type === "file") return "video";
  if (mime.startsWith("audio/") && (type === "audio" || type === "file")) return "audio";
  return null;
}

export const ONE_TIME_PRIVACY_RECHECK_MS=5_000;
export const ONE_TIME_PROTECTION_WAIT_MS=10_000;

/** Revoke already decoded playback, not just its object URL. A detached
 * audio/video element may otherwise continue to play until browser GC. */
export function stopOneTimePlayback(media:Pick<HTMLMediaElement,"pause"|"removeAttribute"|"load">):void{
  try{media.pause();}catch{/* still detach source */}
  try{media.removeAttribute("src");}catch{/* still reset decoder */}
  try{media.load();}catch{/* detached renderer */}
}

export class OneTimeViewSession {
  active = true;
  private readonly cancellation = new AbortController();
  get signal(): AbortSignal { return this.cancellation.signal; }
  private protection: Promise<void> | null = null;
  private released: Promise<void> | null = null;
  private deadline:number|undefined;
  private elapsedDeadline:number|undefined;
  private expiryTimer:ReturnType<typeof setTimeout>|undefined;
  private stopPrivacy:(()=>void)|undefined;
  constructor(private readonly setSecure: (enabled: boolean) => Promise<void>,
    private readonly onRelease: () => void) {}
  assertActive(): void {
    if (!this.active || (this.deadline!==undefined && Date.now()>=this.deadline) ||
        (this.elapsedDeadline!==undefined && performance.now()>=this.elapsedDeadline))
      throw new Error("One-time viewing cancelled or expired");
  }
  /** Use the authenticated stored deadline, not a possibly stale UI row. */
  limitUntil(deadline:number|undefined,onExpire:()=>void):void{
    this.assertActive();
    if(deadline===undefined)return;
    if(!Number.isSafeInteger(deadline)||deadline<=0)throw new Error("Invalid one-time viewing deadline");
    if(this.expiryTimer!==undefined)clearTimeout(this.expiryTimer);
    this.deadline=Math.min(this.deadline??deadline,deadline);
    const elapsed=performance.now()+Math.max(0,this.deadline-Date.now());
    this.elapsedDeadline=Math.min(this.elapsedDeadline??elapsed,elapsed);
    const tick=()=>{
      if(!this.active)return;
      const remaining=Math.min(this.deadline!-Date.now(),this.elapsedDeadline!-performance.now());
      if(remaining<=0){
        this.cancel();
        onExpire();
      }else this.expiryTimer=setTimeout(tick,Math.max(1,Math.min(Math.ceil(remaining),30_000)));
    };
    tick();
    this.assertActive();
  }
  /** Subscribe before the first check, coalesce concurrent invalidations,
   * and never reveal after a failed or obsolete privacy check. */
  async watchPrivacy(check:()=>Promise<boolean>,onRevoke:()=>void):Promise<void>{
    this.assertActive();
    if(this.stopPrivacy)throw new Error("One-time privacy watch already active");
    let dirty=true,flight:Promise<void>|undefined;
    let timer:ReturnType<typeof setTimeout>|undefined;
    const run=():Promise<void>=>{
      dirty=true;
      if(flight)return flight;
      const work=(async()=>{
        while(this.active&&dirty){
          dirty=false;
          let allowed=false;
          // The timer callback can be delayed by a suspended WebView. A
          // late successful read is not permission to keep private media.
          const expires=performance.now()+ONE_TIME_PRIVACY_RECHECK_MS;
          try{
            allowed=await awaitOneTimePreparation(Promise.race([
              Promise.resolve().then(check).then(value=>value===true&&performance.now()<expires),
              new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),ONE_TIME_PRIVACY_RECHECK_MS);}),
            ]),this.signal);
          }catch{/* fail closed */}
          finally{if(timer!==undefined)clearTimeout(timer);timer=undefined;}
          if(!this.active)return;
          if(allowed!==true){this.cancel();onRevoke();return;}
        }
      })();
      flight=work;
      void work.then(()=>{if(flight===work)flight=undefined;if(this.active&&dirty)void run();},
        ()=>{if(flight===work)flight=undefined;if(this.active){this.cancel();onRevoke();}});
      return work;
    };
    const unsubscribe=subscribePrivacyChanges(()=>{void run();});
    // The local invalidation signal cannot observe every write from another
    // WebView or a missed event. Recheck durable authority while displayed.
    const periodic=setInterval(()=>{void run();},ONE_TIME_PRIVACY_RECHECK_MS);
    this.stopPrivacy=()=>{unsubscribe();clearInterval(periodic);};
    await run();
    // If an invalidation arrived at the promise settlement boundary, wait
    // for its follow-up as well before admitting the first display.
    while(this.active&&(dirty||flight))await (flight??run());
    this.assertActive();
  }
  protect(): Promise<void> {
    this.assertActive();
    if (!this.protection) this.protection = Promise.resolve().then(() => {
      this.assertActive();
      return this.setSecure(true);
    });
    return this.protection;
  }
  /** The UI can cancel or time out without releasing the native flag
   * owner's fence. release() still awaits the actual native operation,
   * so a late enable can never interfere with a subsequent viewing lease. */
  async awaitProtection():Promise<void>{
    const deadline=performance.now()+ONE_TIME_PROTECTION_WAIT_MS;
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      await awaitOneTimePreparation(Promise.race([
        this.protect().then(()=>{
          if(performance.now()>=deadline)throw new Error("Screen protection timed out");
        }),
        new Promise<never>((_,reject)=>{
          timer=setTimeout(()=>reject(new Error("Screen protection timed out")),ONE_TIME_PROTECTION_WAIT_MS);
        }),
      ]),this.signal);
      if(performance.now()>=deadline)throw new Error("Screen protection timed out");
      this.assertActive();
    }catch(error){
      // A failed preparation cannot be reused to reveal already private
      // media. release() still waits for the native write to settle.
      this.cancel();
      throw error;
    }finally{if(timer!==undefined)clearTimeout(timer);}
  }
  cancel(): void {
    this.active = false;
    if(this.expiryTimer!==undefined)clearTimeout(this.expiryTimer);
    this.expiryTimer=undefined;
    this.stopPrivacy?.();this.stopPrivacy=undefined;
    this.cancellation.abort();
  }
  release(): Promise<void> {
    this.cancel();
    if (!this.released) {
      this.released = (async () => {
        try {
          if (this.protection) {
            await this.protection.catch(() => undefined);
            await this.setSecure(false);
          }
        } finally { this.onRelease(); }
      })();
    }
    return this.released;
  }
}

// Single owner across chat remounts; a late old cleanup cannot clear the
// window flag of a newly opened attachment.
let owner: OneTimeViewSession | null = null;
export function acquireOneTimeView(): OneTimeViewSession | null {
  if (owner) return null;
  const session = new OneTimeViewSession(async (enabled) => {
    if (isNative()) await secureView.setSecure({ enabled });
  }, () => { if (owner === session) owner = null; });
  owner = session;
  return session;
}
