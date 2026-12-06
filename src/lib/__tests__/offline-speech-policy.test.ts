import { describe, expect, it } from "vitest";
import { encodeSpeechPcmChunk,isLocalSpeechAudio,validateSpeechAudioShape,STT_MAX_SECONDS,STT_RATE,STT_TIMEOUT_MS } from "../offline-speech-policy";
describe("offline speech input privacy and bounds",()=>{
  it("allows only same-origin object URLs, never HTTP or external blobs",()=>{
    const origin="https://localhost";
    expect(isLocalSpeechAudio("blob:https://localhost/id",origin)).toBe(true);
    for(const src of ["https://localhost/audio","https://example.com/audio","blob:https://example.com/id","data:audio/wav;base64,abc","file:///audio"])
      expect(isLocalSpeechAudio(src,origin)).toBe(false);
  });
  it("encodes clipped little-endian signed PCM without float leakage",()=>{
    const bytes=encodeSpeechPcmChunk(Float32Array.from([-2,-1,0,1,2]));
    const v=new DataView(bytes.buffer);
    expect(Array.from({length:5},(_,i)=>v.getInt16(i*2,true))).toEqual([-32768,-32768,0,32767,32767]);
    expect(()=>encodeSpeechPcmChunk(Float32Array.from([NaN]))).toThrow();
    expect(()=>encodeSpeechPcmChunk(new Float32Array(16385))).toThrow();
  });
  it("rejects excessively long audio and unsafe decoded shapes",()=>{
    expect(()=>validateSpeechAudioShape(120,16000,1,1920000)).not.toThrow();
    expect(()=>validateSpeechAudioShape(STT_MAX_SECONDS,STT_RATE,1,STT_MAX_SECONDS*STT_RATE)).not.toThrow();
    expect(()=>validateSpeechAudioShape(STT_MAX_SECONDS,STT_RATE,2,STT_MAX_SECONDS*STT_RATE)).not.toThrow();
    expect(STT_TIMEOUT_MS).toBeGreaterThan(STT_MAX_SECONDS*1000);
    for(const args of [[301,16000,1,4816000],[1,NaN,1,16000],[1,16000,9,16000],[120,192000,2,23040000],[300,16000,8,4800000]])
      expect(()=>validateSpeechAudioShape(args[0],args[1],args[2],args[3])).toThrow();
  });
});


it("rejects inconsistent sample count even when the reported duration is short",()=>{
  expect(()=>validateSpeechAudioShape(1,16000,1,16000)).not.toThrow();
  expect(()=>validateSpeechAudioShape(1,16000,1,4800000)).toThrow();
  expect(()=>validateSpeechAudioShape(300,16000,1,4800001)).toThrow();
});

import { OfflineSpeechFailure, speechFailureReason, isOfflineSpeechLanguage } from "../offline-speech-policy";
it("allows only bundled speech languages and reports typed local failures without raw details", () => {
  for (const lang of ["ru","en","kk"]) expect(isOfflineSpeechLanguage(lang)).toBe(true);
  for (const lang of ["auto","../model","RU",null,{}]) expect(isOfflineSpeechLanguage(lang)).toBe(false);
  for (const reason of ["unavailable","busy","audio","model","processing","timeout"] as const)
    expect(speechFailureReason(new OfflineSpeechFailure(reason))).toBe(reason);
  expect(speechFailureReason(new Error("private audio path"))).toBe("processing");
});

import { speechConfirmedSegment, appendSpeechPreview } from "../offline-speech-policy";
it("supports old append responses and bounded new confirmed segments",()=>{
  for(const value of [undefined,null,{}])expect(speechConfirmedSegment(value)).toBe("");
  expect(speechConfirmedSegment({segment:"  қазақ тілі  "})).toBe("қазақ тілі");
  for(const value of ["raw",[],{segment:42},{segment:"x".repeat(100001)}])
    expect(()=>speechConfirmedSegment(value)).toThrow();
});
it("accumulates confirmed segments without duplicate empty chunks or overflowing the preview",()=>{
  expect(appendSpeechPreview("","бір")).toBe("бір");
  expect(appendSpeechPreview("бір","")).toBe("бір");
  expect(appendSpeechPreview("бір","екі")).toBe("бір екі");
  expect(()=>appendSpeechPreview("x".repeat(100000),"y")).toThrow();
});

import { encodeStereoSpeechPcmChunk } from "../offline-speech-policy";
it("mixes stereo voice in bounded PCM chunks without retaining another recording",()=>{
  const left=Float32Array.from([1,1,-1,0,2]);
  const right=Float32Array.from([-1,1,-1,1,2]);
  expect(encodeStereoSpeechPcmChunk(left,right)).toEqual(
    encodeSpeechPcmChunk(Float32Array.from([0,1,-1,0.5,2])));
  expect(()=>encodeStereoSpeechPcmChunk(left,right.subarray(1))).toThrow();
  expect(()=>encodeStereoSpeechPcmChunk(Float32Array.of(NaN),Float32Array.of(0))).toThrow();
  expect(()=>encodeStereoSpeechPcmChunk(new Float32Array(16385),new Float32Array(16385))).toThrow();
});
