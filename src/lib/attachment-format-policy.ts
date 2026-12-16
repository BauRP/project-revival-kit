/** Bounded offline format verification, not antivirus or full media decoding.
 * Generic binary attachments remain supported. Explicit known formats must
 * have matching headers, including when a provider leaves MIME unspecified.
 */
type Family = "pdf" | "wave" | "flac" | "ogg" | "mp4" | "ebml" | "mpeg" | "zip" | "rar" | "7z" | "gzip" | "avi" | "aac" | "ole" | "tar" | "xz" | "bzip2";
const MIME: Record<string, Family> = {
  "application/zip": "zip", "application/x-zip-compressed": "zip",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "zip",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "zip",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "zip",
  "application/vnd.oasis.opendocument.text": "zip",
  "application/vnd.oasis.opendocument.spreadsheet": "zip",
  "application/vnd.oasis.opendocument.presentation": "zip",
  "application/x-tar": "tar", "application/x-gtar": "tar",
  "application/x-xz": "xz", "application/x-bzip2": "bzip2",
  "application/vnd.rar": "rar", "application/x-rar-compressed": "rar",
  "application/x-7z-compressed": "7z", "application/gzip": "gzip", "application/x-gzip": "gzip",
  "video/x-msvideo": "avi", "video/avi": "avi", "video/msvideo": "avi",
  "audio/aac": "aac", "audio/x-aac": "aac", "audio/aacp": "aac",
  "application/msword": "ole", "application/vnd.ms-excel": "ole",
  "application/vnd.ms-powerpoint": "ole",
  "application/pdf": "pdf", "audio/wav": "wave", "audio/x-wav": "wave",
  "audio/wave": "wave", "audio/vnd.wave": "wave",
  "audio/flac": "flac", "audio/x-flac": "flac",
  "audio/ogg": "ogg", "video/ogg": "ogg", "application/ogg": "ogg",
  "audio/opus": "ogg",
  "audio/mp4": "mp4", "audio/x-m4a": "mp4", "video/mp4": "mp4",
  "video/quicktime": "mp4", "video/3gpp": "mp4", "audio/3gpp": "mp4",
  "audio/webm": "ebml", "video/webm": "ebml", "video/x-matroska": "ebml",
  "audio/x-matroska": "ebml",
  "audio/mpeg": "mpeg", "audio/mp3": "mpeg",
};
const EXTENSION: Record<string, Family> = {
  zip: "zip", docx: "zip", xlsx: "zip", pptx: "zip", odt: "zip", ods: "zip", odp: "zip",
  rar: "rar", "7z": "7z", gz: "gzip", tgz: "gzip",
  tar: "tar", xz: "xz", txz: "xz", bz2: "bzip2", tbz: "bzip2", tbz2: "bzip2",
  avi: "avi", aac: "aac", doc: "ole", xls: "ole", ppt: "ole",
  pdf: "pdf", wav: "wave", wave: "wave", flac: "flac",
  ogg: "ogg", oga: "ogg", ogv: "ogg", opus: "ogg",
  mp4: "mp4", m4a: "mp4", m4v: "mp4", mov: "mp4", "3gp": "mp4",
  webm: "ebml", mkv: "ebml", mka: "ebml", mp3: "mpeg",
};
function lookup(map: Record<string, Family>, value: string): Family | undefined {
  return Object.prototype.hasOwnProperty.call(map, value) ? map[value] : undefined;
}
/** A declared RIFF length includes everything after the initial 8 bytes.
 * RF64/BW64 use an extended ds64 length, not this 32-bit placeholder. */
function fitsRiff(header: Uint8Array, sizeBytes: number | undefined, bigEndian = false): boolean {
  if (sizeBytes === undefined) return true;
  const declared = new DataView(header.buffer,header.byteOffset,header.byteLength).getUint32(4,!bigEndian);
  return declared >= 4 && declared <= sizeBytes - 8;
}
/** RF64/BW64 require a leading ds64 chunk, whose 64-bit declared
 * container and data lengths must fit the real file. No BigInt conversion
 * or unbounded chunk walks are required. */
