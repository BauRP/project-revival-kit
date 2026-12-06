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
  constructor(private readonly setSecure: (enabled: boolean) => Promise<void>,
    private readonly onRelease: () => void) {}
  assertActive(): void {
    if (!this.active) throw new Error("One-time viewing cancelled");
  }
  protect(): Promise<void> {
    this.assertActive();
    if (!this.protection) this.protection = Promise.resolve().then(() => this.setSecure(true));
    return this.protection;
  }
  cancel(): void { this.active = false; this.cancellation.abort(); }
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
