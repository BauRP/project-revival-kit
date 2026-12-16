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

import { directSpeechWavePcm } from "../offline-speech-policy";
function speechWave(samples:number[],rate=16000):ArrayBuffer{
  const buffer=new ArrayBuffer(44+samples.length*2),v=new DataView(buffer);
  v.setUint32(0,0x52494646);v.setUint32(4,buffer.byteLength-8,true);v.setUint32(8,0x57415645);
  v.setUint32(12,0x666d7420);v.setUint32(16,16,true);v.setUint16(20,1,true);
  v.setUint16(22,1,true);v.setUint32(24,rate,true);v.setUint32(28,rate*2,true);
  v.setUint16(32,2,true);v.setUint16(34,16,true);v.setUint32(36,0x64617461);
  v.setUint32(40,samples.length*2,true);
  samples.forEach((sample,i)=>v.setInt16(44+i*2,sample,true));return buffer;
}
it("uses the original local WAV PCM bytes without a decoded float copy",()=>{
  const buffer=speechWave([-32768,0,32767]);
  const pcm=directSpeechWavePcm(buffer)!;
  expect(pcm.buffer).toBe(buffer);
  expect([...pcm]).toEqual([0,128,0,0,255,127]);
  expect(directSpeechWavePcm(speechWave([0],44100))).toBeNull();
  expect(directSpeechWavePcm(new ArrayBuffer(32))).toBeNull();
});
it("rejects truncated, empty and inconsistent canonical WAV before decode",()=>{
  expect(()=>directSpeechWavePcm(speechWave([]))).toThrow();
  const bad=speechWave([1]);new DataView(bad).setUint32(40,4,true);
  expect(()=>directSpeechWavePcm(bad)).toThrow();
  const inconsistent=speechWave([1]);new DataView(inconsistent).setUint16(32,4,true);
  expect(()=>directSpeechWavePcm(inconsistent)).toThrow();
});


import { directSpeechWaveFrames, mixStereoWavePcm } from "../offline-speech-policy";
it("mixes canonical stereo WAV directly in bounded PCM chunks",()=>{
  const buffer=speechWave([-32768,32767,32767,32767,-32768,-32768,1000,-2000]);
  const v=new DataView(buffer);
  v.setUint16(22,2,true);v.setUint32(28,64000,true);v.setUint16(32,4,true);
  const wave=directSpeechWaveFrames(buffer)!;
  expect(wave.channels).toBe(2);expect(wave.pcm.buffer).toBe(buffer);
  expect(directSpeechWavePcm(buffer)).toBeNull();
  const mixed=mixStereoWavePcm(wave.pcm),out=new DataView(mixed.buffer);
  expect(Array.from({length:4},(_,i)=>out.getInt16(i*2,true))).toEqual([0,32767,-32768,-500]);
  expect(()=>mixStereoWavePcm(wave.pcm.subarray(1))).toThrow();
  expect(()=>mixStereoWavePcm(new Uint8Array(65540))).toThrow();
  v.setUint16(32,2,true);expect(()=>directSpeechWaveFrames(buffer)).toThrow();
});

import { downsampleSpeechWaveChunk } from "../offline-speech-policy";
it("resamples common 32/48 kHz local WAV without a full decoded allocation",()=>{
  const first=directSpeechWaveFrames(speechWave([100,300,-300,-100,500],32000))!;
  expect(first.rate).toBe(32000);expect(first.channels).toBe(1);
  expect(directSpeechWavePcm(speechWave([1],32000))).toBeNull();
  const pcm=downsampleSpeechWaveChunk(first.pcm,1,2);
  const v=new DataView(pcm.buffer);
  expect(Array.from({length:3},(_,i)=>v.getInt16(i*2,true))).toEqual([200,-200,500]);
  const raw=speechWave([1000,-1000,3000,-1000,2000,2000,-32768,-32768],48000);
  const h=new DataView(raw);h.setUint16(22,2,true);h.setUint16(32,4,true);h.setUint32(28,192000,true);
  const second=directSpeechWaveFrames(raw)!;
  const stereo=downsampleSpeechWaveChunk(second.pcm,2,3),s=new DataView(stereo.buffer);
  expect([s.getInt16(0,true),s.getInt16(2,true)]).toEqual([1000,-32768]);
  expect(()=>downsampleSpeechWaveChunk(new Uint8Array(98310),1,3)).toThrow();
  expect(()=>downsampleSpeechWaveChunk(new Uint8Array(3),1,2)).toThrow();
  h.setUint32(28,96000,true);expect(()=>directSpeechWaveFrames(raw)).toThrow();
});