function fitsExtendedWave(header:Uint8Array,sizeBytes:number):boolean {
  if(header.length<48 || String.fromCharCode(...header.subarray(12,16))!=="ds64")return false;
  const view=new DataView(header.buffer,header.byteOffset,header.byteLength);
  if(view.getUint32(4,true)!==0xffffffff)return false;
  const chunk=view.getUint32(16,true), table=view.getUint32(44,true);
  if(chunk<28 || table>Math.floor((chunk-28)/12) || 20+chunk+(chunk%2)>sizeBytes)return false;
  const within=(offset:number,max:number)=>max>=0 &&
    (view.getUint32(offset+4,true)<Math.floor(max/0x100000000) ||
      (view.getUint32(offset+4,true)===Math.floor(max/0x100000000) &&
        view.getUint32(offset,true)<=max%0x100000000));
  if(!within(20,sizeBytes-8) || !within(28,sizeBytes-20-chunk-(chunk%2)))return false;
  const riff=view.getUint32(24,true)*0x100000000+view.getUint32(20,true);
  const data=view.getUint32(32,true)*0x100000000+view.getUint32(28,true);
  return riff>=12+chunk && data<=riff-12-chunk;
}
/** 7z signature header includes a CRC32 over its 20-byte start header.
 * Validate the advertised next-header range without decoding an archive. */
