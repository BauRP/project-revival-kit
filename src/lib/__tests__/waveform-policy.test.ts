import { describe, expect, it } from "vitest";
import { canReadWaveformLocally, readBoundedWaveformBytes } from "../waveform-policy";

describe("private audio waveform memory and network policy", () => {
  const origin = "https://localhost";
  it("permits same-origin local assets and local blob URLs but never third-party URLs", () => {
    expect(canReadWaveformLocally("./audio.m4a", origin)).toBe(true);
    expect(canReadWaveformLocally("blob:https://localhost/abc", origin)).toBe(true);
    expect(canReadWaveformLocally("https://localhost/a.mp3", origin)).toBe(true);
    expect(canReadWaveformLocally("https://attacker.example/voice", origin)).toBe(false);
    expect(canReadWaveformLocally("blob:https://attacker.example/abc", origin)).toBe(false);
    expect(canReadWaveformLocally("javascript:alert(1)", origin)).toBe(false);
  });
  it("reads small audio streams without using unbounded arrayBuffer", async () => {
    const response = new Response(Uint8Array.of(1, 2, 3));
    expect(Array.from(new Uint8Array((await readBoundedWaveformBytes(response, 4))!)))
      .toEqual([1,2,3]);
  });
  it("rejects declared and streamed audio larger than the budget", async () => {
    const declared = new Response("longer", {headers:{"content-length":"99999"}});
    expect(await readBoundedWaveformBytes(declared, 5)).toBeNull();
    const streamed = new Response(new ReadableStream({
      start(controller) { controller.enqueue(Uint8Array.of(1,2,3));controller.enqueue(Uint8Array.of(4,5,6));controller.close(); },
    }));
    expect(await readBoundedWaveformBytes(streamed, 5)).toBeNull();
  });
  it("falls back safely for empty, failed, and unreadable responses", async () => {
    expect(await readBoundedWaveformBytes(new Response(null), 16)).toBeNull();
    expect(await readBoundedWaveformBytes(new Response("blocked", {status:403}),16)).toBeNull();
    expect(await readBoundedWaveformBytes(new Response("ok"),0)).toBeNull();
  });
});


describe("bounded private audio cancellation", () => {
  it("cancels a stalled stream without waiting for its underlying producer", async () => {
    const controller = new AbortController();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() { cancelled = true; return new Promise<void>(()=>{}); },
    });
    const pending = readBoundedWaveformBytes(new Response(stream), 16, controller.signal);
    controller.abort();
    expect(await pending).toBeNull();
    expect(cancelled).toBe(true);
  });
  it("does not wait on a stalled cancel when the stream exceeds the budget", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(Uint8Array.of(1,2,3,4)); },
      cancel() { return new Promise<void>(()=>{}); },
    });
    expect(await readBoundedWaveformBytes(new Response(stream), 3)).toBeNull();
  });
});

it("clears exclusively owned speech chunks after assembling the independent result",async()=>{
  const first=Uint8Array.of(1,2),second=Uint8Array.of(3,4);
  const stream=new ReadableStream<Uint8Array>({start(c){c.enqueue(first);c.enqueue(second);c.close();}});
  const result=await readBoundedWaveformBytes(new Response(stream),8,undefined,true);
  expect(Array.from(new Uint8Array(result!))).toEqual([1,2,3,4]);
  expect([...first,...second]).toEqual([0,0,0,0]);
});

it("clears accumulated and oversized owned speech chunks without waiting for cancellation",async()=>{
  const first=Uint8Array.of(1,2),second=Uint8Array.of(3,4);
  const stream=new ReadableStream<Uint8Array>({
    start(c){c.enqueue(first);c.enqueue(second);},
    cancel(){return new Promise<void>(()=>{});},
  });
  expect(await readBoundedWaveformBytes(new Response(stream),3,undefined,true)).toBeNull();
  expect([...first,...second]).toEqual([0,0,0,0]);
});

it("cancels a rejected oversized body before reading and leaves shared producer chunks untouched by default",async()=>{
  let cancelled=false;
  const rejected=new Response(new ReadableStream({cancel(){cancelled=true;}}),{headers:{"content-length":"100"}});
  expect(await readBoundedWaveformBytes(rejected,4)).toBeNull();
  expect(cancelled).toBe(true);
  const shared=Uint8Array.of(1,2);
  const result=await readBoundedWaveformBytes(new Response(new ReadableStream({start(c){c.enqueue(shared);c.close();}})),4);
  expect(Array.from(new Uint8Array(result!))).toEqual([1,2]);
  expect(Array.from(shared)).toEqual([1,2]);
});
