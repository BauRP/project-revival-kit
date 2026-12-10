/**
 * A missing key record is not evidence of a new installation. A damaged or
 * partially cleared Keystore/IndexedDB must never silently create another
 * onion identity alongside existing conversations, attachments or contacts.
 */
export interface IdentityBootstrapCounts {
  contacts: number;
  messages: number;
  outbox: number;
  inbound: number;
  lifecycle: number;
  blobs: number;
  chunks: number;
  legacyContacts: number;
  legacyMessages: number;
  scheduledMessages: number;
  nativeFrames: number;
  nativeAcks: number;
}
export function assertCanGenerateNewIdentity(counts: IdentityBootstrapCounts): void {
  if (Object.values(counts).some((n) => !Number.isSafeInteger(n) || n < 0))
    throw new Error("Cannot verify existing Trivo data before generating identity");
  if (Object.values(counts).some((n) => n > 0))
    throw new Error("Existing Trivo data detected but the identity key is missing. Restore the original identity; a replacement onion address was NOT generated.");
}

/** A retained identity/settings record is evidence even if its payload is
 * damaged or the conversation tables have become empty. */
export function assertNoPriorIdentityEvidence(identity: unknown, profiles: readonly unknown[], hasPrivacySettings: boolean, recoveryCheckpoint: unknown = undefined): void {
  if (identity!==undefined || profiles.some(value=>value!==undefined) || hasPrivacySettings!==false || recoveryCheckpoint!==undefined)
    throw new Error("Existing Trivo identity or private settings detected; replacement identity was NOT generated.");
}

/** Identity reads may repair the native recovery copy. They must never
 * overlap a recovery install or erase in the same WebView. Concurrent reads
 * share only the read admitted before the next exclusive operation. */
export class IdentityAccessGate<T>{
  private tail:Promise<void>=Promise.resolve();
  private reading:Promise<T>|undefined;
  private enqueue<R>(work:()=>Promise<R>):Promise<R>{
    const result=this.tail.then(work,work);
    this.tail=result.then(()=>undefined,()=>undefined);
    return result;
  }
  read(work:()=>Promise<T>):Promise<T>{
    if(this.reading)return this.reading;
    const task=this.enqueue(work);
    this.reading=task;
    void task.then(()=>{if(this.reading===task)this.reading=undefined;},
      ()=>{if(this.reading===task)this.reading=undefined;});
    return task;
  }
  write<R>(work:()=>Promise<R>):Promise<R>{
    // A later reader must wait for this writer, not join the older read.
    this.reading=undefined;
    return this.enqueue(work);
  }
}

/** Both recovery copies must contain exactly the newly prepared wrapper.
 * An unrelated or missing native copy is not a successful install. */
export function assertInstalledIdentityCopies(expected:string,primary:unknown,native:unknown):void{
  const matches=(value:unknown)=>!!value&&typeof value==="object"&&
    (value as {sealed?:unknown}).sealed===expected;
  if(!expected||!matches(primary)||!matches(native))
    throw new Error("Recovered identity copies could not be verified");
}
