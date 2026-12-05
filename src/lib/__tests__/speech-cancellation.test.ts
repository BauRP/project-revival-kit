import { describe, expect, it, vi } from "vitest";
import { awaitSpeechStep } from "../offline-speech-policy";
import { cacheTranscription,getCachedTranscription,forgetTranscriptionsForAudio,clearCachedTranscriptions,subscribeTranscriptionInvalidation } from "../stt-cache";
describe("speech cancellation and deleted audio privacy",()=>{
  it("settles a stalled bridge on abort and discards the late result",async()=>{
    const controller=new AbortController();
    let release!:(text:string)=>void;
    const late=vi.fn();
    const work=awaitSpeechStep(new Promise<string>(resolve=>{release=resolve;}),controller.signal,late);
    controller.abort();
    await expect(work).rejects.toMatchObject({name:"AbortError"});
    release("private");await Promise.resolve();
    expect(late).toHaveBeenCalledWith("private");
  });
  it("returns normal results and rejects real failures",async()=>{
    const signal=new AbortController().signal;
    await expect(awaitSpeechStep(Promise.resolve("ok"),signal)).resolves.toBe("ok");
    await expect(awaitSpeechStep(Promise.reject(new Error("failed")),signal)).rejects.toThrow("failed");
  });
  it("evicts every language for revoked media and clears all on wipe",()=>{
    const first="blob:https://localhost/first",other="blob:https://localhost/other";
    const listener=vi.fn(),stop=subscribeTranscriptionInvalidation(listener);
    try{
      cacheTranscription("ru:"+first,"secret");cacheTranscription("kk:"+first,"мәтін");
      cacheTranscription("en:"+other,"other");
      forgetTranscriptionsForAudio(first);
      expect(getCachedTranscription("ru:"+first)).toBeNull();
      expect(getCachedTranscription("kk:"+first)).toBeNull();
      expect(getCachedTranscription("en:"+other)).toBe("other");
      expect(listener).toHaveBeenCalledWith(first);
      clearCachedTranscriptions();
      expect(getCachedTranscription("en:"+other)).toBeNull();
      expect(listener).toHaveBeenLastCalledWith(undefined);
    }finally{stop();clearCachedTranscriptions();}
  });
});


describe("private transcript reuse",()=>{
  it("caches confirmed silence separately from a missing result",()=>{
    const id="ru:blob:https://localhost/silence";
    try {
      expect(getCachedTranscription(id)).toBeNull();
      cacheTranscription(id,"");
      expect(getCachedTranscription(id)).toBe("");
      forgetTranscriptionsForAudio("blob:https://localhost/silence");
      expect(getCachedTranscription(id)).toBeNull();
    } finally {clearCachedTranscriptions();}
  });
  it("keeps recently accessed entries within the bounded cache",()=>{
    try {
      clearCachedTranscriptions();
      for(let i=0;i<200;i++)cacheTranscription("ru:blob:https://localhost/"+i,"test");
      expect(getCachedTranscription("ru:blob:https://localhost/0")).toBe("test");
      cacheTranscription("ru:blob:https://localhost/200","new");
      expect(getCachedTranscription("ru:blob:https://localhost/0")).toBe("test");
      expect(getCachedTranscription("ru:blob:https://localhost/1")).toBeNull();
    } finally {clearCachedTranscriptions();}
  });
});

import { watchSpeechPageExit } from "../offline-speech-policy";
it("cancels private recognition on pagehide even if visibility has not changed",()=>{
  const doc=Object.assign(new EventTarget(),{hidden:false});
  const page=new EventTarget();
  const cancel=vi.fn();
  const stop=watchSpeechPageExit(doc,page,cancel);
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(cancel).not.toHaveBeenCalled();
  page.dispatchEvent(new Event("pagehide"));
  expect(cancel).toHaveBeenCalledTimes(1);
  doc.hidden=true;doc.dispatchEvent(new Event("visibilitychange"));
  expect(cancel).toHaveBeenCalledTimes(2);
  stop();page.dispatchEvent(new Event("pagehide"));doc.dispatchEvent(new Event("visibilitychange"));
  expect(cancel).toHaveBeenCalledTimes(2);
});
