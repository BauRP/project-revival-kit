import { describe, it, expect, vi } from "vitest";
import { inspectAttachmentHeader, inspectAttachmentBlob, simulateSecurityScan, canScrubImageType, safeScrubCanvasSize, readAttachmentHeader } from "../security-scan";

const check = (name: string, mime: string, bytes: number[]) =>
  inspectAttachmentHeader(name, mime, new Uint8Array(bytes));

describe("offline attachment header policy", () => {
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  it("accepts a genuine PNG and JPEG image", () => {
    expect(check("photo.png", "image/png", png).safe).toBe(true);
    expect(check("photo.jpg", "image/jpeg", [0xff, 0xd8, 0xff, 0xe0]).safe).toBe(true);
  });
  it("rejects disguised executables regardless of file extension", () => {
    expect(check("photo.png", "image/png", [0x4d, 0x5a, 0x90]).safe).toBe(false);
    expect(check("notes.txt", "text/plain", [0x7f, 0x45, 0x4c, 0x46]).safe).toBe(false);
    expect(check("song.mp3", "audio/mpeg", [0x23, 0x21, 0x2f]).safe).toBe(false);
  });
  it("rejects a renamed image when the extension, MIME and actual bytes disagree", () => {
    expect(check("photo.png", "image/jpeg", [0xff, 0xd8, 0xff, 0xe0]).safe).toBe(false);
    expect(check("photo.txt", "image/png", png).safe).toBe(false);
    expect(check("photo.jpg", "image/png", png).safe).toBe(false);
    expect(check("photo.jpeg", "image/jpeg", [0xff, 0xd8, 0xff, 0xe0]).safe).toBe(true);
    expect(check("untitled", "image/png", png).safe).toBe(true);
  });
  it("rejects forged image MIME and active documents", () => {
    expect(check("photo.jpg", "image/jpeg", png).safe).toBe(false);
    expect(check("vector.svg", "image/svg+xml", [...new TextEncoder().encode("<svg>")]).safe).toBe(false);
    expect(check("page.txt", "text/plain", [...new TextEncoder().encode("<script>")]).safe).toBe(false);
  });
  it("does not incorrectly claim a plain text document contains no malware", () => {
    expect(check("letter.txt", "text/plain", [...new TextEncoder().encode("hello")]).safe).toBe(true);
  });
});

describe("metadata privacy policy", () => {
  it("allows only image formats that the local encoder can safely scrub", () => {
    expect(canScrubImageType("image/jpeg")).toBe(true);
    expect(canScrubImageType("image/png")).toBe(true);
    expect(canScrubImageType("image/webp")).toBe(true);
    expect(canScrubImageType("image/bmp")).toBe(true);
    expect(canScrubImageType("image/gif")).toBe(false);
    expect(canScrubImageType("image/heic")).toBe(false);
  });

  it("rejects images with no declared MIME, preventing unsanitized upload", () => {
    expect(check("photo.jpg", "", [0xff, 0xd8, 0xff, 0xe0]).safe).toBe(false);
    expect(check("photo.txt", "text/plain", [0xff, 0xd8, 0xff, 0xe0]).safe).toBe(false);
    expect(check("photo.bin", "application/octet-stream", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).safe).toBe(false);
  });
});

describe("received attachment safety", () => {
  it("rejects a remote executable disguised as a text file before preview", async () => {
    const blob = new Blob([new Uint8Array([0x4d, 0x5a, 0x90])]);
    expect((await inspectAttachmentBlob("readme.txt", "text/plain", blob)).safe).toBe(false);
  });
  it("accepts a correctly labelled PNG from Tor", async () => {
    const blob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])]);
    expect((await inspectAttachmentBlob("pic.png", "image/png", blob)).safe).toBe(true);
  });
});

describe("bounded metadata-stripping canvas for high-resolution phones", () => {
  it("keeps a normal screenshot at its original dimensions", () => {
    expect(safeScrubCanvasSize(1920,1080)).toEqual({width:1920,height:1080});
  });
  it("downsamples a 50 MP camera photo before allocating a canvas", () => {
    const size = safeScrubCanvasSize(8192,6144);
    expect(size.width).toBe(4096);
    expect(size.height).toBe(3072);
  });
  it("fails closed on impossible and corrupted dimensions", () => {
    expect(() => safeScrubCanvasSize(0,100)).toThrow();
    expect(() => safeScrubCanvasSize(2e9,2e9)).toThrow();
    expect(() => safeScrubCanvasSize(NaN,1)).toThrow();
  });
});

describe("untrusted attachment path and script suffixes", () => {
  const jpeg = new Uint8Array([0xff,0xd8,0xff,0xe0]);
  it("rejects executable double extensions even with valid JPEG signatures", () => {
    expect(inspectAttachmentHeader("invoice.apk.jpg","image/jpeg",jpeg).safe).toBe(false);
    expect(inspectAttachmentHeader("script.ps1.txt","text/plain",new Uint8Array([0x61])).safe).toBe(false);
  });
  it("rejects a path separator in any peer-supplied filename", () => {
    expect(inspectAttachmentHeader("../photo.jpg","image/jpeg",jpeg).safe).toBe(false);
    expect(inspectAttachmentHeader("dir\\photo.jpg","image/jpeg",jpeg).safe).toBe(false);
  });
  it("rejects direct scripts even when their content looks benign", () => {
    expect(inspectAttachmentHeader("run.ps1","text/plain",new Uint8Array([0x61])).safe).toBe(false);
    expect(inspectAttachmentHeader("run.sh","text/plain",new Uint8Array([0x61])).safe).toBe(false);
  });
});

