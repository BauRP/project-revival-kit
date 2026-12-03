// ============================================================================
//  Native bridge readiness gate.
//  ---------------------------------------------------------------------------
//  Calling a Capacitor plugin before the native bridge has injected its
//  JavaScript layer throws synchronously inside the Android WebView. When that
//  happens during the first render pass React unmounts the whole tree and the
//  OS surfaces "Trivo Chat Elite keeps stopping".
//
//  Every startup routine that touches a plugin must await `whenBridgeReady()`
//  first and go through `runNative()` / `runNativeOptional()`, which:
//    * resolve immediately (with the web fallback) in the browser preview,
//    * wait for DOMContentLoaded + `deviceready` on native,
//    * never reject — failures are logged and the fallback value is returned.
// ============================================================================

import { Capacitor } from "@capacitor/core";
import { isBrowser, isNative, hasNativePlugin } from "@/lib/platform";

let readyPromise: Promise<void> | null = null;
let bridgeGateSettled = false;

/** The timeout and the event share one cleanup path. Native startup may
 * omit deviceready, but a fallback must not retain a document listener. */
function waitForDocumentEvent(event: string, timeoutMs: number): Promise<void> {
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout>;
    const finish = () => {
      clearTimeout(timer);
      document.removeEventListener(event, finish);
      resolve();
    };
    timer = setTimeout(finish, timeoutMs);
    document.addEventListener(event, finish, { once: true });
  });
}

function waitForDomReady(): Promise<void> {
  return new Promise<void>((resolve) => {
    if (typeof document === "undefined") {
      resolve();
      return;
    }
    if (document.readyState === "complete" || document.readyState === "interactive") {
      resolve();
      return;
    }
    // Hard safety net: never hang the boot sequence on a missing event.
    void waitForDocumentEvent("DOMContentLoaded", 4000).then(resolve);
  });
}

function waitForDeviceReady(): Promise<void> {
  return new Promise<void>((resolve) => {
    if (typeof document === "undefined") {
      resolve();
      return;
    }
    // Capacitor 8 exposes the bridge synchronously once the WebView is wired.
    try {
      const bridged = (window as unknown as { Capacitor?: { nativePromise?: unknown } }).Capacitor;
      if (Capacitor.isNativePlatform() && typeof bridged?.nativePromise === "function") {
        resolve();
        return;
      }
    } catch {
      /* fall through to the event path */
    }
    // Capacitor apps without Cordova plugins may never emit `deviceready`.
    void waitForDocumentEvent("deviceready", 3000).then(resolve);
  });
}

/** Resolves when it is safe to touch native plugins (or right away on web). */
export function whenBridgeReady(): Promise<void> {
  // Browser/SSR calls must not permanently cache native readiness.
  if (!isBrowser() || !isNative()) return Promise.resolve();
  if (readyPromise) return readyPromise;
  readyPromise = (async () => {
    await waitForDomReady();
    await waitForDeviceReady();
    bridgeGateSettled = true;
  })();
  return readyPromise;
}

/**
 * Runs a native-only routine after the bridge is ready.
 * On web (or when the plugin is not installed) the fallback is returned and the
 * native code is never evaluated.
 */
export async function runNative<T>(
  pluginName: string | null,
  fn: () => Promise<T> | T,
  fallback: T,
  label = "native call",
): Promise<T> {
  try {
    await whenBridgeReady();
    if (!isNative()) return fallback;
    if (pluginName && !hasNativePlugin(pluginName)) {
      console.warn(`[trivo] plugin "${pluginName}" unavailable — using fallback for ${label}.`);
      return fallback;
    }
    return await fn();
  } catch (error) {
    console.warn(`[trivo] ${label} failed, using fallback:`, error);
    return fallback;
  }
}

/**
 * Runs a routine that has both a native and a web implementation. Both branches
 * are individually guarded so neither can bubble an exception into React.
 */
export async function runEither<T>(
  options: { native: () => Promise<T> | T; web: () => Promise<T> | T; label?: string },
  fallback: T,
): Promise<T> {
  const label = options.label ?? "bridged call";
  try {
    await whenBridgeReady();
    return await (isNative() ? options.native() : options.web());
  } catch (error) {
    console.warn(`[trivo] ${label} failed, using fallback:`, error);
    return fallback;
  }
}

/** Best-effort platform label, useful for diagnostics screens. */
export function bridgeInfo(): { platform: string; native: boolean; pluginsReady: boolean } {
  let platform = "server";
  let native = false;
  try {
    if (isBrowser()) {
      platform = Capacitor.getPlatform();
      native = Capacitor.isNativePlatform();
    }
  } catch {
    platform = "web";
  }
  return { platform, native, pluginsReady: native && bridgeGateSettled };
}
