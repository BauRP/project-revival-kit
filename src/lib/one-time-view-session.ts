import { registerPlugin } from "@capacitor/core";
import { isNative } from "./platform";

const secureView = registerPlugin<{ setSecure(options: { enabled: boolean }): Promise<void> }>("SecureView");

export function oneTimeViewKind(mime: unknown, type: unknown): "image" | "video" | "audio" | null {
  if (typeof mime !== "string") return null;
  if (mime.startsWith("image/") && type === "image") return "image";
  if (mime.startsWith("video/") && type === "file") return "video";
  if (mime.startsWith("audio/") && (type === "audio" || type === "file")) return "audio";
  return null;
}

export class OneTimeViewSession {
  active = true;
  private readonly cancellation = new AbortController();
  get signal(): AbortSignal { return this.cancellation.signal; }
  private protection: Promise<void> | null = null;
  private released: Promise<void> | null = null;
  private deadline:number|undefined;
  private expiryTimer:ReturnType<typeof setTimeout>|undefined;
  constructor(private readonly setSecure: (enabled: boolean) => Promise<void>,
    private readonly onRelease: () => void) {}
  assertActive(): void {
    if (!this.active || (this.deadline!==undefined && Date.now()>=this.deadline))
      throw new Error("One-time viewing cancelled or expired");
  }
  /** Use the authenticated stored deadline, not a possibly stale UI row. */
  limitUntil(deadline:number|undefined,onExpire:()=>void):void{
    this.assertActive();
    if(deadline===undefined)return;
    if(!Number.isSafeInteger(deadline)||deadline<=0)throw new Error("Invalid one-time viewing deadline");
    if(this.expiryTimer!==undefined)clearTimeout(this.expiryTimer);
    this.deadline=Math.min(this.deadline??deadline,deadline);
    const tick=()=>{
      if(!this.active)return;
      const remaining=this.deadline!-Date.now();
      if(remaining<=0){
        this.cancel();
        onExpire();
      }else this.expiryTimer=setTimeout(tick,Math.min(remaining,2_147_483_647));
    };
    tick();
    this.assertActive();
  }
  protect(): Promise<void> {
    this.assertActive();
    if (!this.protection) this.protection = Promise.resolve().then(() => this.setSecure(true));
    return this.protection;
  }
  cancel(): void {
    this.active = false;
    if(this.expiryTimer!==undefined)clearTimeout(this.expiryTimer);
    this.expiryTimer=undefined;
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
