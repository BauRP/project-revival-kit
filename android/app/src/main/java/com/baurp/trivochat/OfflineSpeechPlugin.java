package com.baurp.trivochat;

import android.content.Context;
import android.content.res.AssetManager;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONObject;
import org.vosk.LibVosk;
import org.vosk.Model;
import org.vosk.Recognizer;
import java.io.*;
import java.util.Arrays;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicReference;

/** One cancellable, in-memory PCM session; no microphone, network or audio files. */
@CapacitorPlugin(name = "OfflineSpeech")
public final class OfflineSpeechPlugin extends Plugin {
    private static final int MAX_BYTES = 16000 * 2 * 300;
    private static final int MAX_CHUNK = 32768;
    private static final long MAX_MODEL_BYTES = 200L * 1024 * 1024;
    private final AtomicReference<String> active = new AtomicReference<>();
    private volatile boolean destroyed;
    private final ThreadPoolExecutor worker = new ThreadPoolExecutor(1,1,0L,TimeUnit.MILLISECONDS,
        new ArrayBlockingQueue<>(4)) {
        @Override protected void terminated() {
            try { release(); } finally { super.terminated(); }
        }
    };
    // Worker thread owns all recognizer/model objects.
    private String owner;
    private Model model;
    private Recognizer recognizer;
    private int received;
    private final StringBuilder text = new StringBuilder();

