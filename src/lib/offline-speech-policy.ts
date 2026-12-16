export type OfflineSpeechLanguage = "ru" | "en" | "kk";
export type SpeechFailureReason = "unavailable" | "busy" | "audio" | "model" | "processing" | "timeout";
export class OfflineSpeechFailure extends Error {
  constructor(readonly reason: SpeechFailureReason) {
    super("Offline speech: " + reason);
    this.name = "OfflineSpeechFailure";
  }
}
export function speechFailureReason(error: unknown): SpeechFailureReason {
  return error instanceof OfflineSpeechFailure ? error.reason : "processing";
}
export function isOfflineSpeechLanguage(value: unknown): value is OfflineSpeechLanguage {
  return value === "ru" || value === "en" || value === "kk";
}
export const STT_MAX_SECONDS = 300;
export const STT_TIMEOUT_MS = 600_000;
export const STT_RATE = 16000;
export const STT_MAX_COMPRESSED_BYTES = 16 * 1024 * 1024;
export const STT_MAX_DECODED_SAMPLES = 24_000_000;
export const STT_CHUNK_BYTES = 32768;

export function isLocalSpeechAudio(src: string, origin: string): boolean {
  try {
    const url = new URL(src);
    return url.protocol === "blob:" && url.origin === new URL(origin).origin;
  } catch { return false; }
}
export function validateSpeechAudioShape(duration: number, rate: number, channels: number, frames: number): void {
  if (!Number.isFinite(duration) || duration <= 0 || duration > STT_MAX_SECONDS ||
      !Number.isSafeInteger(rate) || rate < 8000 || rate > 192000 ||
      !Number.isSafeInteger(channels) || channels < 1 || channels > 8 ||
      !Number.isSafeInteger(frames) || frames <= 0 || frames * channels > STT_MAX_DECODED_SAMPLES ||
      frames > rate * STT_MAX_SECONDS || Math.abs(duration - frames / rate) > 1 / rate)
    throw new Error("Unsupported voice duration or decoded audio size");
}
/** Web Audio stereo-to-mono speaker mix: half of each channel. Encode
 * only the current chunk rather than allocate a second full voice buffer. */
export function encodeStereoSpeechPcmChunk(left:Float32Array,right:Float32Array):Uint8Array {
  if(left.length!==right.length||!left.length||left.length*2>STT_CHUNK_BYTES)
    throw new Error("Invalid stereo speech PCM chunk length");
  for(let i=0;i<left.length;i++){
    if(!Number.isFinite(left[i])||!Number.isFinite(right[i]))throw new Error("Invalid speech sample");
  }
  const bytes=new Uint8Array(left.length*2);
  const view=new DataView(bytes.buffer);
  for(let i=0;i<left.length;i++){
    const mixed=Math.max(-1,Math.min(1,(left[i]+right[i])*0.5));
    view.setInt16(i*2,Math.round(mixed<0?mixed*32768:mixed*32767),true);
  }
  return bytes;
}
export function encodeSpeechPcmChunk(samples: Float32Array): Uint8Array {
  if (!samples.length || samples.length * 2 > STT_CHUNK_BYTES)
    throw new Error("Invalid speech PCM chunk length");
  // Validate first so a malformed sample cannot leave a partial private PCM
  // allocation behind on the exceptional path.
  for (const sample of samples) if (!Number.isFinite(sample)) throw new Error("Invalid speech sample");
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i=0;i<samples.length;i++) {
    const n=Math.max(-1,Math.min(1,samples[i]));
    view.setInt16(i*2,Math.round(n<0?n*32768:n*32767),true);
  }
  return bytes;
}

/** Abort the caller even if a bridge promise never settles. Late results are
 * discarded and optional sensitive buffers cleared, not published to UI. */