import { resampleSpeech44100Chunk } from "../offline-speech-policy";
it("resamples 44.1 kHz PCM with exact phase, stereo weighting and a partial final sample",()=>{
  const first=directSpeechWaveFrames(speechWave(Array(441).fill(1234),44100))!;
  expect(first.rate).toBe(44100);
  const mono=resampleSpeech44100Chunk(first.pcm,1),v=new DataView(mono.buffer);
  expect(mono.byteLength).toBe(320);
  for(let i=0;i<160;i++)expect(v.getInt16(i*2,true)).toBe(1234);
  const tail=directSpeechWaveFrames(speechWave([0,0,441],44100))!;
  const result=new DataView(resampleSpeech44100Chunk(tail.pcm,1).buffer);
  expect(result.byteLength).toBe(4);
  expect(result.getInt16(0,true)).toBe(121);
  expect(result.getInt16(2,true)).toBe(441);
  const stereo=speechWave([1000,-1000,2000,0,3000,-1000],44100);
  const h=new DataView(stereo);h.setUint16(22,2,true);h.setUint32(28,176400,true);h.setUint16(32,4,true);
  const mixed=new DataView(resampleSpeech44100Chunk(directSpeechWaveFrames(stereo)!.pcm,2).buffer);
  expect(mixed.getInt16(0,true)).toBe(Math.round((160*1000+121*1000)/441));
  expect(mixed.getInt16(2,true)).toBe(1000);
  expect(()=>resampleSpeech44100Chunk(new Uint8Array(3),1)).toThrow();
  expect(()=>resampleSpeech44100Chunk(new Uint8Array(100000),1)).toThrow();
});


import { resampleSpeechFractionalChunk } from "../offline-speech-policy";
it("converts 22.05 and 24 kHz WAV to 16 kHz with exact weighted partial samples",()=>{
  for(const [rate,frames,count] of [[22050,441,320],[24000,3,2]] as const){
    const wave=directSpeechWaveFrames(speechWave(Array(frames).fill(-1234),rate))!;
    expect(wave.rate).toBe(rate);
    const result=new DataView(resampleSpeechFractionalChunk(wave.pcm,1,rate).buffer);
    expect(result.byteLength).toBe(count*2);
    for(let i=0;i<count;i++)expect(result.getInt16(i*2,true)).toBe(-1234);
  }
  const wave=directSpeechWaveFrames(speechWave([0,300,600,900],24000))!;
  const result=new DataView(resampleSpeechFractionalChunk(wave.pcm,1,24000).buffer);
  expect(Array.from({length:3},(_,i)=>result.getInt16(i*2,true))).toEqual([100,500,900]);
  const stereo=speechWave([300,-300,900,300,1200,600],22050);
  const h=new DataView(stereo);h.setUint16(22,2,true);h.setUint16(32,4,true);h.setUint32(28,88200,true);
  const mixed=new DataView(resampleSpeechFractionalChunk(directSpeechWaveFrames(stereo)!.pcm,2,22050).buffer);
  expect(mixed.getInt16(0,true)).toBe(Math.round(121*600/441));
  expect(mixed.getInt16(4,true)).toBe(900);
  expect(()=>resampleSpeechFractionalChunk(new Uint8Array(100000),1,22050)).toThrow();
});
