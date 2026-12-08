// Conservative offline extension risk check; this is NOT antivirus scanning.
// Layer 1: EXIF/metadata stripping (pre-upload)
// Layer 2: Post-download threat simulation

import { matchesDeclaredAttachmentFormat, attachmentChecksumRange, matchesAttachmentChecksum, MAX_ATTACHMENT_INSPECTION_RANGE } from "./attachment-format-policy";

function attachmentAbortError(): DOMException {
  return new DOMException("Attachment preparation cancelled", "AbortError");
}
function checkAttachmentAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw attachmentAbortError();
}

export interface ScanResult {
  safe: boolean;
  threatType?: "virus" | "spyware" | "malware";
  fileName: string;
}

/**
 * Remove metadata from outgoing images. Fail closed: silently returning the
 * original image on a decoder/canvas failure leaks EXIF/GPS data.
 * Animated/HEIC/AVIF formats require a dedicated privacy-preserving encoder.
 */
export function canScrubImageType(mime: string): boolean {
  return ["image/jpeg", "image/png", "image/webp", "image/bmp"].includes(mime.toLowerCase());
}

/**
 * Bound decoded canvas memory while preserving aspect ratio. 50-200 MP
 * phone images would otherwise allocate enormous RGBA canvases during EXIF
 * removal and crash the Android WebView before the file could be sent.
 */
export function safeScrubCanvasSize(width: number, height: number): { width: number; height: number } {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width <= 0 || height <= 0 || width > 65_535 || height > 65_535 ||
      width * height > 250_000_000)
    throw new Error("Image dimensions are unsupported for private metadata stripping");
  const max = 4096;
  const factor = Math.min(1, max / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * factor)),
    height: Math.max(1, Math.round(height * factor)),
  };
}

/** A stalled Android decoder must not leave an upload pending indefinitely.
 * A failure never falls back to uploading the image with EXIF intact.
 */
export function decodePrivateImage(
  image: HTMLImageElement, src: string, timeoutMs = 20_000, signal?: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (error?: Error) => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      image.onload = null;
      image.onerror = null;
      if (error) {
        try { image.src = ""; } catch { /* the original decoder error wins */ }
        reject(error);
      } else resolve();
    };
    const abort = () => settle(attachmentAbortError());
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    image.onload = () => settle();
    image.onerror = () => settle(new Error("Unable to decode image for metadata removal"));
    timer = setTimeout(() => settle(new Error("Image metadata removal decode timed out")), timeoutMs);
    try { image.src = src; }
    catch { settle(new Error("Unable to start private image decoding")); }
  });
}

/** Android's canvas encoder may never invoke toBlob during a renderer stall.
 * Never return the original private file when this step fails.
 */
export function encodePrivateCanvas(
  canvas: HTMLCanvasElement, mime: string, timeoutMs = 20_000, signal?: AbortSignal,
): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (blob: Blob | null, error?: Error) => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error || !blob || blob.size === 0 || blob.type !== mime)
        reject(error ?? new Error("Unable to verify metadata-free image output"));
      else resolve(blob);
    };
    const abort = () => settle(null, attachmentAbortError());
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    timer = setTimeout(() => settle(null, new Error("Image metadata removal encode timed out")), timeoutMs);
    try { canvas.toBlob((blob) => settle(blob), mime, 0.92); }
    catch { settle(null, new Error("Secure image encoding failed")); }
  });
}

