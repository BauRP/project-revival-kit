package com.baurp.trivochat;

import android.os.SystemClock;
import android.util.Base64;
import android.view.WindowManager;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import static org.junit.Assert.*;

/** Exercise the installed app's real Capacitor JS -> Java -> JS boundary.
 * Only synthetic data in the disposable CI installation; no account wipe,
 * Tor network dependency, microphone or user interaction. */
@RunWith(AndroidJUnit4.class)
public class NativeBridgeIntegrationTest {
    private String evaluate(ActivityScenario<MainActivity> scenario,String js) throws Exception {
        CountDownLatch latch=new CountDownLatch(1);
        AtomicReference<String> result=new AtomicReference<>();
        scenario.onActivity(activity -> {
            assertNotNull(activity.getBridge());
            activity.getBridge().getWebView().evaluateJavascript(js,value -> {
                result.set(value);
                latch.countDown();
            });
        });
        assertTrue("WebView evaluation timed out",latch.await(10,TimeUnit.SECONDS));
        return result.get();
    }

    private void awaitBridge(ActivityScenario<MainActivity> scenario) throws Exception {
        long deadline=SystemClock.elapsedRealtime()+30000;
        do {
            if ("true".equals(evaluate(scenario,
                "!!(window.Capacitor && typeof Capacitor.nativePromise==='function' && document.readyState!=='loading')"))) return;
            SystemClock.sleep(250);
        } while (SystemClock.elapsedRealtime()<deadline);
        fail("Capacitor bridge unavailable");
    }

    private void invoke(ActivityScenario<MainActivity> scenario,String body) throws Exception {
        String script="window.__trivoBridgeCi='pending';(async()=>{"
            +"const call=(p,m,a={})=>Capacitor.nativePromise(p,m,a);"
            +"const require=(ok,msg)=>{if(!ok)throw new Error(msg);};"
            +"const rejected=async(p,m,a)=>{try{await call(p,m,a);}catch(e){return true;}return false;};"
            +body+";window.__trivoBridgeCi='ok';})().catch(e=>{window.__trivoBridgeCi='error:'+String(e&&e.message||e);});true;";
        assertEquals("true",evaluate(scenario,script));
        long deadline=SystemClock.elapsedRealtime()+90000;
        do {
            String raw=evaluate(scenario,"window.__trivoBridgeCi");
            if(raw!=null && !raw.equals("null")) {
                String result=new JSONArray("["+raw+"]").getString(0);
                if("ok".equals(result))return;
                if(!"pending".equals(result))fail(result);
            }
            SystemClock.sleep(250);
        } while(SystemClock.elapsedRealtime()<deadline);
        fail("Native plugin promise timed out");
    }

    @Test public void nativeStatusVaultSpeechAndSecureWindowRoundTrip() throws Exception {
        try(ActivityScenario<MainActivity> scenario=ActivityScenario.launch(MainActivity.class)) {
            awaitBridge(scenario);
            invoke(scenario,
                "const s=await call('TorTransport','getStatus');"
                +"require(typeof s.running==='boolean'&&typeof s.bootstrapped==='boolean'&&typeof s.inboundListening==='boolean','Tor status contract');"
                +"require(s.onion===null||typeof s.onion==='string','explicit onion status contract');"
                +"if(s.lastError==='service not started')require(s.onion===null&&s.networkSession===undefined&&s.running===false&&s.socksPort===0&&s.servicePort===0,'missing service contract');"
                +"require(await rejected('TorTransport','pendingInbound',{offset:-1}),'invalid queue offset accepted');"
                +"const p='Trivo CI synthetic text';const ctx='ci-schedule';"
                +"const v=await call('SecureVault','sealBoundScheduledText',{plaintext:p,context:ctx});"
                +"require(typeof v.sealed==='string'&&!v.sealed.includes(p),'vault plaintext leaked');"
                +"const opened=await call('SecureVault','openBoundScheduledText',{sealed:v.sealed,context:ctx});"
                +"require(opened.plaintext===p,'vault round trip');"
                +"require(await rejected('SecureVault','openBoundScheduledText',{sealed:v.sealed,context:'wrong'}),'wrong binding accepted');"
                +"require(await rejected('OfflineSpeech','begin',{jobId:'ci-invalid',language:'invalid'}),'unsupported language accepted')");
            try {
                invoke(scenario,"await call('SecureView','setSecure',{enabled:true})");
                scenario.onActivity(activity -> assertTrue((activity.getWindow().getAttributes().flags
                    & WindowManager.LayoutParams.FLAG_SECURE)!=0));
            } finally {
                invoke(scenario,"await call('SecureView','setSecure',{enabled:false})");
            }
            scenario.onActivity(activity -> assertEquals(0,activity.getWindow().getAttributes().flags
                & WindowManager.LayoutParams.FLAG_SECURE));
            String silence=JSONObject.quote(Base64.encodeToString(new byte[32000],Base64.NO_WRAP));
            invoke(scenario,
                "const jobId='ci-speech-bridge';"
                +"await call('OfflineSpeech','begin',{jobId,language:'en'});"
                +"try{await call('OfflineSpeech','append',{jobId,pcm:"+silence+"});"
                +"const result=await call('OfflineSpeech','finish',{jobId});"
                +"require(typeof result.text==='string','speech result contract');"
                +"}finally{await call('OfflineSpeech','cancel',{jobId});}"
                +"require(await rejected('OfflineSpeech','append',{jobId,pcm:'AAAAAA=='}),'finished job accepted');"
                +"const next='ci-speech-next';await call('OfflineSpeech','begin',{jobId:next,language:'en'});"
                +"await call('OfflineSpeech','cancel',{jobId:next});"
                +"require(await rejected('OfflineSpeech','append',{jobId:next,pcm:'AAAAAA=='}),'cancelled job accepted');"
                +"const last='ci-speech-after-cancel';await call('OfflineSpeech','begin',{jobId:last,language:'en'});"
                +"await call('OfflineSpeech','cancel',{jobId:last})");
        }
    }
}