function fits7zStartHeader(header: Uint8Array, sizeBytes?: number): boolean {
  if (header.length < 32 || header[6] !== 0) return false;
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  let crc = 0xffffffff;
  for (const byte of header.subarray(12, 32)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  if (((crc ^ 0xffffffff) >>> 0) !== view.getUint32(8, true)) return false;
  const offset = view.getUint32(16,true)*0x100000000 + view.getUint32(12,true);
  const length = view.getUint32(24,true)*0x100000000 + view.getUint32(20,true);
  return Number.isSafeInteger(offset) && Number.isSafeInteger(length) &&
    Number.isSafeInteger(32 + offset + length) &&
    (length !== 0 || view.getUint32(28,true) === 0) &&
    (sizeBytes === undefined || 32 + offset + length <= sizeBytes);
}
function validId3Prefix(header: Uint8Array, sizeBytes?: number): boolean {
  if (header.length < 10 || ![2,3,4].includes(header[3]) || header[4] === 255 ||
      header.subarray(6,10).some(byte=>(byte & 128)!==0)) return false;
  const tagSize=header[6]*2097152+header[7]*16384+header[8]*128+header[9];
  const footer=header[3]===4 && (header[5]&16)!==0 ? 10 : 0;
  return sizeBytes===undefined || 10+tagSize+footer<=sizeBytes;
}
/** CFB sector allocation header: check actual file geometry and directory/
 * FAT sector bounds without opening streams, inspecting macros or extracting. */
function fitsCompoundFileHeader(header:Uint8Array,size:number):boolean{
  const view=new DataView(header.buffer,header.byteOffset,header.byteLength);
  const major=view.getUint16(26,true),shift=view.getUint16(30,true);
  if(!((major===3&&shift===9)||(major===4&&shift===12))||
      view.getUint16(32,true)!==6||view.getUint32(56,true)!==4096||
      header.subarray(34,40).some(byte=>byte!==0))return false;
  const sector=2**shift;
  if(!Number.isSafeInteger(size)||size%sector!==0||size<3*sector)return false;
  const sectors=size/sector-1,dirCount=view.getUint32(40,true),fatCount=view.getUint32(44,true);
  const directory=view.getUint32(48,true),miniFirst=view.getUint32(60,true),miniCount=view.getUint32(64,true);
  const difFirst=view.getUint32(68,true),difCount=view.getUint32(72,true);
  const valid=(id:number)=>id<sectors;
  const end=0xfffffffe;
  if((major===3?dirCount!==0:dirCount<1||dirCount>sectors)||
      fatCount<1||fatCount>sectors||!valid(directory)||
      miniCount>sectors||difCount>sectors||
      (miniCount===0?miniFirst!==end:!valid(miniFirst))||
      (difCount===0?difFirst!==end:!valid(difFirst))||
      fatCount>109+difCount*(sector/4-1)||
      fatCount*(sector/4)<sectors||
      Math.max(1,dirCount)+fatCount+miniCount+difCount>sectors)return false;
  // First directory, mini-FAT and DIFAT sectors must be distinct owners.
  const seen=new Set<number>([directory]);
  for(const id of [miniCount?miniFirst:null,difCount?difFirst:null]){
    if(id===null)continue;
    if(seen.has(id))return false;
    seen.add(id);
  }
  for(let i=0;i<109;i++){
    const id=view.getUint32(76+i*4,true);
    if(i<Math.min(fatCount,109)){
      if(!valid(id)||seen.has(id))return false;
      seen.add(id);
    }else if(id!==0xffffffff)return false;
  }
  return true;
}

/** Check every complete top-level box header available in the bounded
 * prefix, not just the first atom. Skip payload by declared extent; do
 * not parse nested boxes, decode media or allocate based on file sizes. */
function fitsIsoBmffPrefix(header:Uint8Array,size:number):boolean{
  const view=new DataView(header.buffer,header.byteOffset,header.byteLength);
  let at=0;
  while(at<size){
    const remaining=size-at;
    if(remaining<8)return false;
    if(at+8>header.length)return true;
    const type=view.getUint32(at+4),length=view.getUint32(at);
    const uuid=type===0x75756964,ftyp=type===0x66747970;
    let base=8,extent=length;
    if(length===1){
      base=16;
      if(remaining<base)return false;
      if(at+base>header.length)return true;
      extent=view.getUint32(at+8)*0x100000000+view.getUint32(at+12);
    }else if(length===0){
      if(ftyp)return false;
      extent=remaining;
    }
    const minimum=base+(uuid?16:ftyp?8:0);
    if(!Number.isSafeInteger(extent)||extent<minimum||extent>remaining)return false;
    at+=extent;
    // Further headers may be beyond the fixed prefix. They are not claimed
    // verified; only the visible extents and actual file bounds are known.
    if(at>header.length)return at===size||size-at>=8;
  }
  return true;
}

/** EBML variable-length size, with all-ones unknown size represented
 * separately. Never allocate or seek based on an unbounded integer. */
function ebmlSize(bytes:Uint8Array,at:number):{width:number;value:number;unknown:boolean}|null{
  if(at>=bytes.length||bytes[at]===0)return null;
  let mask=128,width=1;
  while(!(bytes[at]&mask)){mask>>=1;width++;}
  if(at+width>bytes.length)return null;
  let value=bytes[at]&(mask-1),unknown=value===mask-1;
  for(let i=1;i<width;i++){
    value=value*256+bytes[at+i];
    unknown=unknown&&bytes[at+i]===255;
  }
  return {width,value,unknown};
}
/** Validate the actual EBML header extent and its bounded child records.
 * The EBML header itself must have a known size, and a complete visible
 * header must identify WebM or Matroska. No segment/codec decoding. */
function fitsEbmlHeader(bytes:Uint8Array,size:number):boolean{
  const length=ebmlSize(bytes,4);
  if(!length||length.unknown||!Number.isSafeInteger(length.value)||length.value===0)return false;
  const end=4+length.width+length.value;
  if(end>size||size-end<5)return false;
  let at=4+length.width,documentType=false;
  while(at<end){
    if(at>=bytes.length)return true; // outside the bounded prefix
    let mask=128,width=1;
    if(bytes[at]===0)return false;
    while(!(bytes[at]&mask)){mask>>=1;width++;}
    if(width>4||at+width>=end)return false;
    if(at+width>=bytes.length)return end>bytes.length;
    const type=width===2&&bytes[at]===0x42&&bytes[at+1]===0x82;
    const child=ebmlSize(bytes,at+width);
    if(!child)return end>bytes.length&&bytes[at+width]!==0;
    if(child.unknown||!Number.isSafeInteger(child.value))return false;
    const start=at+width+child.width,next=start+child.value;
    if(next>end)return false;
    if(type){
      if(documentType||!(child.value===4||child.value===8))return false;
      if(next>bytes.length)return true;
      const name=String.fromCharCode(...bytes.subarray(start,next));
      if(name!=="webm"&&name!=="matroska")return false;
      documentType=true;
    }
    at=next;
  }
  return documentType;
}

function matchesFamily(family: Family, header: Uint8Array, sizeBytes?: number): boolean {
  const ascii = (at: number, length: number) =>
    String.fromCharCode(...header.subarray(at, at + length));
  const starts = (...bytes: number[]) => bytes.every((byte, i) => header[i] === byte);
  switch (family) {
    case "tar": {
      if (header.length < 512) return false;
      // Empty archives use two zero records; old TAR variants lack ustar.
      if (header.subarray(0, 512).every(byte => byte === 0))
        return header.length >= 1024 && header.subarray(512, 1024).every(byte => byte === 0);
      const field = ascii(148, 8).replace(/[\0 ]+$/g, "").trim();
      if (!/^[0-7]{1,7}$/.test(field)) return false;
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
      return parseInt(field, 8) === sum;
    }
    case "xz": {
      if (header.length < 12 || !starts(0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00) ||
          header[6] !== 0 || (header[7] & 0xf0) !== 0) return false;
      // Stream flags are protected by a little-endian CRC32.
      let crc = 0xffffffff;
      for (const byte of header.subarray(6, 8)) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
      }
      return ((crc ^ 0xffffffff) >>> 0) === new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(8, true);
    }
    case "bzip2":
      return header.length >= 10 && ascii(0, 3) === "BZh" &&
        header[3] >= 0x31 && header[3] <= 0x39 &&
        (ascii(4, 6) === "1AY&SY" ||
          [0x17, 0x72, 0x45, 0x38, 0x50, 0x90].every((byte, i) => header[4 + i] === byte));
    case "avi":
      return header.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "AVI " && fitsRiff(header,sizeBytes);
    case "aac": {
      // ADTS sync/layer, sampling rate and declared frame/header lengths.
      if (header.length < 7 || header[0] !== 0xff || (header[1] & 0xf6) !== 0xf0 ||
          ((header[2] >> 2) & 15) >= 13) return false;
      const headerBytes = (header[1] & 1) !== 0 ? 7 : 9;
      const frameBytes = ((header[3] & 3) << 11) | (header[4] << 3) | (header[5] >> 5);
      return header.length >= headerBytes && frameBytes > headerBytes &&
        (sizeBytes === undefined || frameBytes <= sizeBytes);
    }
    case "ole":
      // Compound File Binary Format (legacy Office), not macro inspection.
      return header.length >= 512 && starts(0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1) &&
        header[28] === 0xfe && header[29] === 0xff &&
        (header[30] === 9 || header[30] === 12) && header[31] === 0 &&
        (sizeBytes === undefined || fitsCompoundFileHeader(header,sizeBytes));
    case "zip": {
      const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
      if (starts(0x50,0x4b,0x03,0x04) && header.length >= 30) {
        const start = 30 + view.getUint16(26, true) + view.getUint16(28, true);
        if (sizeBytes === undefined) return true;
        if (start > sizeBytes) return false;
        const flags = view.getUint16(6, true), compressed = view.getUint32(18, true);
        // Streaming descriptors and ZIP64 carry sizes elsewhere. Do not
        // treat their placeholder fields as the actual payload length.
        return (flags & 8) !== 0 || compressed === 0xffffffff || compressed <= sizeBytes - start;
      }
      if (starts(0x50,0x4b,0x05,0x06) && header.length >= 22)
        return sizeBytes === undefined || 22 + view.getUint16(20, true) <= sizeBytes;
      return false;
    }
    case "rar":
      return starts(0x52,0x61,0x72,0x21,0x1a,0x07,0x00) ||
        starts(0x52,0x61,0x72,0x21,0x1a,0x07,0x01,0x00);
    case "7z":
      return starts(0x37,0x7a,0xbc,0xaf,0x27,0x1c) && fits7zStartHeader(header,sizeBytes);
    case "gzip":
      return starts(0x1f,0x8b,0x08) && header.length >= 10 && (header[3] & 0xe0) === 0;
    case "pdf":
      // PDF readers can accept a header within the first 1024 bytes.
      return /%PDF-[12]\.\d/.test(ascii(0, 1024));
    case "wave":
      return header.length >= 12 && ["RIFF", "RF64", "BW64", "RIFX"].includes(ascii(0, 4)) &&
        ascii(8, 4) === "WAVE" && (["RF64","BW64"].includes(ascii(0,4))
          ? sizeBytes===undefined || fitsExtendedWave(header,sizeBytes)
          : fitsRiff(header,sizeBytes,ascii(0,4)==="RIFX"));
    case "flac":
      // Native FLAC may carry an ID3v2 tag. Do not reject it solely for
      // that reason, since the actual stream can start beyond our prefix.
      return ascii(0, 4) === "fLaC" || (ascii(0, 3) === "ID3" && header.length >= 10 &&
        (sizeBytes===undefined || validId3Prefix(header,sizeBytes)));
    case "ogg": {
      // The full segment table fits inside our bounded inspection prefix.
      if (ascii(0, 4) !== "OggS" || header.length < 27 || header[4] !== 0 ||
          (header[5] & 0xf8) !== 0 || header.length < 27 + header[26]) return false;
      let pageBytes = 27 + header[26];
      for (let i = 27; i < 27 + header[26]; i++) pageBytes += header[i];
      return sizeBytes === undefined || pageBytes <= sizeBytes;
    }
    case "mp4": {
      // ISO BMFF / QuickTime may start with a padding or media atom.
      if (header.length < 8) return false;
      const type = ascii(4, 4);
      if (!["ftyp", "moov", "mdat", "free", "skip", "wide"].includes(type)) return false;
      if(sizeBytes!==undefined&&!fitsIsoBmffPrefix(header,sizeBytes))return false;
      const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
      const size = view.getUint32(0);
      // A zero-size box extends to EOF; ftyp needs an explicit major brand
      // and minor version. A 64-bit extended size must include its header.
      if (size === 0) return type !== "ftyp";
      const minimum = type === "ftyp" ? 16 : 8;
      if (size !== 1) return size >= minimum &&
        (sizeBytes === undefined || size <= sizeBytes);
      if (header.length < 16) return false;
      const high = view.getUint32(8), low = view.getUint32(12);
      if (high === 0 && low < minimum + 8) return false;
      if (sizeBytes === undefined) return true;
      // Compare high/low words without losing precision for a malformed
      // 64-bit length larger than JavaScript's safe integer range.
      const maxHigh = Math.floor(sizeBytes / 0x100000000);
      return high < maxHigh || (high === maxHigh && low <= sizeBytes % 0x100000000);
    }
    case "ebml":
      return header.length >= 4 && header[0] === 0x1a && header[1] === 0x45 &&
        header[2] === 0xdf && header[3] === 0xa3 &&
        (sizeBytes===undefined||fitsEbmlHeader(header,sizeBytes));
    case "mpeg":
      if (ascii(0, 3) === "ID3") return header.length >= 10 &&
        (sizeBytes===undefined || validId3Prefix(header,sizeBytes));
      // MPEG audio frame sync; reserved version/layer/rate are invalid.
      return header.length >= 4 && header[0] === 0xff &&
        (header[1] & 0xe0) === 0xe0 && (header[1] & 0x18) !== 0x08 &&
        (header[1] & 0x06) !== 0 && (header[2] & 0x0c) !== 0x0c &&
        (header[2] & 0xf0) !== 0xf0;
  }
}
export function matchesDeclaredAttachmentFormat(
  name: string, mime: string, header: Uint8Array, sizeBytes?: number,
): boolean {
  if (sizeBytes !== undefined && (!Number.isSafeInteger(sizeBytes) || sizeBytes < header.length))
    return false;
  const extension = name.match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  const byName = lookup(EXTENSION, extension);
  const byMime = lookup(MIME, mime);
  if (byName && byMime && byName !== byMime) return false;
  const expected = byMime ?? byName;
  return !expected || matchesFamily(expected, header, sizeBytes);
}