describe("active document content sniffing", () => {
  it("blocks HTML and SVG hidden behind Unicode BOM and whitespace", () => {
    const bytes = new TextEncoder().encode("\uFEFF \n<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    expect(inspectAttachmentHeader("innocent.txt","text/plain",bytes).safe).toBe(false);
    const html = new TextEncoder().encode("\uFEFF <iframe src='remote'></iframe>");
    expect(inspectAttachmentHeader("innocent.txt","text/plain",html).safe).toBe(false);
  });
  it("blocks UTF-8 BOM + executable shebang even with a text extension", () => {
    const shell = new TextEncoder().encode("\uFEFF#!/bin/sh\nrm something");
    expect(inspectAttachmentHeader("notes.txt","text/plain",shell).safe).toBe(false);
  });
});


describe("bounded header sniff and unsafe Unicode filenames", () => {
  it("rejects active HTML beyond the old 64-byte prefix", async () => {
    const text = " ".repeat(120) + "<script>alert('x')</script>";
    const raw = new Blob([text], { type: "text/plain" });
    expect((await inspectAttachmentBlob("note.txt","text/plain",raw)).safe).toBe(false);
  });
  it("rejects right-to-left filename tricks", () => {
    expect(check("photo\‮gpj.exe","image/jpeg",[0xff,0xd8,0xff]).safe).toBe(false);
    expect(check("photo\⁦.png","image/png",[0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).safe).toBe(false);
  });
});

describe("full-width executable suffix and direction-mark spoofing", () => {
  it("blocks disguised executable suffixes after Unicode NFKC normalization", () => {
    const jpeg = [0xff, 0xd8, 0xff, 0xe0];
    expect(check("invoice．ａｐｋ.jpg", "image/jpeg", jpeg).safe).toBe(false);
    expect(check("runner．ｓｈ", "text/plain", [65]).safe).toBe(false);
    expect(check("photo．png", "image/png",
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).safe).toBe(true);
  });
  it("rejects invisible bidirectional marks in names", () => {
    expect(check("image\u200f.jpg", "image/jpeg", [0xff, 0xd8, 0xff]).safe).toBe(false);
    expect(check("picture\u061c.png", "image/png",
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).safe).toBe(false);
  });
});


describe("quick attachment scan matches protected full-header filename rules", () => {
  it("rejects executable file types and full-width spoofing before preview", () => {
    for (const fileName of [
      "package.apk", "payload.jar", "module.so", "invoice.js",
      "photo.apk.jpg", "invoice．ａｐｋ.jpg", "profile.svg",
      "hidden\u2066.jpg", "../photo.png", "dir\\\\photo.jpg",
    ]) {
      expect(simulateSecurityScan(fileName).safe).toBe(false);
    }
    expect(simulateSecurityScan("family-photo.png").safe).toBe(true);
    expect(simulateSecurityScan("sound-recording.m4a").safe).toBe(true);
  });
  it("does not claim that an extension-only check is an antivirus", () => {
    expect(simulateSecurityScan("notes.txt").safe).toBe(true);
    expect(simulateSecurityScan("notes.txt").threatType).toBeUndefined();
  });
});

describe("malformed inbound Tor attachment runtime types", () => {
  it("returns blocked instead of crashing on wrong signed payload fields", () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff]);
    for (const value of [null, ["photo.jpg"], {name:"photo.jpg"}, 42]) {
      expect(inspectAttachmentHeader(value as unknown as string, "image/jpeg", bytes).safe).toBe(false);
      expect(inspectAttachmentHeader("photo.jpg", value as unknown as string, bytes).safe).toBe(false);
    }
    expect(inspectAttachmentHeader("photo.jpg", "image/jpeg", null as unknown as Uint8Array).safe)
      .toBe(false);
    expect(inspectAttachmentHeader("photo.jpg", "image/jpeg", bytes).safe).toBe(true);
  });
});

describe("offline PDF and media container verification", () => {
  const bytes = (s: string) => [...new TextEncoder().encode(s)];
  it("checks PDF even when an Android provider omits MIME", () => {
    expect(check("doc.pdf", "application/pdf", bytes("%PDF-1.7\n")).safe).toBe(true);
    expect(check("doc.pdf", "application/octet-stream", bytes("%PDF-2.0\n")).safe).toBe(true);
    expect(check("doc.pdf", "application/pdf", bytes("not a pdf")).safe).toBe(false);
    expect(check("untitled", "application/pdf", bytes("not a pdf")).safe).toBe(false);
  });
  it("verifies WAV and FLAC without treating other RIFF containers as WAV", () => {
    expect(check("voice.wav", "audio/wav", bytes("RIFF0000WAVE")).safe).toBe(true);
    expect(check("voice.wav", "audio/wav", bytes("RIFF0000AVI ")).safe).toBe(false);
    expect(check("music.flac", "audio/flac", bytes("fLaC")).safe).toBe(true);
    expect(check("music.flac", "audio/flac", bytes("invalid")).safe).toBe(false);
  });
  it("supports voice messages in Ogg, M4A and WebM containers", () => {
    const ogg = [...bytes("OggS"), ...new Array(23).fill(0)];
    expect(check("voice.ogg", "audio/ogg; codecs=opus", ogg).safe).toBe(true);
    expect(check("voice.m4a", "audio/mp4", [0,0,0,24,...bytes("ftypM4A ")]).safe).toBe(true);
    expect(check("voice.webm", "audio/webm;codecs=opus", [0x1a,0x45,0xdf,0xa3]).safe).toBe(true);
    expect(check("voice.ogg", "audio/ogg", bytes("OggS")).safe).toBe(false);
  });
  it("rejects incompatible explicit MIME and suffix families", () => {
    expect(check("video.mp4", "audio/wav", bytes("RIFF0000WAVE")).safe).toBe(false);
    expect(check("doc.pdf", "video/mp4", bytes("%PDF-1.7")).safe).toBe(false);
    expect(check("video.mp4", "video/mp4", bytes("plain text")).safe).toBe(false);
    expect(check("video.webm", "video/webm", bytes("plain text")).safe).toBe(false);
  });
  it("accepts tagged and untagged MPEG audio headers", () => {
    expect(check("music.mp3", "audio/mpeg", [...bytes("ID3"), ...new Array(7).fill(0)]).safe).toBe(true);
    expect(check("music.mp3", "audio/mpeg", [0xff,0xfb,0x90,0x64]).safe).toBe(true);
    expect(check("music.mp3", "audio/mpeg", [0xff,0xff,0xff,0xff]).safe).toBe(false);
  });
  it("preserves generic attachments and checks downloaded files before preview", async () => {
    expect(check("archive.bin", "application/octet-stream", [1,2,3]).safe).toBe(true);
    expect((await inspectAttachmentBlob("video.mp4", "video/mp4", new Blob(["wrong format"]))).safe).toBe(false);
    expect((await inspectAttachmentBlob("doc.pdf", "application/pdf", new Blob(["%PDF-1.7\nxref\n0 1\n0000000000 65535 f\ntrailer\n<< /Size 1 >>\nstartxref\n9\n%%EOF\n"]))).safe).toBe(true);
  });
});


