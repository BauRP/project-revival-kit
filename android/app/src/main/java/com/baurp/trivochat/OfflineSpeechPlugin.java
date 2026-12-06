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
import org.json.JSONArray;
import org.json.JSONException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Set;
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
    /** Identity belongs to the generation, not the caller's string.
     * A queued callback from a cancelled job cannot clear a new job even
     * if a caller deliberately reuses its external ID. */
    private static final class Session {
        final String id;
        Session(String id) { this.id=id; }
    }
    private final AtomicReference<Session> active = new AtomicReference<>();
    private volatile boolean destroyed;
    private final ThreadPoolExecutor worker = new ThreadPoolExecutor(1,1,0L,TimeUnit.MILLISECONDS,
        new ArrayBlockingQueue<>(4)) {
        @Override protected void terminated() {
            try { release(); } finally { super.terminated(); }
        }
    };
    // Worker thread owns all recognizer/model objects.
    private Session owner;
    private Model model;
    private Recognizer recognizer;
    private int received;
    private final StringBuilder text = new StringBuilder();

    private static String job(PluginCall call) {
        String id = call.getString("jobId");
        if (id == null || !id.matches("[a-zA-Z0-9-]{1,64}")) throw new IllegalArgumentException("Invalid speech job");
        return id;
    }
    private Session currentSession(PluginCall call) {
        String id=job(call);
        Session session=active.get();
        if (destroyed || session==null || !session.id.equals(id))
            throw new IllegalStateException("Speech job cancelled");
        return session;
    }
    private void requireActive(Session session) {
        if (destroyed || active.get()!=session) throw new IllegalStateException("Speech job cancelled");
    }
    private void rejectJob(PluginCall call, Session session, String message) {
        active.compareAndSet(session,null);
        try { if (session==owner) release(); }
        catch (Throwable ignored) { /* release clears state in finally */ }
        finally { call.reject(message); }
    }
    private void submit(PluginCall call, Session session, Runnable action) {
        try {
            worker.execute(() -> {
                try { requireActive(session); action.run(); }
                catch (Throwable error) {
                    rejectJob(call,session,"Offline speech processing failed");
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
    private static JSONObject bundledInventory(AssetManager assets,String path) throws IOException {
        try (InputStream in=assets.open(path); ByteArrayOutputStream out=new ByteArrayOutputStream()) {
            byte[] buffer=new byte[4096];
            int n;
            while ((n=in.read(buffer))!=-1) {
                if (out.size()+n>65536) throw new IOException("Model inventory too large");
                out.write(buffer,0,n);
            }
            JSONObject inventory=new JSONObject(out.toString("UTF-8"));
            if (inventory.length()==0 || inventory.length()>256) throw new IOException("Invalid model inventory");
            return inventory;
        } catch (JSONException error) { throw new IOException("Invalid model inventory",error); }
    }
    private static String sha256(File file,long expected,Runnable guard) throws IOException {
        final MessageDigest sha;
        try { sha=MessageDigest.getInstance("SHA-256"); }
        catch (NoSuchAlgorithmException error) { throw new IOException("SHA-256 unavailable",error); }
        long count=0;
        try (InputStream in=new FileInputStream(file)) {
            byte[] buffer=new byte[32768];
            int n;
            while ((n=in.read(buffer))!=-1) {
                guard.run();
                count+=n;
                if (count>expected) throw new IOException("Model length changed");
                sha.update(buffer,0,n);
            }
        }
        if (count!=expected) throw new IOException("Model length changed");
        StringBuilder result=new StringBuilder(64);
        for(byte b:sha.digest()) {
            result.append(Character.forDigit((b>>>4)&15,16));
            result.append(Character.forDigit(b&15,16));
        }
        return result.toString();
    }
    private static void scanModelFiles(File root,File dir,String prefix,Set<String> remaining,
        int depth,Runnable guard) throws IOException {
        if (depth>16) throw new IOException("Model directory too deep");
        File[] entries=dir.listFiles();
        if (entries==null || entries.length>258) throw new IOException("Invalid model directory");
        for(File entry:entries) {
            guard.run();
            String relative=prefix+entry.getName();
            if (!entry.getCanonicalFile().equals(new File(root,relative)))
                throw new IOException("Invalid extracted model path");
            if (entry.isDirectory()) scanModelFiles(root,entry,relative+"/",remaining,depth+1,guard);
            else if (!entry.isFile() || (!relative.equals("trivo-model-version") &&
                     !relative.equals("trivo-model-files.json") && !remaining.remove(relative)))
                throw new IOException("Unexpected extracted model file");
        }
    }
    /** Validate extracted bytes against the immutable APK manifest. Version
     * alone cannot detect a truncated or modified cached acoustic model. */
    static boolean modelMatchesInventory(File directory,JSONObject inventory,Runnable guard) throws IOException {
        File root=directory.getCanonicalFile();
        Set<String> remaining=new HashSet<>();
        long total=0;
        try {
            Iterator<String> keys=inventory.keys();
            while(keys.hasNext()) {
                guard.run();
                String name=keys.next();
                if (name.isEmpty() || name.length()>256 || name.startsWith("/") || name.contains("\\") ||
                    name.equals("trivo-model-version") || name.equals("trivo-model-files.json"))
                    return false;
                for(String part:name.split("/",-1))
                    if(part.isEmpty() || part.equals(".") || part.equals("..")) return false;
                JSONArray spec=inventory.getJSONArray(name);
                if(spec.length()!=2) return false;
                long size=spec.getLong(0);
                String digest=spec.getString(1);
                if(size<0 || size>MAX_MODEL_BYTES-total || !digest.matches("[a-f0-9]{64}"))return false;
                total+=size;
                File file=new File(root,name);
                if(!file.getCanonicalFile().equals(file) || !file.isFile() || file.length()!=size ||
                    !sha256(file,size,guard).equals(digest)) return false;
                remaining.add(name);
            }
            scanModelFiles(root,root,"",remaining,0,guard);
            return remaining.isEmpty();
        } catch (JSONException error) { throw new IOException("Invalid model inventory",error); }
    }
    /** Shared by the actual recognizer and automated native integration.
     * A changed APK digest or corrupted extracted file invalidates the cache. */
    static synchronized File installModel(Context context,String language,Runnable guard) throws IOException {
        if (!"en".equals(language) && !"ru".equals(language) && !"kk".equals(language))
            throw new IOException("Offline language not installed");
        guard.run();
        String asset="offline-stt/"+language;
        String expected=version(context.getAssets().open(asset+"/trivo-model-version"));
        JSONObject inventory=bundledInventory(context.getAssets(),asset+"/trivo-model-files.json");
        File root=new File(context.getNoBackupFilesDir(),"offline-stt-v1");
        if (!root.mkdirs() && !root.isDirectory()) throw new IOException("Model storage unavailable");
        File ready=new File(root,language), stage=new File(root,language+".new");
        if (complete(ready)) {
            try {
                if (expected.equals(version(new FileInputStream(new File(ready,"trivo-model-version")))) &&
                    modelMatchesInventory(ready,inventory,guard)) return ready;
            } catch (IOException invalid) { /* repair from verified bundled assets */ }
        }
        removeTree(stage);
        try {
            copyAssets(context.getAssets(),asset,stage,new long[]{0},guard);
            if (!complete(stage) || !expected.equals(version(new FileInputStream(new File(stage,"trivo-model-version")))) ||
                !modelMatchesInventory(stage,inventory,guard))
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
        final Session session=new Session(id);
        if (destroyed || !active.compareAndSet(null,session)) { call.reject("Speech engine busy"); return; }
        try {
            worker.execute(()->{
                try {
                    requireActive(session);
                    release(); owner=session;
                    File path=installModel(getContext(),language,()->requireActive(session));
                    LibVosk.vosk_set_log_level(-1);
                    model=new Model(path.getAbsolutePath());
                    requireActive(session);
                    recognizer=new Recognizer(model,16000f);
                    requireActive(session); call.resolve();
                } catch (Throwable failure) {
                    rejectJob(call,session,"Offline model unavailable");
                }
            });
        } catch (RejectedExecutionException failure) { active.compareAndSet(session,null); call.reject("Speech engine busy"); }
    }
    private String appendResult(String result) throws Exception {
        String part=new JSONObject(result).optString("text","").trim();
        if (part.isEmpty()) return "";
        if (text.length()+part.length()+1>100000) throw new IOException("Transcript too large");
        if (text.length()>0) text.append(' ');
        text.append(part);
        return part;
    }
    @PluginMethod public void append(PluginCall call) {
        final Session session;
        try { session=currentSession(call); } catch (Exception e) { call.reject("Invalid or cancelled speech job"); return; }
        final String encoded=call.getString("pcm");
        if (encoded==null || encoded.isEmpty() || encoded.length()>4*((MAX_CHUNK+2)/3)) {call.reject("Invalid audio chunk");return;}
        submit(call,session,()->{
            byte[] bytes=Base64.decode(encoded,Base64.NO_WRAP);
            try {
                if (session!=owner || recognizer==null || bytes.length==0 || bytes.length>MAX_CHUNK ||
                    (bytes.length&1)!=0 || received+bytes.length>MAX_BYTES ||
                    !Base64.encodeToString(bytes,Base64.NO_WRAP).equals(encoded))
                    throw new IllegalArgumentException("Invalid PCM");
                received+=bytes.length;
                // Return only a newly confirmed segment, never the entire
                // growing transcript on each PCM chunk. Existing clients can
                // ignore this optional response field.
                String segment=recognizer.acceptWaveForm(bytes,bytes.length)?
                    appendResult(recognizer.getResult()):"";
                requireActive(session);
                JSObject progress=new JSObject();
                if(!segment.isEmpty())progress.put("segment",segment);
                call.resolve(progress);
            } catch (Exception error) { throw new IllegalStateException("Recognition failed"); }
            finally {Arrays.fill(bytes,(byte)0);}
        });
    }
    @PluginMethod public void finish(PluginCall call) {
        final Session session;
        try { session=currentSession(call); } catch (Exception e) { call.reject("Invalid or cancelled speech job"); return; }
        submit(call,session,()->{
            try {
                if (session!=owner || recognizer==null || received==0) throw new IllegalStateException("Empty speech job");
                appendResult(recognizer.getFinalResult());
                requireActive(session);
                JSObject result=new JSObject(); result.put("text",text.toString());
                release();
                if (!active.compareAndSet(session,null)) throw new IllegalStateException("Speech job cancelled");
                call.resolve(result);
            } catch (Exception failure) { throw new IllegalStateException("Recognition failed"); }
        });
    }
    @PluginMethod public void cancel(PluginCall call) {
        final String id;
        try { id=job(call); } catch (Exception e) {call.reject("Invalid speech job");return;}
        Session session=active.get();
        if (session!=null && session.id.equals(id) && active.compareAndSet(session,null)) {
            try { worker.execute(()->{if (session==owner) release();}); }
            catch (RejectedExecutionException ignored) {
                // A full queue has work for this generation; its cancelled
                // callbacks release the owner on the worker, never UI/JNI.
            }
        }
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