/** Additional bounded checksum verification for explicitly declared Ogg
 * and 7z containers, plus the final XZ stream footer and GZIP member header. No decompression, parsing of archive entries or claims
 * about the safety of the complete file. Large 7z next headers retain the
 * earlier structural checks rather than blocking legitimate large archives. */
// ZIP comment can occupy 65535 bytes; retain the fixed end record and
// optional ZIP64 locator as well. Other formats keep their earlier bounds.
export const MAX_ATTACHMENT_INSPECTION_RANGE=65535+22+20;
export type AttachmentChecksumRange=
  | {offset:number;length:number;crc:number;kind:"ogg"|"7z"}
  | {offset:number;length:number;kind:"xz"}
  | {offset:number;length:number;kind:"gzip";fileSize:number}
  | {offset:number;length:number;kind:"flac"}
  | {offset:number;length:number;kind:"mpeg"}
  | {offset:number;length:number;kind:"zip"|"pdf"|"tar"};
export function attachmentChecksumRange(name:string,mime:string,header:Uint8Array,
  size:number):AttachmentChecksumRange|null {
  const family=lookup(MIME,mime)??lookup(EXTENSION,name.match(/\.([a-z0-9]+)$/)?.[1]??"");
  if(!Number.isSafeInteger(size)||size<header.length)return null;
  const view=new DataView(header.buffer,header.byteOffset,header.byteLength);
  if(family==="ogg" && matchesFamily("ogg",header,size)){
    let length=27+header[26];
    for(let i=27;i<27+header[26];i++)length+=header[i];
    return {offset:0,length,crc:view.getUint32(22,true),kind:"ogg"};
  }
  if(family==="flac" && matchesFamily("flac",header,size)){
    // A legal ID3v2 tag can be much larger than our ordinary prefix.
    // Jump directly to the mandatory native FLAC STREAMINFO block.
    const tagged=header[0]===73&&header[1]===68&&header[2]===51;
    const start=tagged?10+header[6]*2097152+header[7]*16384+header[8]*128+header[9]+
      (header[3]===4&&(header[5]&16)!==0?10:0):0;
    if(start+42>size)return {offset:0,length:Math.min(size,42),kind:"flac"};
    return {offset:start,length:42,kind:"flac"};
  }
  if(family==="mpeg" && matchesFamily("mpeg",header,size)){
    // ID3 alone is metadata, not audio. A bounded direct read at the end
    // of the declared tag verifies the first MPEG frame without decoding.
    const tagged=header[0]===73&&header[1]===68&&header[2]===51;
    const start=tagged?10+header[6]*2097152+header[7]*16384+header[8]*128+header[9]+
      (header[3]===4&&(header[5]&16)!==0?10:0):0;
    if(start+4>size)return {offset:size,length:0,kind:"mpeg"};
    return {offset:start,length:4,kind:"mpeg"};
  }
  if(family==="tar" && matchesFamily("tar",header,size)){
    // A complete standard TAR ends in two 512-byte zero records. The
    // bounded tail read does not extract entries or trust their paths.
    const length=Math.min(size,1024);
    return {offset:size-length,length,kind:"tar"};
  }
  if(family==="pdf" && matchesFamily("pdf",header,size)){
    const length=Math.min(size,65536);
    return {offset:size-length,length,kind:"pdf"};
  }
  if(family==="zip" && matchesFamily("zip",header,size)){
    const length=Math.min(size,MAX_ATTACHMENT_INSPECTION_RANGE);
    return {offset:size-length,length,kind:"zip"};
  }
  if(family==="gzip" && matchesFamily("gzip",header,size))
    return {offset:0,length:Math.min(size,65536),kind:"gzip",fileSize:size};
  if(family==="xz" && matchesFamily("xz",header,size)){
    const length=Math.min(size,65536);
    return {offset:size-length,length,kind:"xz"};
  }
  if(family==="7z" && matchesFamily("7z",header,size)){
    const offset=32+view.getUint32(16,true)*0x100000000+view.getUint32(12,true);
    const length=view.getUint32(24,true)*0x100000000+view.getUint32(20,true);
    if(length>0 && length<=65536)return {offset,length,crc:view.getUint32(28,true),kind:"7z"};
  }
  return null;
}
export function matchesAttachmentChecksum(range:AttachmentChecksumRange,bytes:Uint8Array):boolean {
  if(bytes.length!==range.length || bytes.length>(range.kind==="zip"?MAX_ATTACHMENT_INSPECTION_RANGE:65536))return false;
  if(range.kind==="zip")return matchesZipDirectoryEnd(bytes,range.offset);
  if(range.kind==="pdf")return matchesPdfFileEnd(bytes,range.offset);
  if(range.kind==="tar")return bytes.length===1024 &&
    (range.offset+bytes.length)%512===0 && bytes.every(byte=>byte===0);
  if(range.kind==="flac")return matchesFlacStreamInfo(bytes);
  if(range.kind==="mpeg")return bytes.length===4&&matchesFamily("mpeg",bytes);
  if(range.kind==="gzip")return matchesGzipMemberHeader(bytes,range.fileSize);
  if(range.kind==="xz"){
    // XZ allows concatenated streams and zero stream padding in multiples
    // of four. Only the final footer is in scope; do not compare its flags
    // with the first header or reject long legitimate padding.
    let end=bytes.length;
    while(end>0 && bytes[end-1]===0)end--;
    if((bytes.length-end)%4!==0 && end!==0)return false;
    const fileSize=range.offset+bytes.length;
    if(fileSize<32 || fileSize%4!==0)return false;
    if(end===0)return range.offset>0;
    if(end<2 || bytes[end-2]!==0x59 || bytes[end-1]!==0x5a)return false;
    if(end<12)return range.offset>0;
    const footer=bytes.subarray(end-12,end);
    const view=new DataView(footer.buffer,footer.byteOffset,footer.byteLength);
    if(footer[8]!==0 || (footer[9]&0xf0)!==0)return false;
    const indexBytes=(view.getUint32(4,true)+1)*4;
    if(indexBytes<8 || indexBytes>range.offset+end-24)return false;
    let crc=0xffffffff;
    for(const byte of footer.subarray(4,10)){
      crc^=byte;
      for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);
    }
    return ((crc^0xffffffff)>>>0)===view.getUint32(0,true);
  }
  if(range.kind==="7z"){
    let crc=0xffffffff;
    for(const byte of bytes){
      crc^=byte;
      for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);
    }
    return ((crc^0xffffffff)>>>0)===range.crc;
  }
  if(range.kind!=="ogg"||bytes.length<27)return false;
  // Ogg uses the non-reflected polynomial and zeros the checksum field.
  let crc=0;
  for(let i=0;i<bytes.length;i++){
    crc^=(i>=22&&i<26?0:bytes[i])<<24;
    for(let bit=0;bit<8;bit++)crc=(crc<<1)^((crc&0x80000000)?0x04c11db7:0);
  }
  return (crc>>>0)===range.crc;
}