export function awaitSpeechStep<T>(promise:Promise<T>,signal:AbortSignal,onLate?:(value:T)=>void):Promise<T> {
  return new Promise<T>((resolve,reject)=>{
    let stopped=false;
    const abort=()=>{
      if(stopped)return;
      stopped=true;signal.removeEventListener("abort",abort);
      reject(new DOMException("Speech cancelled","AbortError"));
    };
    signal.addEventListener("abort",abort,{once:true});
    if(signal.aborted)abort();
    void promise.then(value=>{
      if(stopped){try{onLate?.(value);}catch{/* discard */}return;}
      stopped=true;signal.removeEventListener("abort",abort);resolve(value);
    },error=>{
      if(stopped)return;
      stopped=true;signal.removeEventListener("abort",abort);reject(error);
    });
  });
}

/** A pagehide can occur independently of visibilitychange (navigation or
 * WebView teardown). One handler owns both subscriptions and is removable. */
export function watchSpeechPageExit(doc: EventTarget & {readonly hidden:boolean},
  page: EventTarget, cancel: () => void): () => void {
  const hide = () => { if (doc.hidden) cancel(); };
  const exit = () => cancel();
  doc.addEventListener("visibilitychange", hide);
  page.addEventListener("pagehide", exit);
  return () => {
    doc.removeEventListener("visibilitychange", hide);
    page.removeEventListener("pagehide", exit);
  };
}

export type SpeechStage="reading"|"decoding"|"model"|"recognizing"|"finishing";
/** Older native bridges may return no payload. New bridges return one
 * confirmed segment per completed utterance; malformed responses fail closed. */
export function speechConfirmedSegment(response:unknown):string {
  if(response===undefined || response===null)return "";
  if(typeof response!=="object" || Array.isArray(response))
    throw new Error("Invalid speech segment response");
  const segment=(response as {segment?:unknown}).segment;
  if(segment===undefined)return "";
  if(typeof segment!=="string" || segment.length>100000)
    throw new Error("Invalid speech segment");
  return segment.trim();
}
export function appendSpeechPreview(previous:string,segment:string):string {
  if(!segment)return previous;
  const next=previous?previous+" "+segment:segment;
  if(next.length>100000)throw new Error("Speech preview too large");
  return next;
}

/** Direct PCM16 view for mono/stereo RIFF/WAVE at 16/22.05/24/32/44.1/48 kHz.
 * Nonmatching formats retain Web Audio fallback. */
export function directSpeechWaveFrames(buffer:ArrayBuffer):{pcm:Uint8Array;channels:1|2;rate:16000|22050|24000|32000|44100|48000}|null{
  if(buffer.byteLength<12)return null;
  const view=new DataView(buffer);
  const four=(offset:number)=>view.getUint32(offset,false);
  if(four(0)!==0x52494646 || four(8)!==0x57415645)return null;
  if(view.getUint32(4,true)!==buffer.byteLength-8)throw new Error("Invalid WAV length");
  let channels:1|2|undefined,rate:16000|22050|24000|32000|44100|48000|undefined,pcm:Uint8Array|undefined;
  let chunks=0,offset=12;
  while(offset<buffer.byteLength){
    if(++chunks>4096 || offset+8>buffer.byteLength)throw new Error("Invalid WAV chunk");
    const kind=four(offset),size=view.getUint32(offset+4,true),start=offset+8;
    const end=start+size,next=end+(size&1);
    if(next>buffer.byteLength)throw new Error("Truncated WAV chunk");
    if(kind===0x666d7420){
      if(channels||size<16)throw new Error("Invalid WAV format");
      const count=view.getUint16(start+2,true),sampleRate=view.getUint32(start+4,true);
      if(view.getUint16(start,true)!==1 || (count!==1&&count!==2) ||
         (sampleRate!==16000&&sampleRate!==22050&&sampleRate!==24000&&sampleRate!==32000&&sampleRate!==44100&&sampleRate!==48000) || view.getUint16(start+14,true)!==16)return null;
      if(view.getUint32(start+8,true)!==sampleRate*2*count||view.getUint16(start+12,true)!==2*count)
        throw new Error("Invalid WAV PCM format");
      channels=count;rate=sampleRate;
    }else if(kind===0x64617461){
      if(!channels||!rate||pcm||!size||size%(2*channels)!==0||size>rate*2*channels*STT_MAX_SECONDS)
        throw new Error("Invalid WAV PCM data");
      pcm=new Uint8Array(buffer,start,size);
    }
    offset=next;
  }
  if(!channels||!rate||!pcm)throw new Error("Missing WAV PCM data");
  return {pcm,channels,rate};
}
/** Compatibility helper for callers that require mono bytes. */
export function directSpeechWavePcm(buffer:ArrayBuffer):Uint8Array|null{
  const wave=directSpeechWaveFrames(buffer);
  return wave?.channels===1&&wave.rate===STT_RATE?wave.pcm:null;
}
/** Mix interleaved signed 16-bit stereo without float audio buffers. */
export function mixStereoWavePcm(bytes:Uint8Array):Uint8Array{
  if(!bytes.length||bytes.length%4!==0||bytes.length/2>STT_CHUNK_BYTES)
    throw new Error("Invalid stereo WAV PCM chunk");
  const source=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const out=new Uint8Array(bytes.length/2),dest=new DataView(out.buffer);
  for(let i=0;i<bytes.length;i+=4)
    dest.setInt16(i/2,Math.round((source.getInt16(i,true)+source.getInt16(i+2,true))/2),true);
  return out;
}

