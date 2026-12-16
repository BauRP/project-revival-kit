import { registerPlugin } from "@capacitor/core";
import { hasNativePlugin, platform } from "./platform";
import { readBoundedWaveformBytes } from "./waveform-policy";
import { encodeSpeechPcmChunk, encodeStereoSpeechPcmChunk, directSpeechWaveFrames, mixStereoWavePcm, downsampleSpeechWaveChunk, resampleSpeechFractionalChunk, speechFractionalRatio, isLocalSpeechAudio, validateSpeechAudioShape,
  STT_CHUNK_BYTES, STT_MAX_COMPRESSED_BYTES, STT_MAX_SECONDS, STT_RATE, STT_TIMEOUT_MS,
  awaitSpeechStep, isOfflineSpeechLanguage, OfflineSpeechFailure, watchSpeechPageExit, speechConfirmedSegment, appendSpeechPreview, type SpeechStage, type SpeechFailureReason, type OfflineSpeechLanguage } from "./offline-speech-policy";
import { clearCachedTranscriptions, subscribeTranscriptionInvalidation } from "./stt-cache";

const bridge=registerPlugin<{
  begin(args:{jobId:string;language:OfflineSpeechLanguage}):Promise<void>;
  append(args:{jobId:string;pcm:string}):Promise<{segment?:string}|void>;
  finish(args:{jobId:string}):Promise<{text:string}>;
  cancel(args:{jobId:string}):Promise<void>;
}>("OfflineSpeech");
let active: AbortController | null=null;
let closed=false;
let audioWork=0;
function zeroAudio(buffer:AudioBuffer):void {
  for(let i=0;i<buffer.numberOfChannels;i++)buffer.getChannelData(i).fill(0);
}
function awaitAudio(promise:Promise<AudioBuffer>,signal:AbortSignal):Promise<AudioBuffer> {
  audioWork++;
  void promise.then(()=>{audioWork--;},()=>{audioWork--;});
  return awaitSpeechStep(promise,signal,zeroAudio);
}
export function offlineSpeechAvailable():boolean {
  return !closed && platform()==="android" && hasNativePlugin("OfflineSpeech");
}
export function cancelOfflineSpeechForWipe():void {closed=true;active?.abort();clearCachedTranscriptions();}
function check(signal:AbortSignal) {
  if (signal.aborted || closed) throw new DOMException("Speech cancelled","AbortError");
}
function base64(bytes:Uint8Array):string {
  let text="";
  for(let offset=0;offset<bytes.length;offset+=8192) text+=String.fromCharCode(...bytes.subarray(offset,offset+8192));
  return btoa(text);
}
export async function transcribeLocalSpeech(src:string, language:OfflineSpeechLanguage,
  signal:AbortSignal, onProgress:(ratio:number)=>void=()=>{},
  onStage:(stage:SpeechStage)=>void=()=>{}, onPreview:(text:string)=>void=()=>{}):Promise<string> {
  if (!offlineSpeechAvailable() || typeof window==="undefined" || !isOfflineSpeechLanguage(language))
    throw new OfflineSpeechFailure("unavailable");
  if (!isLocalSpeechAudio(src,window.location.origin)) throw new OfflineSpeechFailure("audio");
  if (active || audioWork) throw new OfflineSpeechFailure("busy");
  const job=new AbortController();
  active=job;
  const id=crypto.randomUUID();
  const abort=()=>job.abort();
  const nativeCancel=()=>{void bridge.cancel({jobId:id}).catch(()=>{});};
  const stopPageExit=watchSpeechPageExit(document,window,abort);
  const unsubscribe=subscribeTranscriptionInvalidation(url=>{if(url===undefined||url===src)job.abort();});
  signal.addEventListener("abort",abort,{once:true});
  job.signal.addEventListener("abort",nativeCancel,{once:true});
  if(signal.aborted || document.hidden)job.abort();
  let timedOut=false;
  let failureStage:SpeechFailureReason="audio";
  const timeout=setTimeout(()=>{timedOut=true;job.abort();},STT_TIMEOUT_MS);
  let encoded:ArrayBuffer|null=null;
  let decoded:AudioBuffer|undefined;
  let mono:AudioBuffer|undefined;
  let preview="";
  try {
    check(job.signal);
    onStage("reading");
    check(job.signal);
    const response=await awaitSpeechStep(fetch(src,{signal:job.signal,redirect:"error"}),job.signal,
      late=>{void late.body?.cancel().catch(()=>{});});
    encoded=await awaitSpeechStep(readBoundedWaveformBytes(response,STT_MAX_COMPRESSED_BYTES,job.signal,true),
      job.signal,late=>{if(late?.byteLength)new Uint8Array(late).fill(0);});
    if(!encoded)throw new Error("Voice recording unavailable or too large");
    check(job.signal);
    onStage("decoding");
    check(job.signal);
    const direct=directSpeechWaveFrames(encoded);
    let stereoChunks=false;
    if(!direct){
    // Decode at 16 kHz, avoiding an additional high-rate audio allocation.
    const decoder=new OfflineAudioContext(1,1,STT_RATE);
    decoded=await awaitAudio(decoder.decodeAudioData(encoded),job.signal);
    validateSpeechAudioShape(decoded.duration,decoded.sampleRate,decoded.numberOfChannels,decoded.length);
    check(job.signal);
    stereoChunks=decoded.numberOfChannels===2 && decoded.sampleRate===STT_RATE;
    if((decoded.numberOfChannels===1 || stereoChunks) && decoded.sampleRate===STT_RATE) {
      // Mono and stereo at the recognizer rate can reuse decoded PCM.
      // Stereo is mixed in bounded PCM chunks below.
      mono=decoded;
    } else {
      const frames=Math.min(STT_RATE*STT_MAX_SECONDS,Math.ceil(decoded.duration*STT_RATE));
      const offline=new OfflineAudioContext(1,frames,STT_RATE);
      const source=offline.createBufferSource();
      source.buffer=decoded;source.connect(offline.destination);source.start();
      try { mono=await awaitAudio(offline.startRendering(),job.signal); }
      finally { source.disconnect();source.buffer=null; }
    }
    check(job.signal);
    // Check the actual resampled buffer, not only the original decoder's
    // metadata. Never submit a truncated or mismatched sample rate.
    validateSpeechAudioShape(mono.duration,mono.sampleRate,mono.numberOfChannels,mono.length);
    if (mono.sampleRate!==STT_RATE || mono.numberOfChannels!==(stereoChunks?2:1) ||
        Math.abs(mono.duration-decoded.duration)>1/STT_RATE+1/decoded.sampleRate)
      throw new Error("Invalid resampled voice recording");
    if(decoded!==mono){zeroAudio(decoded);decoded=undefined;}
    }
    check(job.signal);
    failureStage="model";
    onStage("model");
    check(job.signal);
    await awaitSpeechStep(bridge.begin({jobId:id,language}),job.signal,nativeCancel);
    check(job.signal);
    failureStage="processing";
    onStage("recognizing");
    check(job.signal);
    const samples=mono?.getChannelData(0);
    const right=stereoChunks?mono!.getChannelData(1):null;
    const ratio=direct?.rate===48000?3:direct?.rate===32000?2:1;
    const fractionalRate=direct?.rate===22050||direct?.rate===24000||direct?.rate===44100?direct.rate:null;
    const fractional=fractionalRate===null?null:speechFractionalRatio(fractionalRate);
    const sourceFrames=direct?direct.pcm.length/(2*direct.channels):0;
    const frames=direct?Math.ceil(fractional?sourceFrames*fractional[1]/fractional[0]:sourceFrames/ratio):samples!.length;
    // Full one-second chunks align exactly for every supported rate.
    const step=fractional?16000:STT_CHUNK_BYTES/2;
    for(let i=0;i<frames;i+=step){
      check(job.signal);
      const end=Math.min(i+step,frames);
      const sourceBytes=direct?.pcm.subarray(
        (fractional?i*fractional[0]/fractional[1]:i*ratio)*2*direct.channels,
        (fractional?Math.min(sourceFrames,Math.ceil(end*fractional[0]/fractional[1])):end*ratio)*2*direct.channels);
      const bytes=sourceBytes?(fractionalRate!==null?resampleSpeechFractionalChunk(sourceBytes,direct!.channels,fractionalRate):
        ratio===1?(direct!.channels===2?mixStereoWavePcm(sourceBytes):sourceBytes):
        downsampleSpeechWaveChunk(sourceBytes,direct!.channels,ratio)):
        right?encodeStereoSpeechPcmChunk(samples!.subarray(i,end),right.subarray(i,end)):
        encodeSpeechPcmChunk(samples!.subarray(i,end));
      let segment="";
      try {
        const response=await awaitSpeechStep(bridge.append({jobId:id,pcm:base64(bytes)}),job.signal);
        check(job.signal);
        segment=speechConfirmedSegment(response);
      } finally {bytes.fill(0);sourceBytes?.fill(0);}
      check(job.signal);
      if(segment){preview=appendSpeechPreview(preview,segment);onPreview(preview);}
      check(job.signal);
      onProgress(Math.min(0.99,(i+step)/frames));
      check(job.signal);
    }
    onStage("finishing");
    check(job.signal);
    const result=await awaitSpeechStep(bridge.finish({jobId:id}),job.signal);
    check(job.signal);
    if(typeof result?.text!=="string"||result.text.length>100000)throw new Error("Invalid offline transcript");
    onProgress(1);
    check(job.signal);
    return result.text.trim();
  } catch (error) {
    // Never forward raw plugin messages containing local paths to the UI.
    if (timedOut) throw new OfflineSpeechFailure("timeout");
    if (job.signal.aborted || closed) throw new DOMException("Speech cancelled","AbortError");
    if (error instanceof OfflineSpeechFailure) throw error;
    throw new OfflineSpeechFailure(failureStage);
  } finally {
    preview="";
    clearTimeout(timeout);
    signal.removeEventListener("abort",abort);
    job.signal.removeEventListener("abort",nativeCancel);
    stopPageExit();
    unsubscribe();
    void bridge.cancel({jobId:id}).catch(()=>{});
    // decodeAudioData may detach the input. Clear still-owned compressed
    // bytes on every earlier exit without touching detached buffers.
    if(encoded?.byteLength)new Uint8Array(encoded).fill(0);
    if(mono)zeroAudio(mono);
    if(decoded && decoded!==mono)zeroAudio(decoded);
    if(active===job)active=null;
  }
}