/** RFC 1952: validate only the first member's optional fields and FHCRC.
 * Do not inflate untrusted data, claim payload CRC validation or reject a
 * legal filename/comment longer than the bounded inspection window. */
function matchesGzipMemberHeader(bytes:Uint8Array,size:number):boolean{
  if(!Number.isSafeInteger(size)||size<20||bytes.length<10||
      bytes[0]!==31||bytes[1]!==139||bytes[2]!==8||(bytes[3]&224)!==0)return false;
  const flags=bytes[3];
  const payloadEnd=size-10; // at least 2 deflate bytes and 8 trailer bytes
  let pos=10;
  const room=(n:number)=>pos+n<=payloadEnd;
  if(flags&4){
    if(!room(2)||pos+2>bytes.length)return false;
    const extra=bytes[pos]+256*bytes[pos+1];pos+=2;
    if(!room(extra))return false;
    pos+=extra;
  }
  for(const flag of [8,16]){
    if(!(flags&flag))continue;
    if(!room(1))return false;
    const end=bytes.indexOf(0,pos);
    if(end<0)return payloadEnd>bytes.length;
    if(end>=payloadEnd)return false;
    pos=end+1;
  }
  if(flags&2){
    if(!room(2))return false;
    if(pos+2>bytes.length)return payloadEnd>bytes.length;
    let crc=0xffffffff;
    for(let i=0;i<pos;i++){
      crc^=bytes[i];
      for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);
    }
    if(((crc^0xffffffff)&65535)!==(bytes[pos]+256*bytes[pos+1]))return false;
    pos+=2;
  }
  return room(0);
}