export async function stripExifMetadata(file: File, signal?: AbortSignal): Promise<File> {
  checkAttachmentAbort(signal);
  if (!file.type.startsWith("image/")) return file;
  if (!canScrubImageType(file.type))
    throw new Error("This image format cannot be safely stripped of private metadata");

  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await decodePrivateImage(img, url, 20_000, signal);
    checkAttachmentAbort(signal);
    const bounds = safeScrubCanvasSize(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = bounds.width;
    canvas.height = bounds.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Secure image re-encoding is unavailable");
    try {
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      // Canvas normally does not encode BMP; use JPEG and update the filename.
      const outputType = file.type === "image/bmp" ? "image/jpeg" : file.type;
      const encoded = await encodePrivateCanvas(canvas, outputType, 20_000, signal);
      checkAttachmentAbort(signal);
      const filename = file.type === "image/bmp"
        ? file.name.replace(/\.bmp$/i, "") + ".jpg" : file.name;
      return new File([encoded], filename, { type: outputType, lastModified: Date.now() });
    } finally {
      // Release the potentially large decoded pixel buffer after encode or timeout.
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Conservative local extension policy, not a malware scan.
 * The return value only means the extension was not blocked.
 * Never advertise it as proof the file contains no malware.
 */
export function simulateSecurityScan(
  fileName: string,
  isInternalRecording: boolean = false,
): ScanResult {
  // Internal voice recordings bypass scanning
  if (isInternalRecording) {
    return { safe: true, fileName };
  }

  // This quick check is used before the full header inspection by some
  // upload/preview routes. Keep its filename rules consistent with the full
  // scanner so renamed executables are not shown as provisionally "safe".
  if (typeof fileName !== "string") return { safe: false, threatType: "malware", fileName };
  const normalized = fileName.normalize("NFKC").toLowerCase();
  // Windows and some document providers trim terminal dots/spaces. Reject
  // ambiguous names instead of allowing a hidden executable suffix.
  if (normalized.trim() !== normalized || /[. ]$/.test(normalized) ||
      normalized.split(".").slice(1).some(part => part.length === 0 || part.trim() !== part))
    return { safe: false, threatType: "malware", fileName };
  const dangerousExtension = /\.(exe|bat|cmd|scr|pif|vbs|vbe|js|jse|mjs|cjs|wsf|wsh|com|ps1|psm1|sh|bash|command|reg|lnk|url|scf|sct|cpl|desktop|svg|svgz|html?|xhtml|hta|apk|jar|dex|so|dll|msi)$/i;
  const dangerousMiddle = /\.(exe|bat|cmd|scr|pif|vbs|vbe|js|jse|mjs|cjs|wsf|wsh|com|ps1|psm1|sh|bash|command|reg|lnk|url|scf|sct|cpl|desktop|hta|apk|jar|dex|so|dll|msi)\./i;
  if (!normalized || normalized.length > 255 ||
      /[\u0000-\u001f\u007f\\/\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(normalized) ||
      /[:]/.test(normalized) || dangerousExtension.test(normalized) || dangerousMiddle.test(normalized))
    return { safe: false, threatType: "malware", fileName };

  return { safe: true, fileName };
}

/**
 * Offline signature checks for a file chosen for upload. A filename or MIME
 * type alone can be forged. This does NOT certify the file as malware-free.
 */
/** UTF-8 BOM and leading whitespace cannot disguise an executable document. */
export function isActiveContentHeader(header: Uint8Array): boolean {
  const prefix = header.subarray(0, 2048);
  const encoding = prefix[0] === 0xff && prefix[1] === 0xfe ? "utf-16le" :
    prefix[0] === 0xfe && prefix[1] === 0xff ? "utf-16be" : "utf-8";
  const head = new TextDecoder(encoding).decode(prefix)
    .replace(/^\uFEFF/, "").trimStart();
  // XML declarations and comments may precede active SVG/HTML markup.
  const markup = head.replace(/^(?:\s*<\?xml\b[^?]*\?>|\s*<!--[\s\S]*?-->)+\s*/i, "");
  return /^(?:#!|<\s*(?:!doctype\s+html|html|head|body|script|svg|iframe|object|embed|meta|link|style|form|frameset|applet)\b|<\?php\b)/i.test(markup);
}

/** Image filename, declared MIME and binary header must agree. */
export function imageFilenameMatchesMime(fileName: string, detectedMime: string): boolean {
  const extensions: Record<string, readonly string[]> = {
    "image/jpeg": ["jpg", "jpeg", "jpe"],
    "image/png": ["png"],
    "image/gif": ["gif"],
    "image/webp": ["webp"],
    "image/bmp": ["bmp", "dib"],
    "image/heic": ["heic", "heif"],
    "image/avif": ["avif"],
  };
  const extension = fileName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  // Some camera providers supply extensionless files. Those are accepted
  // only when the MIME and actual bytes have already matched.
  return !extension || (extensions[detectedMime]?.includes(extension) ?? false);
}

export function inspectAttachmentHeader(
  fileName: string, declaredMime: string, header: Uint8Array, sizeBytes?: number,
): ScanResult {
  // A signed Tor payload may still contain malformed runtime types.
  // Reject without calling .normalize(), .toLowerCase() or reading bytes.
  if (typeof fileName !== "string" || typeof declaredMime !== "string" ||
      !(header instanceof Uint8Array)) {
    return {
      safe: false, threatType: "malware",
      fileName: typeof fileName === "string" ? fileName : "",
    };
  }
  // NFKC exposes full-width dots and letters in executable suffixes.
  // Keep the original visible name but assess its canonicalized meaning.
  const normalizedName = fileName.normalize("NFKC");
  const byName = simulateSecurityScan(normalizedName);
  if (!byName.safe) return { ...byName, fileName };
  const blocked = (): ScanResult => ({ safe: false, threatType: "malware", fileName });
  const mime = declaredMime.toLowerCase().split(";")[0].trim();
  const name = normalizedName.toLowerCase();
  // Treat scripts, path spoofing and double executable extensions as unsafe
  // even when the declared final suffix looks like a supported image.
  if (!name || name.length > 255 ||
      /[\u0000-\u001f\u007f\\/\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(name) ||
      /\.(exe|bat|cmd|scr|pif|vbs|js|mjs|cjs|wsf|com|ps1|hta|apk|jar|dex|so|dll|msi|lnk|desktop)\./i.test(name))
    return blocked();
  const starts = (...bytes: number[]) => bytes.every((b, i) => header[i] === b);
  const ascii = (start: number, count: number) =>
    String.fromCharCode(...header.subarray(start, start + count));
  // Known executable formats, scripts and active HTML/SVG are not safe to
  // silently accept just because they have been renamed to .jpg or .txt.
  if (starts(0x4d, 0x5a) || starts(0x7f, 0x45, 0x4c, 0x46) ||
      starts(0x23, 0x21) ||
      // All standard Mach-O endianness/width variants, universal binaries,
      // Java class, Android DEX/compact DEX and WebAssembly bytecode.
      starts(0xfe, 0xed, 0xfa, 0xce) || starts(0xce, 0xfa, 0xed, 0xfe) ||
      starts(0xfe, 0xed, 0xfa, 0xcf) || starts(0xcf, 0xfa, 0xed, 0xfe) ||
      starts(0xca, 0xfe, 0xba, 0xbe) || starts(0xbe, 0xba, 0xfe, 0xca) ||
      starts(0xca, 0xfe, 0xba, 0xbf) || starts(0xbf, 0xba, 0xfe, 0xca) ||
      ascii(0, 4) === "dex\n" || ascii(0, 4) === "cdex" ||
      starts(0x00, 0x61, 0x73, 0x6d) ||
      isActiveContentHeader(header))
    return blocked();
  if (/\.(svg|svgz|html?|xhtml|hta|apk|jar|dex|so|dll|msi)$/i.test(name) ||
      ["image/svg+xml", "text/html", "application/xhtml+xml",
        "application/javascript", "text/javascript", "application/ecmascript",
        "text/ecmascript", "application/wasm", "application/vnd.android.package-archive",
        "application/java-archive", "application/x-dex", "application/x-sh",
        "application/x-executable", "application/x-msdownload"].includes(mime))
    return blocked();

  const detectedImage =
    starts(0xff, 0xd8, 0xff) ? "image/jpeg" :
    starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) ? "image/png" :
    (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") ? "image/gif" :
    (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") ? "image/webp" :
    starts(0x42, 0x4d) ? "image/bmp" :
    (ascii(4, 4) === "ftyp" && /^(heic|heix|hevc|mif1)$/.test(ascii(8, 4))) ? "image/heic" :
    (ascii(4, 4) === "ftyp" && /^(avif|avis)$/.test(ascii(8, 4))) ? "image/avif" :
    null;

  // A renamed/incorrectly labelled image must never bypass metadata
  // stripping by claiming to be text/plain or application/octet-stream.
  if (detectedImage && !mime.startsWith("image/")) return blocked();
  if (detectedImage && !imageFilenameMatchesMime(name, detectedImage)) return blocked();
  if (mime.startsWith("image/")) {
    const normalMime = mime === "image/jpg" ? "image/jpeg" :
      mime === "image/heif" ? "image/heic" : mime;
    if (!detectedImage || normalMime !== detectedImage) return blocked();
  }
  // Verify known document/audio/video container signatures as well as images.
  if (!matchesDeclaredAttachmentFormat(name, mime, header, sizeBytes)) return blocked();
  // A matching header is not a full parser or proof of absence of malware.
  return { safe: true, fileName };
}

/** A broken provider or stalled Blob read must not keep upload or
 * protected media opening pending forever. Never approve unread bytes. */
export async function readAttachmentHeader(blob: Blob, timeoutMs = 20_000, signal?: AbortSignal): Promise<Uint8Array> {
  return readAttachmentRange(blob,0,Math.min(2048,blob.size),timeoutMs,signal);
}
async function readAttachmentRange(blob:Blob,offset:number,length:number,timeoutMs:number,signal?:AbortSignal):Promise<Uint8Array>{
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120_000)
    throw new Error("Invalid attachment inspection timeout");
  if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(length)||length<0||
      length>MAX_ATTACHMENT_INSPECTION_RANGE||!Number.isSafeInteger(offset+length)||offset+length>blob.size)
    throw new Error("Invalid attachment inspection range");
  checkAttachmentAbort(signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  let abandoned = false;
  try {
    const read = Promise.resolve().then(() => {
      checkAttachmentAbort(signal);
      return blob.slice(offset,offset+length).arrayBuffer();
    }).then(bytes => {
      if (abandoned || signal?.aborted) {
        new Uint8Array(bytes).fill(0);
        throw attachmentAbortError();
      }
      return bytes;
    });
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abandoned = true;
        reject(new Error("Attachment signature read timed out"));
      }, timeoutMs);
    });
    const cancellation = new Promise<never>((_, reject) => {
      abort = () => { abandoned = true; reject(attachmentAbortError()); };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
    const bytes = await Promise.race([read, timeout, cancellation]);
    if (signal?.aborted || bytes.byteLength !== length) {
      new Uint8Array(bytes).fill(0);
      checkAttachmentAbort(signal);
      throw new Error("Incomplete attachment signature");
    }
    return new Uint8Array(bytes);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
  }
}

export async function inspectAttachmentBlob(
  name: string, mimeType: string, blob: Blob, signal?: AbortSignal,
): Promise<ScanResult> {
  const header = await readAttachmentHeader(blob, 20_000, signal);
  try {
    checkAttachmentAbort(signal);
    const result=inspectAttachmentHeader(name,mimeType,header,blob.size);
    if(!result.safe)return result;
    const range=attachmentChecksumRange(name.normalize("NFKC").toLowerCase(),
      mimeType.toLowerCase().split(";")[0].trim(),header,blob.size);
    if(!range)return result;
    const within=range.offset+range.length<=header.length;
    const bytes=within?header.subarray(range.offset,range.offset+range.length):
      await readAttachmentRange(blob,range.offset,range.length,20_000,signal);
    try{
      checkAttachmentAbort(signal);
      return matchesAttachmentChecksum(range,bytes)?result:
        {safe:false,threatType:"malware",fileName:name};
    }finally{if(!within)bytes.fill(0);}
  } finally { header.fill(0); }
}

export async function inspectAttachmentFile(file: File): Promise<ScanResult> {
  return inspectAttachmentBlob(file.name, file.type, file);
}

/**
 * Get localized blocked file message
 */
export function getBlockedFileMessage(
  lang: string,
  type: "photo" | "file",
): { title: string; footer: string } {
  if (lang === "kk") {
    const item = type === "photo" ? "фото" : "файл";
    return {
      title: `Қауіпті болуы мүмкін файл түрі: ${item}`,
      footer: "Файл атауы, түрі немесе бастапқы деректері қауіпсіздік тексерісінен өтпеді. Антивирустық тексеріс жүргізілген жоқ.",
    };
  }
  if (lang === "ru") {
    const item = type === "photo" ? "фото" : "файл";
    return {
      title: `Небезопасный тип файла: ${item}`,
      footer: "Имя, тип или начальные данные файла не прошли проверку безопасности. Антивирусная проверка не проводилась.",
    };
  }
  const item = type === "photo" ? "photo" : "file";
  return {
    title: `Potentially unsafe file type: ${item}`,
    footer: "The file name, type or header failed safety checks. No antivirus scan was performed.",
  };
}