describe("extended executable and active document checks", () => {
  it("rejects renamed DEX, universal Mach-O, Java class and WebAssembly", () => {
    for (const header of [
      [0xca,0xfe,0xba,0xbe], [0xbe,0xba,0xfe,0xca],
      [0xfe,0xed,0xfa,0xcf], [0xce,0xfa,0xed,0xfe],
      [0xca,0xfe,0xba,0xbf], [0xbf,0xba,0xfe,0xca],
      [0x64,0x65,0x78,0x0a,0x30,0x33,0x35,0],
      [0x63,0x64,0x65,0x78], [0,0x61,0x73,0x6d],
    ]) expect(check("notes.bin", "application/octet-stream", header).safe).toBe(false);
  });
  it("rejects executable MIME even if its signature is unknown", () => {
    for (const mime of ["application/wasm", "application/java-archive",
      "application/vnd.android.package-archive", "application/xhtml+xml",
      "text/javascript", "application/x-sh"]) {
      expect(check("document.bin", mime, [1,2,3]).safe).toBe(false);
    }
  });
  it("detects UTF-16 markup and XML declarations before SVG", () => {
    const text = "<script>alert(1)</script>";
    const little = [255,254,...Array.from(text).flatMap(ch => [ch.charCodeAt(0),0])];
    const big = [254,255,...Array.from(text).flatMap(ch => [0,ch.charCodeAt(0)])];
    expect(check("note.txt", "text/plain", little).safe).toBe(false);
    expect(check("note.txt", "text/plain", big).safe).toBe(false);
    expect(check("note.txt","text/plain", [...new TextEncoder().encode(
      '<?xml version="1.0"?> <!--comment--> <svg></svg>')]).safe).toBe(false);
    expect(check("data.xml","application/xml",[...new TextEncoder().encode(
      '<?xml version="1.0"?><data>ok</data>')]).safe).toBe(true);
  });
  it("reads no more than 2048 bytes and rejects incomplete reads", async () => {
    expect((await readAttachmentHeader(new Blob([new Uint8Array(4096)]))).length).toBe(2048);
    const partial = { size: 10, slice: () => ({ arrayBuffer: async () => new ArrayBuffer(2) }) } as unknown as Blob;
    await expect(readAttachmentHeader(partial)).rejects.toThrow("Incomplete");
  });
  it("times out a stalled header read and ignores late completion", async () => {
    vi.useFakeTimers();
    try {
      let finish!: (bytes: ArrayBuffer) => void;
      const stalled = { size: 4, slice: () => ({ arrayBuffer: () =>
        new Promise<ArrayBuffer>(resolve => { finish = resolve; }) }) } as unknown as Blob;
      const pending = readAttachmentHeader(stalled, 100);
      const assertion = expect(pending).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(100);
      await assertion;
      finish(new ArrayBuffer(4));
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

describe("offline archive and office container headers", () => {
  const zip = [0x50,0x4b,3,4,...new Array(26).fill(0)];
  it("accepts ZIP-family files and rejects unrelated signatures", () => {
    expect(check("file.docx","application/vnd.openxmlformats-officedocument.wordprocessingml.document",zip).safe).toBe(true);
    expect(check("file.xlsx","application/octet-stream",zip).safe).toBe(true);
    expect(check("empty.zip","application/zip",[0x50,0x4b,5,6,...new Array(18).fill(0)]).safe).toBe(true);
    expect(check("file.odt","application/octet-stream",[1,2,3]).safe).toBe(false);
    expect(check("file.zip","application/zip",zip.slice(0,4)).safe).toBe(false);
  });
  it("checks RAR, 7z and gzip without decompressing untrusted input", () => {
    expect(check("file.rar","application/vnd.rar",[0x52,0x61,0x72,0x21,0x1a,7,1,0]).safe).toBe(true);
    expect(check("file.7z","application/x-7z-compressed",[0x37,0x7a,0xbc,0xaf,0x27,0x1c,0,4,0x8d,0x9b,0xd5,0x0f,...new Array(20).fill(0)]).safe).toBe(true);
    expect(check("file.tar.gz","application/gzip",[0x1f,0x8b,8,0,...new Array(6).fill(0)]).safe).toBe(true);
    expect(check("file.gz","application/gzip",[0x1f,0x8b,8,0xe0,...new Array(6).fill(0)]).safe).toBe(false);
    expect(check("file.rar","application/zip",zip).safe).toBe(false);
  });
});

describe("legacy Office, AVI and AAC bounded format checks", () => {
  it("validates AVI and AAC even with generic provider MIME", () => {
    const avi = [...new TextEncoder().encode("RIFF0000AVI ")];
    expect(check("movie.avi","application/octet-stream",avi).safe).toBe(true);
    expect(check("movie.avi","video/x-msvideo",[...new TextEncoder().encode("RIFF0000WAVE")]).safe).toBe(false);
    expect(check("voice.aac","audio/aac",[0xff,0xf1,0x50,0x80,1,0,0,0]).safe).toBe(true);
    expect(check("voice.aac","audio/aac",[0xff,0xf1,0x7c,0,0,0,0]).safe).toBe(false);
  });
  it("validates legacy Office container without claiming macro safety", () => {
    const ole = new Array(512).fill(0);
    ole.splice(0,8,0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1);
    ole.splice(28,4,0xfe,0xff,9,0);
    expect(check("sheet.xls","application/vnd.ms-excel",ole).safe).toBe(true);
    expect(check("old.doc","application/octet-stream",ole.slice(0,8)).safe).toBe(false);
    expect(check("slide.ppt","application/vnd.ms-powerpoint",[1,2,3]).safe).toBe(false);
  });
});


import { decodePrivateImage, encodePrivateCanvas, getBlockedFileMessage } from "../security-scan";
describe("cancellable private attachment preparation", () => {
  it("aborts a stalled provider read and clears a late owned buffer", async () => {
    const controller = new AbortController();
    let finish!: (value: ArrayBuffer) => void;
    const provider = {size:4,slice:()=>({arrayBuffer:()=>new Promise<ArrayBuffer>(resolve=>{finish=resolve;})})} as unknown as Blob;
    const pending = readAttachmentHeader(provider,20_000,controller.signal);
    const rejected = expect(pending).rejects.toMatchObject({name:"AbortError"});
    await Promise.resolve();
    controller.abort();
    await rejected;
    const late = new Uint8Array([1,2,3,4]);
    finish(late.buffer);
    await Promise.resolve();
    await Promise.resolve();
    expect([...late]).toEqual([0,0,0,0]);
  });
  it("does not start a provider read if already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const slice = vi.fn();
    await expect(readAttachmentHeader({size:4,slice} as unknown as Blob,20_000,controller.signal)).rejects.toMatchObject({name:"AbortError"});
    expect(slice).not.toHaveBeenCalled();
  });
  it("releases decoder callbacks and ignores a late canvas result", async () => {
    const controller = new AbortController();
    const image = {src:"",onload:null,onerror:null} as unknown as HTMLImageElement;
    const decode = decodePrivateImage(image,"blob:private",20_000,controller.signal);
    const rejected = expect(decode).rejects.toMatchObject({name:"AbortError"});
    let finish!: BlobCallback;
    const canvas = {toBlob:(callback:BlobCallback)=>{finish=callback;}} as unknown as HTMLCanvasElement;
    const encode = encodePrivateCanvas(canvas,"image/png",20_000,controller.signal);
    const rejectedEncode = expect(encode).rejects.toMatchObject({name:"AbortError"});
    controller.abort();
    await Promise.all([rejected,rejectedEncode]);
    expect(image.onload).toBeNull();
    expect(image.onerror).toBeNull();
    expect(image.src).toBe("");
    finish(new Blob(["late"],{type:"image/png"}));
  });
  it("provides localized explanations without claiming antivirus protection", () => {
    expect(getBlockedFileMessage("kk","file").footer).toContain("Антивирустық");
    expect(getBlockedFileMessage("en","file").footer).toContain("header");
    expect(getBlockedFileMessage("ru","file").footer).toContain("начальные данные");
  });
});


it("rejects ambiguous provider filenames and additional active document roots",()=>{
  for(const name of ["runner.exe ","runner.exe.","invoice.exe .jpg","image. .png"])
    expect(simulateSecurityScan(name).safe).toBe(false);
  for(const source of ["<head><script></script></head>","<meta http-equiv='refresh'>","<body>active</body>"])
    expect(inspectAttachmentHeader("notes.txt","text/plain",new TextEncoder().encode(source)).safe).toBe(false);
  expect(simulateSecurityScan("holiday photo.jpg").safe).toBe(true);
});


it("rejects Windows alternate-stream names and disguised active shortcuts before opening",()=>{
  for(const name of ["report.txt:payload","invoice.url","invoice.url.pdf","document.scf.txt","run.sct","control.cpl","script.jse","script.vbe","script.wsh"])
    expect(simulateSecurityScan(name).safe).toBe(false);
  expect(simulateSecurityScan("ordinary report.txt").safe).toBe(true);
  expect(inspectAttachmentHeader("shortcut.url.txt","text/plain",new TextEncoder().encode("text")).safe).toBe(false);
});

it("validates TAR, XZ and BZIP2 headers without decompressing archives", () => {
  const tar = new Uint8Array(512);
  tar.set(new TextEncoder().encode("report.txt"), 0);
  tar.fill(32, 148, 156);
  const checksum = tar.reduce((sum, byte) => sum + byte, 0);
  tar.set(new TextEncoder().encode(checksum.toString(8).padStart(6, "0") + "\0 "), 148);
  expect(check("report.tar", "application/x-tar", [...tar]).safe).toBe(true);
  tar[0] ^= 1;
  expect(check("report.tar", "application/x-tar", [...tar]).safe).toBe(false);
  expect(check("empty.tar", "application/octet-stream", new Array(1024).fill(0)).safe).toBe(true);
  const xz = [0xfd,0x37,0x7a,0x58,0x5a,0,0,4,0xe6,0xd6,0xb4,0x46];
  expect(check("report.xz", "application/x-xz", xz).safe).toBe(true);
  expect(check("report.xz", "application/x-xz", [...xz.slice(0,11),0]).safe).toBe(false);
  const bz = [...new TextEncoder().encode("BZh91AY&SY")];
  expect(check("report.bz2", "application/octet-stream", bz).safe).toBe(true);
  expect(check("report.bz2", "application/x-bzip2", bz.slice(0,4)).safe).toBe(false);
  expect(check("report.tar", "application/x-xz", xz).safe).toBe(false);
});

it("rejects impossible ADTS frame sizes and incomplete CRC headers", () => {
  expect(inspectAttachmentHeader("voice.aac","audio/aac",new Uint8Array([0xff,0xf1,0x50,0x80,0,0,0])).safe).toBe(false);
  expect(inspectAttachmentHeader("voice.aac","audio/aac",new Uint8Array([0xff,0xf0,0x50,0x80,2,0,0])).safe).toBe(false);
  expect(inspectAttachmentHeader("voice.aac","audio/aac",new Uint8Array([0xff,0xf0,0x50,0x80,2,0,0,0,0])).safe).toBe(true);
});
it("rejects truncated Ogg segment tables and reserved header flags", () => {
  const header=new Uint8Array(27);
  header.set(new TextEncoder().encode("OggS"));
  header[26]=2;
  expect(inspectAttachmentHeader("voice.ogg","audio/ogg",header).safe).toBe(false);
  const complete=new Uint8Array(29);complete.set(header);
  expect(inspectAttachmentHeader("voice.ogg","audio/ogg",complete).safe).toBe(true);
  complete[5]=8;
  expect(inspectAttachmentHeader("voice.ogg","audio/ogg",complete).safe).toBe(false);
});


it("rejects impossible ISO BMFF box sizes and incomplete extended headers",()=>{
  const atom=(size:number,type:string,rest:number[]=[])=>[0,0,0,size,...new TextEncoder().encode(type),...rest];
  for(const bytes of [atom(4,"mdat"),atom(8,"ftyp"),atom(0,"ftyp"),atom(1,"moov"),atom(1,"mdat",[0,0,0,0,0,0,0,8])])
    expect(check("video.mp4","video/mp4",bytes).safe).toBe(false);
  expect(check("video.mp4","video/mp4",atom(16,"ftyp",[0,0,0,0,0,0,0,0])).safe).toBe(true);
  expect(check("video.mp4","video/mp4",atom(1,"mdat",[0,0,0,0,0,0,0,16])).safe).toBe(true);
  expect(check("video.mp4","video/mp4",atom(0,"mdat")).safe).toBe(true);
});


it("rejects container headers declaring a first box or AAC frame beyond actual file size",()=>{
  const atom=(size:number,type:string,rest:number[]=[])=>new Uint8Array([0,0,0,size,...new TextEncoder().encode(type),...rest]);
  const ordinary=atom(64,"mdat");
  expect(inspectAttachmentHeader("video.mp4","video/mp4",ordinary,63).safe).toBe(false);
  expect(inspectAttachmentHeader("video.mp4","video/mp4",ordinary,64).safe).toBe(true);
  const extended=atom(1,"mdat",[0,0,0,1,0,0,0,32]);
  expect(inspectAttachmentHeader("video.mp4","video/mp4",extended,1024).safe).toBe(false);
  expect(inspectAttachmentHeader("video.mp4","video/mp4",extended,0x100000020).safe).toBe(true);
  const aac=new Uint8Array([0xff,0xf1,0x50,0x80,2,0,0]);
  expect(inspectAttachmentHeader("voice.aac","audio/aac",aac,15).safe).toBe(false);
  expect(inspectAttachmentHeader("voice.aac","audio/aac",aac,16).safe).toBe(true);
});

it("rejects ZIP and Ogg headers claiming data beyond the actual file", () => {
  const zip = new Uint8Array(30); zip.set([0x50,0x4b,3,4]);
  const view = new DataView(zip.buffer); view.setUint16(26, 10, true); view.setUint32(18, 20, true);
  expect(inspectAttachmentHeader("file.zip","application/zip",zip,39).safe).toBe(false);
  expect(inspectAttachmentHeader("file.zip","application/zip",zip,59).safe).toBe(false);
  expect(inspectAttachmentHeader("file.zip","application/zip",zip,60).safe).toBe(true);
  view.setUint16(6,8,true);
  expect(inspectAttachmentHeader("file.zip","application/zip",zip,40).safe).toBe(true);
  const end = new Uint8Array(22); end.set([0x50,0x4b,5,6]); end[20]=5;
  expect(inspectAttachmentHeader("empty.zip","application/zip",end,26).safe).toBe(false);
  expect(inspectAttachmentHeader("empty.zip","application/zip",end,27).safe).toBe(true);
  const ogg = new Uint8Array(29); ogg.set(new TextEncoder().encode("OggS")); ogg[26]=2; ogg[27]=255; ogg[28]=5;
  expect(inspectAttachmentHeader("voice.ogg","audio/ogg",ogg,288).safe).toBe(false);
  expect(inspectAttachmentHeader("voice.ogg","audio/ogg",ogg,289).safe).toBe(true);
});

it("rejects RIFF and ID3 declarations that exceed real attachment bytes",()=>{
  const riff=(type:string,bigEndian=false)=>{
    const bytes=new Uint8Array(12);bytes.set(new TextEncoder().encode(bigEndian?"RIFX":"RIFF"));
    new DataView(bytes.buffer).setUint32(4,64,!bigEndian);bytes.set(new TextEncoder().encode(type),8);return bytes;
  };
  for(const [name,mime,header] of [["voice.wav","audio/wav",riff("WAVE")],
    ["voice.wav","audio/wav",riff("WAVE",true)],["movie.avi","video/avi",riff("AVI ")]] as const){
    expect(inspectAttachmentHeader(name,mime,header,71).safe).toBe(false);
    expect(inspectAttachmentHeader(name,mime,header,72).safe).toBe(true);
  }
  const id3=new Uint8Array([73,68,51,4,0,0,0,0,0,20]);
  expect(inspectAttachmentHeader("music.mp3","audio/mpeg",id3,29).safe).toBe(false);
  expect(inspectAttachmentHeader("music.flac","audio/flac",id3,30).safe).toBe(true);
  id3[6]=128;expect(inspectAttachmentHeader("music.mp3","audio/mpeg",id3,1000).safe).toBe(false);
});

it("checks extended WAV ds64 sizes and rejects truncated RF64/BW64 containers",()=>{
  for(const kind of ["RF64","BW64"]){
    const bytes=new Uint8Array(48);const view=new DataView(bytes.buffer);
    bytes.set(new TextEncoder().encode(kind));view.setUint32(4,0xffffffff,true);
    bytes.set(new TextEncoder().encode("WAVEds64"),8);view.setUint32(16,28,true);
    view.setUint32(20,992,true);view.setUint32(28,900,true);
    expect(inspectAttachmentHeader("sound.wav","audio/wav",bytes,1000).safe).toBe(true);
    expect(inspectAttachmentHeader("sound.wav","audio/wav",bytes,999).safe).toBe(false);
    expect(inspectAttachmentHeader("sound.wav","audio/wav",bytes.slice(0,40),1000).safe).toBe(false);
    view.setUint32(44,1,true);expect(inspectAttachmentHeader("sound.wav","audio/wav",bytes,1000).safe).toBe(false);
  }
});

it("checks the 7z start-header CRC and declared next-header range",()=>{
  const header=new Uint8Array(32);
  header.set([0x37,0x7a,0xbc,0xaf,0x27,0x1c,0,4]);
  const view=new DataView(header.buffer);
  const seal=()=>{
    let crc=0xffffffff;
    for(const byte of header.subarray(12,32)){
      crc^=byte;
      for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);
    }
    view.setUint32(8,(crc^0xffffffff)>>>0,true);
  };
  view.setUint32(12,100,true);view.setUint32(20,24,true);seal();
  expect(inspectAttachmentHeader("data.7z","application/x-7z-compressed",header,156).safe).toBe(true);
  expect(inspectAttachmentHeader("data.7z","application/x-7z-compressed",header,155).safe).toBe(false);
  header[12]^=1;
  expect(inspectAttachmentHeader("data.7z","application/x-7z-compressed",header,200).safe).toBe(false);
  view.setUint32(16,0xffffffff,true);seal();
  expect(inspectAttachmentHeader("data.7z","application/x-7z-compressed",header).safe).toBe(false);
});

it("validates the full first Ogg page beyond the ordinary inspection prefix",async()=>{
  const page=new Uint8Array(27+10+2550);
  page.set(new TextEncoder().encode("OggS"));page[5]=2;page[26]=10;
  page.fill(255,27,37);
  for(let i=37;i<page.length;i++)page[i]=i&255;
  let crc=0;
  for(const byte of page){
    crc^=byte<<24;
    for(let bit=0;bit<8;bit++)crc=(crc<<1)^((crc&0x80000000)?0x04c11db7:0);
  }
  new DataView(page.buffer).setUint32(22,crc>>>0,true);
  expect((await inspectAttachmentBlob("voice.ogg","audio/ogg",new Blob([page]))).safe).toBe(true);
  page[2500]^=1;
  expect((await inspectAttachmentBlob("voice.ogg","audio/ogg",new Blob([page]))).safe).toBe(false);
});
it("checks a bounded 7z next header at its declared offset without extracting the archive",async()=>{
  const crc32=(bytes:Uint8Array)=>{
    let crc=0xffffffff;
    for(const byte of bytes){crc^=byte;for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}
    return (crc^0xffffffff)>>>0;
  };
  const data=new Uint8Array(3036);
  data.set([0x37,0x7a,0xbc,0xaf,0x27,0x1c,0,4]);
  data.set([1,2,3,4],3032);
  const view=new DataView(data.buffer);
  view.setUint32(12,3000,true);view.setUint32(20,4,true);
  view.setUint32(28,crc32(data.subarray(3032)),true);
  view.setUint32(8,crc32(data.subarray(12,32)),true);
  expect((await inspectAttachmentBlob("archive.7z","application/x-7z-compressed",new Blob([data]))).safe).toBe(true);
  data[3035]^=1;
  expect((await inspectAttachmentBlob("archive.7z","application/x-7z-compressed",new Blob([data]))).safe).toBe(false);
});

it("checks XZ footer CRC and bounds without decompression, including concatenated streams and padding",async()=>{
  const fromHex=(hex:string)=>new Uint8Array(hex.match(/../g)!.map(part=>parseInt(part,16)));
  // Real XZ streams for "hello world", using different check algorithms.
  const first=fromHex("fd377a585a0000016922de360200210116000000742fe5a301000a68656c6c6f20776f726c64000085114a0d00011f0b3d620e7a9042990d010000000001595a");
  const last=fromHex("fd377a585a000004e6d6b4460200210116000000742fe5a301000a68656c6c6f20776f726c640000da5223efcd7e03530001230bc21bfd091fb6f37d010000000004595a");
  const safe=async (...parts:Uint8Array[])=>
    (await inspectAttachmentBlob("archive.xz","application/x-xz",new Blob(parts.map(part=>part.slice().buffer as ArrayBuffer)))).safe;
  expect(await safe(first)).toBe(true);
  expect(await safe(first,new Uint8Array(4),last,new Uint8Array(8))).toBe(true);
  expect(await safe(last,new Uint8Array(65536))).toBe(true);
  expect(await safe(last,new Uint8Array(65528))).toBe(true);
  expect(await safe(last,new Uint8Array(1))).toBe(false);
  expect(await safe(last.slice(0,-4))).toBe(false);
  const bad=last.slice();bad[bad.length-12]^=1;
  expect(await safe(first,bad)).toBe(false);
});

it("checks GZIP optional fields and header CRC without decompressing the payload",async()=>{
  // Empty DEFLATE stream with an RFC1952 filename, comment and FHCRC.
  const head=[31,139,8,26,0,0,0,0,0,255,97,0,98,0];
  let crc=0xffffffff;
  for(const byte of head){crc^=byte;for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}
  crc=(crc^0xffffffff)>>>0;
  const good=new Uint8Array([...head,crc&255,(crc>>>8)&255,3,0,0,0,0,0,0,0,0,0]);
  const scan=async(bytes:Uint8Array)=>(await inspectAttachmentBlob("data.gz","application/gzip",
    new Blob([bytes.slice().buffer as ArrayBuffer]))).safe;
  expect(await scan(good)).toBe(true);
  const corrupt=good.slice();corrupt[10]=99;
  expect(await scan(corrupt)).toBe(false);
  expect(await scan(good.slice(0,16))).toBe(false);
  const badExtra=new Uint8Array([31,139,8,4,0,0,0,0,0,255,255,255,3,0,0,0,0,0,0,0,0,0]);
  expect(await scan(badExtra)).toBe(false);
  const missingName=new Uint8Array([31,139,8,8,0,0,0,0,0,255,97,98,3,0,0,0,0,0,0,0,0,0]);
  expect(await scan(missingName)).toBe(false);
});

it("checks FLAC STREAMINFO directly and after a large ID3 tag without decoding",async()=>{
  const data=new Uint8Array(42);
  data.set([102,76,97,67,128,0,0,34]);
  const v=new DataView(data.buffer);v.setUint16(8,4096);v.setUint16(10,4096);
  // 44100 Hz, stereo, 16 bits/sample; remaining fields are unknown/zero.
  data[18]=44100>>>12;data[19]=(44100>>>4)&255;data[20]=((44100&15)<<4)|2;data[21]=240;
  const scan=async(...parts:Uint8Array[])=>(await inspectAttachmentBlob("voice.flac","audio/flac",
    new Blob(parts.map(part=>part.slice().buffer as ArrayBuffer)))).safe;
  expect(await scan(data)).toBe(true);
  const tag=new Uint8Array(3010);tag.set([73,68,51,4,0,0,0,0,23,56]);
  expect(await scan(tag,data)).toBe(true);
  expect(await scan(tag,new Uint8Array(42))).toBe(false);
  expect(await scan(data.slice(0,41))).toBe(false);
  const bad=data.slice();bad[7]=33;expect(await scan(bad)).toBe(false);
  const rate=data.slice();rate[18]=0;rate[19]=0;rate[20]&=15;
  expect(await scan(rate)).toBe(false);
});


it("checks actual MPEG audio after a bounded large ID3 tag and rejects metadata-only files",async()=>{
  const tag=new Uint8Array(3010);tag.set([73,68,51,4,0,0,0,0,23,56]);
  const good=new Uint8Array([0xff,0xfb,0x90,0x64,0,0]);
  const scan=async(parts:BlobPart[])=>(await inspectAttachmentBlob("music.mp3","audio/mpeg",new Blob(parts))).safe;
  expect(await scan([tag.buffer,good.buffer])).toBe(true);
  expect(await scan([tag.buffer])).toBe(false);
  expect(await scan([tag.buffer,new Uint8Array([1,2,3,4]).buffer])).toBe(false);
  expect(await scan([good.buffer])).toBe(true);
});


it("requires a plausible ZIP directory end for explicit archive and office attachments",async()=>{
  const local=new Uint8Array(31);local.set([80,75,3,4]);local[26]=1;local[30]=97;
  const central=new Uint8Array(47);central.set([80,75,1,2]);central[28]=1;central[46]=97;
  const end=new Uint8Array(22);const v=new DataView(end.buffer);
  v.setUint32(0,0x06054b50,true);v.setUint16(8,1,true);v.setUint16(10,1,true);
  v.setUint32(12,47,true);v.setUint32(16,31,true);
  const safe=async(...parts:Uint8Array[])=>(await inspectAttachmentBlob("report.docx","application/octet-stream",
    new Blob(parts.map(part=>part.slice().buffer as ArrayBuffer)))).safe;
  expect(await safe(local,central,end)).toBe(true);
  expect(await safe(local,central)).toBe(false);
  expect(await safe(local,new Uint8Array(47),end)).toBe(false);
  const badName=central.slice();badName[46]=98;
  expect(await safe(local,badName,end)).toBe(false);
  const badSize=central.slice();badSize[20]=255;
  expect(await safe(local,badSize,end)).toBe(false);
  const badLength=central.slice();badLength[30]=10;
  expect(await safe(local,badLength,end)).toBe(false);
  const corrupt=end.slice();new DataView(corrupt.buffer).setUint32(16,999,true);
  expect(await safe(local,central,corrupt)).toBe(false);
  v.setUint16(20,65535,true);
  expect(await safe(local,central,end,new Uint8Array(65535))).toBe(true);
  expect(await safe(local,central,end,new Uint8Array(65534))).toBe(false);
  const empty=new Uint8Array(22);empty.set([80,75,5,6]);
  expect((await inspectAttachmentBlob("empty.zip","application/zip",new Blob([empty]))).safe).toBe(true);
});


it("checks the final PDF revision even outside the initial header and rejects truncated or impossible trailers",async()=>{
  const scan=async(text:string)=>(await inspectAttachmentBlob("doc.pdf","application/octet-stream",new Blob([text]))).safe;
  const head="%PDF-1.7\n", body="x".repeat(70000)+"\n", xref=head.length+body.length;
  const revision=head+body+"xref\n0 1\n0000000000 65535 f\ntrailer\n<< /Size 1 >>\n";
  const end="startxref\n"+xref+"\n%%EOF\n";
  expect(await scan(revision+end)).toBe(true);
  expect(await scan(revision+"startxref\n999999999\n%%EOF")).toBe(false);
  expect(await scan(revision+"startxref\n0\n%%EOF")).toBe(false);
  expect(await scan(revision+end+"not a PDF trailer")).toBe(false);
  expect(await scan(head)).toBe(false);
  // Incremental revisions have more than one EOF; validate the last one.
  const next=revision+end+"12 0 obj\n<< /Type /XRef >>\nendobj\n";
  expect(await scan(next+"startxref\n"+(revision.length+end.length)+"\n%%EOF\r\n")).toBe(true);
});

it("checks the bounded final records of explicit TAR files without extracting entries",async()=>{
  const header=new Uint8Array(512);
  header.set(new TextEncoder().encode("report.txt"));
  header.set(new TextEncoder().encode("00000000000\0"),124);
  header.fill(32,148,156);
  const sum=header.reduce((total,byte)=>total+byte,0);
  header.set(new TextEncoder().encode(sum.toString(8).padStart(6,"0")+"\0 "),148);
  const scan=async(parts:BlobPart[])=>(await inspectAttachmentBlob("report.tar","application/x-tar",new Blob(parts))).safe;
  expect(await scan([header,new Uint8Array(1024)])).toBe(true);
  expect(await scan([new Uint8Array(1024)])).toBe(true);
  expect(await scan([header,new Uint8Array(512)])).toBe(false);
  expect(await scan([header,new Uint8Array(1025)])).toBe(false);
  const corrupt=new Uint8Array(1024);corrupt[1023]=1;
  expect(await scan([header,corrupt])).toBe(false);
});

it("validates actual legacy Office sector geometry without opening document streams",async()=>{
  const header=new Uint8Array(512);header.set([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1]);
  const view=new DataView(header.buffer);
  view.setUint16(24,0x3e,true);view.setUint16(26,3,true);view.setUint16(28,0xfffe,true);
  view.setUint16(30,9,true);view.setUint16(32,6,true);view.setUint32(44,1,true);
  view.setUint32(48,1,true);view.setUint32(56,4096,true);
  view.setUint32(60,0xfffffffe,true);view.setUint32(68,0xfffffffe,true);
  header.fill(255,76);view.setUint32(76,0,true);
  const scan=async(h:Uint8Array,tail=1024)=>(await inspectAttachmentBlob("sheet.xls","application/vnd.ms-excel",
    new Blob([h.slice().buffer as ArrayBuffer,new Uint8Array(tail)]))).safe;
  expect(await scan(header)).toBe(true);
  expect(await scan(header,512)).toBe(false);
  expect(await scan(header,1025)).toBe(false);
  const bad=header.slice();new DataView(bad.buffer).setUint32(48,2,true);
  expect(await scan(bad)).toBe(false);
  const overlap=header.slice();new DataView(overlap.buffer).setUint32(76,1,true);
  expect(await scan(overlap)).toBe(false);
});

it("rejects impossible or overlapping legacy Office sector allocations",async()=>{
  const header=new Uint8Array(512);
  header.set([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1]);
  const v=new DataView(header.buffer);
  v.setUint16(24,0x3e,true);v.setUint16(26,3,true);v.setUint16(28,0xfffe,true);
  v.setUint16(30,9,true);v.setUint16(32,6,true);v.setUint32(44,1,true);
  v.setUint32(48,1,true);v.setUint32(56,4096,true);
  v.setUint32(60,2,true);v.setUint32(64,1,true);v.setUint32(68,0xfffffffe,true);
  header.fill(255,76);v.setUint32(76,0,true);
  const scan=async(sectors=4)=>(await inspectAttachmentBlob("sheet.xls","application/vnd.ms-excel",
    new Blob([header.slice().buffer as ArrayBuffer,new Uint8Array(sectors*512)]))).safe;
  expect(await scan()).toBe(true);
  v.setUint32(60,0,true);expect(await scan()).toBe(false);
  v.setUint32(60,1,true);expect(await scan()).toBe(false);
  v.setUint32(60,2,true);v.setUint32(68,2,true);v.setUint32(72,1,true);
  expect(await scan()).toBe(false);
  v.setUint32(68,0xfffffffe,true);v.setUint32(72,0,true);
  v.setUint32(64,3,true);expect(await scan()).toBe(false);
  v.setUint32(64,1,true);expect(await scan(129)).toBe(false);
});

it("walks every bounded ZIP central record, not just the first signature",async()=>{
  const local=(name:number)=>{const row=new Uint8Array(31);row.set([80,75,3,4]);row[26]=1;row[30]=name;return row;};
  const central=(name:number,offset:number)=>{const row=new Uint8Array(47);row.set([80,75,1,2]);row[28]=1;row[46]=name;new DataView(row.buffer).setUint32(42,offset,true);return row;};
  const end=new Uint8Array(22);end.set([80,75,5,6]);const v=new DataView(end.buffer);
  v.setUint16(8,2,true);v.setUint16(10,2,true);v.setUint32(12,94,true);v.setUint32(16,62,true);
  const first=central(97,0),second=central(98,31);
  const scan=async(row:Uint8Array)=>(await inspectAttachmentBlob("files.zip","application/zip",
    new Blob([local(97).buffer,local(98).buffer,first.buffer,row.slice().buffer,end.buffer]))).safe;
  expect(await scan(second)).toBe(true);
  const invalid=second.slice();invalid[0]=0;
  expect(await scan(invalid)).toBe(false);
  const wrongOffset=second.slice();new DataView(wrongOffset.buffer).setUint32(42,62,true);
  expect(await scan(wrongOffset)).toBe(false);
});


it("checks subsequent ISO BMFF box extents inside the bounded file prefix",async()=>{
  const atom=(size:number,type:string,payload=0)=>{
    const data=new Uint8Array(8+payload);
    new DataView(data.buffer).setUint32(0,size);
    data.set(new TextEncoder().encode(type),4);return data;
  };
  const first=atom(16,"ftyp",8);
  const scan=async(...parts:Uint8Array[])=>(await inspectAttachmentBlob("video.mp4","video/mp4",
    new Blob(parts.map(part=>part.slice().buffer as ArrayBuffer)))).safe;
  expect(await scan(first,atom(12,"mdat",4))).toBe(true);
  expect(await scan(first,atom(0,"mdat",4))).toBe(true);
  expect(await scan(first,atom(100,"mdat",4))).toBe(false);
  expect(await scan(first,atom(4,"free"))).toBe(false);
  expect(await scan(first,atom(1,"mdat",4))).toBe(false);
  expect(await scan(first,atom(8,"uuid"))).toBe(false);
  expect(await scan(first,new Uint8Array(3))).toBe(false);
  const huge=atom(4096,"mdat",4088);
  expect(await scan(first,huge,atom(8,"free"))).toBe(true);
});


it("validates actual WebM and Matroska EBML header lengths and document types",async()=>{
  const make=(type:string)=>{
    const name=new TextEncoder().encode(type);
    return new Uint8Array([0x1a,0x45,0xdf,0xa3,0x80+3+name.length,
      0x42,0x82,0x80+name.length,...name,0x18,0x53,0x80,0x67,0xff]);
  };
  const scan=async(data:Uint8Array)=>(await inspectAttachmentBlob("video.webm","video/webm",
    new Blob([data.slice().buffer as ArrayBuffer]))).safe;
  expect(await scan(make("webm"))).toBe(true);
  expect(await scan(make("matroska"))).toBe(true);
  expect(await scan(make("fake"))).toBe(false);
  const unknown=make("webm");unknown[4]=255;expect(await scan(unknown)).toBe(false);
  const truncated=make("webm");truncated[4]=0xfe;expect(await scan(truncated)).toBe(false);
  const child=make("webm");child[7]=0x89;expect(await scan(child)).toBe(false);
  expect(await scan(make("webm").slice(0,12))).toBe(false);
});