    private static String job(PluginCall call) {
        String id = call.getString("jobId");
        if (id == null || !id.matches("[a-zA-Z0-9-]{1,64}")) throw new IllegalArgumentException("Invalid speech job");
        return id;
    }
    private boolean live(String id) { return !destroyed && id.equals(active.get()); }
    private void requireActive(String id) {
        if (!live(id)) throw new IllegalStateException("Speech job cancelled");
    }
    /** A recognizer/close failure must still settle its actual bridge call.
     * Clear only the failed session; never cancel a different active job. */
    private void rejectJob(PluginCall call, String id, String message) {
        active.compareAndSet(id,null);
        try { if (id.equals(owner)) release(); }
        catch (Throwable ignored) { /* release() clears owned state in finally */ }
        finally { call.reject(message); }
    }
    private void submit(PluginCall call, String id, Runnable action) {
        try {
            worker.execute(() -> {
                try { requireActive(id); action.run(); }
                catch (Throwable error) {
                    rejectJob(call,id,"Offline speech processing failed");
                }
            });
        } catch (RejectedExecutionException error) { call.reject("Speech engine busy"); }
    }
    private void release() {
        try { if (recognizer != null) recognizer.close(); }
        finally {
            recognizer=null;
            try { if (model != null) model.close(); }
            finally {
                model=null; owner=null; received=0;
                // Clear the owned mutable transcript buffer before reuse.
                for (int i=0;i<text.length();i++) text.setCharAt(i,'\0');
                text.setLength(0);
            }
        }
    }
    private static void removeTree(File file) throws IOException {
        if (file.isDirectory()) {
            File[] children=file.listFiles();
            if (children == null) throw new IOException("Model directory inaccessible");
            for (File child:children) removeTree(child);
        }
        if (file.exists() && !file.delete()) throw new IOException("Model cleanup failed");
    }
    private static void copyAssets(AssetManager assets,String path,File destination,long[] count,Runnable guard) throws IOException {
        guard.run();
        String[] children=assets.list(path);
        if (children != null && children.length > 0) {
            if (!destination.mkdirs() && !destination.isDirectory()) throw new IOException("Model directory unavailable");
            for (String name:children) {
                if (name.isEmpty() || name.equals(".") || name.equals("..") || name.contains("/") || name.contains("\\"))
                    throw new IOException("Invalid model asset path");
                copyAssets(assets,path+"/"+name,new File(destination,name),count,guard);
            }
        } else {
            try (InputStream in=assets.open(path); OutputStream out=new FileOutputStream(destination)) {
                byte[] buffer=new byte[32768];
                int n;
                while ((n=in.read(buffer))!=-1) {
                    guard.run();
                    count[0]+=n;
                    if (count[0]>MAX_MODEL_BYTES) throw new IOException("Model too large");
                    out.write(buffer,0,n);
                }
            }
        }
    }
    private static String version(InputStream stream) throws IOException {
        try (InputStream input = stream; ByteArrayOutputStream result = new ByteArrayOutputStream(64)) {
            byte[] buffer = new byte[64];
            int n;
            while ((n=input.read(buffer))!=-1) {
                if (result.size()+n>64) throw new IOException("Invalid model version");
                result.write(buffer,0,n);
            }
            String digest=result.toString("US-ASCII");
            if (!digest.matches("[a-f0-9]{64}")) throw new IOException("Invalid model version");
            return digest;
        }
    }
    private static boolean filePresent(File root,String name) {
        File file=new File(root,name);
        return file.isFile() && file.length()>0;
    }
    private static boolean complete(File root) {
        return filePresent(root,"am/final.mdl") && filePresent(root,"conf/model.conf") &&
            filePresent(root,"conf/mfcc.conf") && (filePresent(root,"graph/HCLG.fst") ||
            (filePresent(root,"graph/HCLr.fst") && filePresent(root,"graph/Gr.fst")));
    }
    /** Shared by the actual recognizer and the one automated native integration.
     * A changed APK digest invalidates an earlier extracted model. */
    static synchronized File installModel(Context context,String language,Runnable guard) throws IOException {
        if (!"en".equals(language) && !"ru".equals(language) && !"kk".equals(language))
            throw new IOException("Offline language not installed");
        guard.run();
        String asset="offline-stt/"+language;
        String expected=version(context.getAssets().open(asset+"/trivo-model-version"));
        File root=new File(context.getNoBackupFilesDir(),"offline-stt-v1");
        if (!root.mkdirs() && !root.isDirectory()) throw new IOException("Model storage unavailable");
        File ready=new File(root,language), stage=new File(root,language+".new");
        if (complete(ready)) {
            try {
                if (expected.equals(version(new FileInputStream(new File(ready,"trivo-model-version"))))) return ready;
            } catch (IOException invalid) { /* repair from verified bundled assets */ }
        }
        removeTree(stage);
        try {
            copyAssets(context.getAssets(),asset,stage,new long[]{0},guard);
            if (!complete(stage) || !expected.equals(version(new FileInputStream(new File(stage,"trivo-model-version")))))
                throw new IOException("Bundled model incomplete");
            guard.run();
            removeTree(ready);
            if (!stage.renameTo(ready)) throw new IOException("Model install failed");
            return ready;
        } finally { if (stage.exists()) removeTree(stage); }
    }
    @PluginMethod public void begin(PluginCall call) {
        final String id;
        try { id=job(call); } catch (Exception e) { call.reject("Invalid speech job"); return; }
        String language=call.getString("language");
        if (!"en".equals(language) && !"ru".equals(language) && !"kk".equals(language)) { call.reject("Offline language not installed"); return; }
        if (destroyed || !active.compareAndSet(null,id)) { call.reject("Speech engine busy"); return; }
        try {
            worker.execute(()->{
                try {
                    requireActive(id);
                    release(); owner=id;
                    File path=installModel(getContext(),language,()->requireActive(id));
                    LibVosk.vosk_set_log_level(-1);
                    model=new Model(path.getAbsolutePath());
                    requireActive(id);
                    recognizer=new Recognizer(model,16000f);
                    requireActive(id); call.resolve();
                } catch (Throwable failure) {
                    rejectJob(call,id,"Offline model unavailable");
                }
            });
        } catch (RejectedExecutionException failure) { active.compareAndSet(id,null); call.reject("Speech engine busy"); }
    }
    private void appendResult(String result) throws Exception {
        String part=new JSONObject(result).optString("text","").trim();
        if (part.isEmpty()) return;
        if (text.length()+part.length()+1>100000) throw new IOException("Transcript too large");
        if (text.length()>0) text.append(' ');
        text.append(part);
    }
    @PluginMethod public void append(PluginCall call) {
        final String id;
        try { id=job(call); } catch (Exception e) { call.reject("Invalid speech job"); return; }
        final String encoded=call.getString("pcm");
        if (encoded==null || encoded.isEmpty() || encoded.length()>4*((MAX_CHUNK+2)/3)) {call.reject("Invalid audio chunk");return;}
        submit(call,id,()->{
            byte[] bytes=Base64.decode(encoded,Base64.NO_WRAP);
            try {
                if (!id.equals(owner) || recognizer==null || bytes.length==0 || bytes.length>MAX_CHUNK ||
                    (bytes.length&1)!=0 || received+bytes.length>MAX_BYTES ||
                    !Base64.encodeToString(bytes,Base64.NO_WRAP).equals(encoded))
                    throw new IllegalArgumentException("Invalid PCM");
                received+=bytes.length;
                if (recognizer.acceptWaveForm(bytes,bytes.length)) appendResult(recognizer.getResult());
                requireActive(id); call.resolve();
            } catch (Exception error) { throw new IllegalStateException("Recognition failed"); }
            finally {Arrays.fill(bytes,(byte)0);}
        });
    }
    @PluginMethod public void finish(PluginCall call) {
        final String id;
        try { id=job(call); } catch (Exception e) { call.reject("Invalid speech job"); return; }
        submit(call,id,()->{
            try {
                if (!id.equals(owner) || recognizer==null || received==0) throw new IllegalStateException("Empty speech job");
                appendResult(recognizer.getFinalResult());
                requireActive(id);
                JSObject result=new JSObject(); result.put("text",text.toString());
                release();
                if (!active.compareAndSet(id,null)) throw new IllegalStateException("Speech job cancelled");
                call.resolve(result);
            } catch (Exception failure) { throw new IllegalStateException("Recognition failed"); }
        });
    }
    @PluginMethod public void cancel(PluginCall call) {
        final String id;
        try { id=job(call); } catch (Exception e) {call.reject("Invalid speech job");return;}
        active.compareAndSet(id,null);
        try { worker.execute(()->{if (id.equals(owner)) release();}); } catch (RejectedExecutionException ignored) {}
        call.resolve();
    }
    @Override protected void handleOnDestroy() {
        destroyed=true;
        active.set(null);
        // Drop queued work only after it has rejected its own PluginCall;
        // never close a recognizer from the UI thread while JNI is using it.
        worker.shutdown(); // terminated() releases worker-owned native resources even with a full queue
        super.handleOnDestroy();
    }
}
