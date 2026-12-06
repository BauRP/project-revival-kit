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
