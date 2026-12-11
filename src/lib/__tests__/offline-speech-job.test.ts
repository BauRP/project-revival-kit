import { afterEach,beforeEach,expect,it,vi } from "vitest";
const bridge=vi.hoisted(()=>({begin:vi.fn(),append:vi.fn(),finish:vi.fn(),cancel:vi.fn()}));
vi.mock("@capacitor/core",()=>({registerPlugin:()=>bridge}));
vi.mock("../platform",()=>({platform:()=>"android",hasNativePlugin:()=>true}));
import { transcribeLocalSpeech } from "../offline-speech";

function wave():ArrayBuffer{
  const bytes=new ArrayBuffer(46),v=new DataView(bytes);
  v.setUint32(0,0x52494646);v.setUint32(4,38,true);v.setUint32(8,0x57415645);
  v.setUint32(12,0x666d7420);v.setUint32(16,16,true);
  v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,16000,true);
  v.setUint32(28,32000,true);v.setUint16(32,2,true);v.setUint16(34,16,true);
  v.setUint32(36,0x64617461);v.setUint32(40,2,true);return bytes;
}
const src="blob:https://localhost/fixture";
beforeEach(()=>{
  vi.resetAllMocks();
  vi.stubGlobal("window",Object.assign(new EventTarget(),{location:{origin:"https://localhost"}}));
  vi.stubGlobal("document",Object.assign(new EventTarget(),{hidden:false}));
  vi.stubGlobal("fetch",vi.fn(async()=>new Response(wave())));
  bridge.begin.mockResolvedValue(undefined);bridge.append.mockResolvedValue({segment:"fixture"});
  bridge.finish.mockResolvedValue({text:"fixture"});bridge.cancel.mockResolvedValue(undefined);
});
afterEach(()=>vi.unstubAllGlobals());
it("does not submit native recognition when its stage observer cancels",async()=>{
  const controller=new AbortController();
  await expect(transcribeLocalSpeech(src,"kk",controller.signal,()=>{},stage=>{
    if(stage==="model")controller.abort();
  })).rejects.toMatchObject({name:"AbortError"});
  expect(bridge.begin).not.toHaveBeenCalled();expect(bridge.append).not.toHaveBeenCalled();
});
it("does not finalize cancelled audio or return a transcript cancelled by the final progress callback",async()=>{
  const first=new AbortController();
  await expect(transcribeLocalSpeech(src,"en",first.signal,()=>{},stage=>{
    if(stage==="finishing")first.abort();
  })).rejects.toMatchObject({name:"AbortError"});
  expect(bridge.finish).not.toHaveBeenCalled();
  const second=new AbortController();
  await expect(transcribeLocalSpeech(src,"ru",second.signal,ratio=>{
    if(ratio===1)second.abort();
  })).rejects.toMatchObject({name:"AbortError"});
  expect(bridge.finish).toHaveBeenCalledOnce();
  await expect(transcribeLocalSpeech(src,"ru",new AbortController().signal)).resolves.toBe("fixture");
});