/** Mandatory first native FLAC metadata block. Validate the STREAMINFO
 * structure, not audio frames, frame CRCs, MD5 or decoded contents. */
function matchesFlacStreamInfo(bytes:Uint8Array):boolean{
  if(bytes.length!==42||bytes[0]!==102||bytes[1]!==76||bytes[2]!==97||bytes[3]!==67||
      (bytes[4]&127)!==0||bytes[5]!==0||bytes[6]!==0||bytes[7]!==34)return false;
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const minBlock=view.getUint16(8),maxBlock=view.getUint16(10);
  const minFrame=bytes[12]*65536+bytes[13]*256+bytes[14];
  const maxFrame=bytes[15]*65536+bytes[16]*256+bytes[17];
  const rate=bytes[18]*4096+bytes[19]*16+(bytes[20]>>>4);
  const bits=((bytes[20]&1)<<4)+(bytes[21]>>>4)+1;
  return minBlock>=16&&maxBlock>=minBlock&&(!minFrame||!maxFrame||maxFrame>=minFrame)&&
    rate>0&&rate<=655350&&bits>=4&&bits<=32;
}


/** Single-file ZIP end-of-central-directory bounds. Does not inflate,
 * inspect entries, authenticate CRCs or claim Office content is harmless.
 * ZIP64 with sentinel lengths requires a plausible preceding locator. */
