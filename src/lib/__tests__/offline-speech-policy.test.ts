import { describe, expect, it } from "vitest";
import { encodeSpeechPcmChunk,isLocalSpeechAudio,validateSpeechAudioShape } from "../offline-speech-policy";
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
    for(const args of [[121,16000,1,1936000],[1,NaN,1,16000],[1,16000,9,16000],[120,192000,2,23040000]])
      expect(()=>validateSpeechAudioShape(args[0],args[1],args[2],args[3])).toThrow();
  });
});