/** Integer-rate PCM downsampling with a short averaging low-pass filter.
 * Each output sample averages one complete source group (or final partial
 * group). No second full-size PCM or float buffer; caller owns source wipe.
 * General-rate inputs still use Web Audio's resampler. */
export function downsampleSpeechWaveChunk(bytes:Uint8Array,channels:1|2,ratio:2|3):Uint8Array{
  if((channels!==1&&channels!==2)||(ratio!==2&&ratio!==3)||
      !bytes.length||bytes.length%(channels*2)!==0)throw new Error("Invalid speech source PCM");
  const frames=bytes.length/(channels*2),count=Math.ceil(frames/ratio);
  if(count*2>STT_CHUNK_BYTES)throw new Error("Speech output chunk too large");
  const source=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const out=new Uint8Array(count*2),dest=new DataView(out.buffer);
  for(let i=0;i<count;i++){
    const start=i*ratio,end=Math.min(frames,start+ratio);
    let sum=0;
    for(let j=start*channels;j<end*channels;j++)sum+=source.getInt16(j*2,true);
    dest.setInt16(i*2,Math.round(sum/((end-start)*channels)),true);
  }
  return out;
}


/** Exact rational sample-time units for common fractional PCM rates.
 * Full one-second chunks preserve phase; only the last chunk is partial. */
export function speechFractionalRatio(rate:number):readonly [number,number]|null{
  switch(rate){
    case 22050:return [441,320];
    case 24000:return [3,2];
    case 44100:return [441,160];
    default:return null;
  }
}
export function resampleSpeechFractionalChunk(bytes:Uint8Array,channels:1|2,rate:22050|24000|44100):Uint8Array{
  const ratio=speechFractionalRatio(rate);
  if(!ratio||(channels!==1&&channels!==2)||!bytes.length||bytes.length%(channels*2)!==0)
    throw new Error("Invalid fractional-rate speech PCM");
  const [inputUnits,outputUnits]=ratio;
  const frames=bytes.length/(channels*2),duration=frames*outputUnits;
  const count=Math.ceil(duration/inputUnits);
  if(count*2>STT_CHUNK_BYTES)throw new Error("Speech output chunk too large");
  const source=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const output=new Uint8Array(count*2),dest=new DataView(output.buffer);
  for(let i=0;i<count;i++){
    const start=i*inputUnits,end=Math.min(duration,start+inputUnits);
    let sum=0;
    for(let frame=Math.floor(start/outputUnits);frame<Math.ceil(end/outputUnits);frame++){
      const weight=Math.min(end,(frame+1)*outputUnits)-Math.max(start,frame*outputUnits);
      for(let channel=0;channel<channels;channel++)
        sum+=source.getInt16((frame*channels+channel)*2,true)*weight;
    }
    dest.setInt16(i*2,Math.round(sum/((end-start)*channels)),true);
  }
  return output;
}

/** Retain the established 44.1 kHz helper for existing callers. */
export function resampleSpeech44100Chunk(bytes:Uint8Array,channels:1|2):Uint8Array{
  return resampleSpeechFractionalChunk(bytes,channels,44100);
}