function matchesZipDirectoryEnd(bytes:Uint8Array,offset:number):boolean{
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  for(let at=bytes.length-22;at>=Math.max(0,bytes.length-65557);at--){
    if(view.getUint32(at,true)!==0x06054b50||at+22+view.getUint16(at+20,true)!==bytes.length)continue;
    if(view.getUint16(at+4,true)!==0||view.getUint16(at+6,true)!==0)continue;
    const diskEntries=view.getUint16(at+8,true),entries=view.getUint16(at+10,true);
    if(diskEntries!==entries)continue;
    const length=view.getUint32(at+12,true),start=view.getUint32(at+16,true);
    const end=offset+at;
    if(length===0xffffffff||start===0xffffffff){
      if(at<20||view.getUint32(at-20,true)!==0x07064b50||
        view.getUint32(at-16,true)!==0||view.getUint32(at-4,true)!==1)continue;
      const zip64=view.getUint32(at-12,true)+view.getUint32(at-8,true)*0x100000000;
      if(!Number.isSafeInteger(zip64)||zip64<0||zip64+56>end-20)continue;
      return true;
    }
    if(start+length>end||length<entries*46)continue;
    if(entries===0&&(length!==0||start!==0))continue;
    if(entries>0&&start<30)continue;
    // If the first central-directory record is in our bounded tail,
    // require its signature and minimum header, not just a fake EOCD.
    const local=start-offset;
    if(entries>0&&local>=0&&
      (local+46>at||view.getUint32(local,true)!==0x02014b50))continue;
    // When the complete central directory is within the bounded tail,
    // validate all record boundaries and local header references, not just
    // the first signature. Large directories and ZIP64 remain partial checks.
    if(entries>0&&local>=0&&entries!==0xffff&&
      !matchesBoundedZipDirectory(view,bytes,offset,local,length,entries,start))continue;
    return true;
  }
  return false;
}


