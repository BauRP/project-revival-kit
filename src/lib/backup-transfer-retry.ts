import nacl from "tweetnacl";
import { encodeBase64 } from "tweetnacl-util";

// A fixed-size two-level SHA-512 digest of the exact UTF-16 archive string.
// Hash small ranges of code units, preserving even boundary surrogate pairs
// and avoiding an extra full-size byte copy. Used only as a local retry
// identifier; encrypted envelope authentication is still mandatory.
const CHUNK_UNITS = 512 * 1024;
export function encryptedArchiveFingerprint(archive: string): string {
  if (typeof archive !== "string" || !archive.length)
    throw new Error("Invalid encrypted archive fingerprint input");
  const count = Math.ceil(archive.length / CHUNK_UNITS);
  const digests = new Uint8Array(8 + count * 64);
  const header = new DataView(digests.buffer);
  header.setUint32(0,archive.length,false);
  header.setUint32(4,CHUNK_UNITS,false);
  for(let offset=0,index=0;offset<archive.length;offset+=CHUNK_UNITS,index++){
    const length=Math.min(CHUNK_UNITS,archive.length-offset);
    const bytes=new Uint8Array(length*2);
    for(let i=0;i<length;i++){
      const unit=archive.charCodeAt(offset+i);
      bytes[i*2]=unit>>>8;bytes[i*2+1]=unit&255;
    }
    const digest=nacl.hash(bytes);
    digests.set(digest,8+index*64);
    bytes.fill(0);digest.fill(0);
  }
  const result=nacl.hash(digests);
  digests.fill(0);
  try{return encodeBase64(result);}finally{result.fill(0);}
}

/** Local-only crash checkpoint; no secrets, file path or plaintext history. */
export const TRANSFER_CHECKPOINT_KEY="backup-transfer-checkpoint-v1";
export const TRANSFER_FINISH_STEPS=["preferences","expiry","profile","organization","complete"] as const;
export type TransferFinishStep=typeof TRANSFER_FINISH_STEPS[number];
export type TransferRecoveryStage="history"|TransferFinishStep;
export interface TransferCheckpoint{
  version:1;
  archive:string;
  original:string;
  phase:"prepared"|"committed";
  /** Optional for existing V1 checkpoints. Only committed history may advance. */
  nextStep?:TransferFinishStep;
}
export function readTransferCheckpoint(value:unknown):TransferCheckpoint|undefined{
  if(value===undefined)return undefined;
  if(!value||typeof value!=="object"||Array.isArray(value))
    throw new Error("Invalid account recovery checkpoint");
  const row=value as Record<string,unknown>;
  const digest=(v:unknown)=>typeof v==="string"&&/^[A-Za-z0-9+/]{86}==$/.test(v);
  const keys=Object.keys(row);
  if(keys.some(key=>!["version","archive","original","phase","nextStep"].includes(key))||
    row.version!==1||!digest(row.archive)||!digest(row.original)||
    (row.phase!=="prepared"&&row.phase!=="committed")||
    (Object.prototype.hasOwnProperty.call(row,"nextStep") &&
      (row.phase!=="committed" || !TRANSFER_FINISH_STEPS.some(step=>step===row.nextStep))))
    throw new Error("Invalid account recovery checkpoint");
  return row as unknown as TransferCheckpoint;
}
/** Metadata-only recovery progress; no archive identifier or key is exposed. */
export function transferRecoveryStage(checkpoint:TransferCheckpoint|undefined):TransferRecoveryStage|undefined{
  if(!checkpoint)return undefined;
  return checkpoint.phase==="prepared"?"history":checkpoint.nextStep??"preferences";
}
export function assertCurrentTransferCheckpoint(expected:TransferCheckpoint|undefined,actual:unknown):void{
  const current=readTransferCheckpoint(actual);
  if(JSON.stringify(expected)!==JSON.stringify(current))
    throw new Error("Account recovery checkpoint changed; restart the app");
}
/** Resume only the next unfinished stage. Advance the durable checkpoint
 * after successful work, never before it. If a write fails, the caller may
 * safely replay that same idempotent stage on the next recovery attempt. */
export async function resumeCommittedTransfer(
  initial:TransferCheckpoint,
  actions:Record<Exclude<TransferFinishStep,"complete">,(expected:TransferCheckpoint)=>Promise<unknown>>,
  persist:(expected:TransferCheckpoint,next:TransferCheckpoint)=>Promise<void>,
  verify:(expected:TransferCheckpoint)=>Promise<void>=async()=>{},
):Promise<TransferCheckpoint>{
  let current=readTransferCheckpoint(initial);
  if(!current||current.phase!=="committed")throw new Error("History recovery not committed");
  for(;;){
    await verify(current);
    const step=current.nextStep??"preferences";
    if(step==="complete")return current;
    await actions[step](current);
    const next:TransferCheckpoint={...current,nextStep:TRANSFER_FINISH_STEPS[TRANSFER_FINISH_STEPS.indexOf(step)+1]};
    await persist(current,next);
    current=next;
  }
}
export function transferIdentityFingerprint(identity:{signing:{publicKey:string};exchange:{publicKey:string}}):string{
  if(typeof identity.signing?.publicKey!=="string"||!identity.signing.publicKey||
    typeof identity.exchange?.publicKey!=="string"||!identity.exchange.publicKey)
    throw new Error("Invalid recovery identity fingerprint");
  return encryptedArchiveFingerprint(JSON.stringify([identity.signing.publicKey,identity.exchange.publicKey]));
}