/** Standard single-disk central directory. No inflation or extraction. */
function matchesBoundedZipDirectory(view:DataView,bytes:Uint8Array,offset:number,
  begin:number,length:number,entries:number,centralStart:number):boolean{
  const end=begin+length;
  if(end>bytes.length)return false;
  let pos=begin;
  for(let i=0;i<entries;i++){
    if(pos+46>end||view.getUint32(pos,true)!==0x02014b50)return false;
    const name=view.getUint16(pos+28,true),extra=view.getUint16(pos+30,true),
      comment=view.getUint16(pos+32,true),disk=view.getUint16(pos+34,true);
    const next=pos+46+name+extra+comment;
    if(next>end||name===0||(disk!==0&&disk!==0xffff))return false;
    const localOffset=view.getUint32(pos+42,true);
    if(localOffset!==0xffffffff){
      if(localOffset+30>centralStart)return false;
      const at=localOffset-offset;
      if(at>=0){
        if(at+30>begin||view.getUint32(at,true)!==0x04034b50)return false;
        const localName=view.getUint16(at+26,true),localExtra=view.getUint16(at+28,true);
        if(at+30+localName+localExtra>begin||localName!==name||
          view.getUint16(at+8,true)!==view.getUint16(pos+10,true))return false;
        for(let j=0;j<name;j++)if(bytes[at+30+j]!==bytes[pos+46+j])return false;
        const compressed=view.getUint32(pos+20,true);
        if(compressed!==0xffffffff&&at+30+localName+localExtra+compressed>begin)return false;
      }
    }
    pos=next;
  }
  // APPNOTE permits one digital signature after directory entries.
  return pos===end||(pos+6<=end&&view.getUint32(pos,true)===0x05054b50&&
    pos+6+view.getUint16(pos+4,true)===end);
}

/** Final PDF revision must have a bounded, plausible startxref/EOF pair.
 * Supports both classic xref tables and xref streams; does not resolve
 * objects, inspect embedded scripts or assert full PDF validity. */
function matchesPdfFileEnd(bytes:Uint8Array,offset:number):boolean{
  const tail=new TextDecoder("latin1").decode(bytes);
  const match=/(?:^|[\r\n])startxref[\x00\t\n\f\r ]+([0-9]{1,16})[\x00\t\n\f\r ]+%%EOF[\x00\t\n\f\r ]*$/.exec(tail);
  if(!match)return false;
  const xref=Number(match[1]);
  return Number.isSafeInteger(xref)&&xref>=9&&xref<offset+match.index;
}
