package com.baurp.trivochat.tor;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.ServiceConnection;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.localbroadcastmanager.content.LocalBroadcastManager;

import com.baurp.trivochat.MainActivity;
import com.baurp.trivochat.R;

import net.freehaven.tor.control.TorControlConnection;

import org.torproject.jni.TorService;

import java.io.IOException;
 import java.net.ServerSocket;
import java.net.Socket;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Semaphore;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Persistent Tor transport.
 *
 * Responsibilities:
 *   1. Keep a real tor daemon alive (guardianproject tor-android) inside a
 *      foreground service so Android never kills the circuit.
 *   2. Publish this device's v3 Onion Service (ADD_ONION over the control
 *      port) with a key that is handed back to JS and restored on next boot,
 *      so the .onion address is the device's stable identity.
 *   3. Accept inbound streams on the hidden service port and buffer every
 *      frame for the WebView (delivered live when it is awake).
 *   4. Dexie owns durable user-message dispatch. A bounded service-owned
 *      queue retries already committed, sealed delivery confirmations.
 */
public class TorOnionService extends Service {

    private static final String TAG = "TorOnionService";
    public static final String CHANNEL_ID = "trivo_tor_transport";
    public static final int NOTIFICATION_ID = 0x7107;

    public static final String EXTRA_SECRET_KEY = "secretKey";
    public static final String ACTION_START = "com.baurp.trivochat.tor.START";
    public static final String ACTION_STOP = "com.baurp.trivochat.tor.STOP";

    /** Virtual port every Trivo onion service listens on. */
    public static final int VIRTUAL_PORT = 8443;
    private static final int DIAL_TIMEOUT_MS = 90_000;

    public interface Listener {
        void onFrame(String frame);

        void onStatus(TorOnionService service);
    }

    private static volatile TorOnionService instance;
    private static volatile Listener listener;

    public static TorOnionService get() {
        return instance;
    }

    public static synchronized void setListener(Listener l) {
        listener = l;
    }

    /** A late Activity/bridge teardown must not detach its replacement. */
    public static synchronized void clearListener(Listener expected) {
        if (listener == expected) listener = null;
    }

    // ── Published state (read by the Capacitor plugin) ──────────
    public volatile boolean running = false;
    public volatile boolean bootstrapped = false;
    public volatile int bootstrapPercent = 0;
    public volatile String onionAddress = null;
    public volatile String onionSecretKey = null;
    public volatile int socksPort = 0;
    public volatile int localServicePort = 0;
    public volatile String lastError = null;

    private volatile boolean initFailed = false;

    private final ExecutorService workers = Executors.newCachedThreadPool();
    private volatile NativeAckQueue ackQueue;
    private static final int ACK_PARALLELISM = 3;
    private final ScheduledExecutorService ackWorker = Executors.newScheduledThreadPool(ACK_PARALLELISM);
    private final Object ackSocketLock = new Object();
    private final NativeSocketPool outboundSockets = new NativeSocketPool(32);
    // Process-local service incarnation, never persisted or sent to peers.
    private final String networkInstance = java.util.UUID.randomUUID().toString();
    // Access only under ackSocketLock; separate from user-message sockets.
    private final Set<Socket> ackSockets = new java.util.HashSet<>();
    // Never spawn an unbounded number of blocked socket workers on hostile or
    // unreliable Tor circuits. Connections rejected here are NOT ACKed.
    private final Semaphore inboundSlots = new Semaphore(24, true);
    private final Set<Socket> inboundClients = ConcurrentHashMap.newKeySet();
    private final AtomicBoolean listenerLoopRunning = new AtomicBoolean(false);
    // All provisioning gate transitions share the service monitor. The
    // control commands themselves remain on the worker, outside that lock.
    private final TorProvisioningGate provisioning = new TorProvisioningGate();

    private volatile ServerSocket serverSocket;
    private static final String LISTENER_RECOVERY_ERROR = "Tor local listener recovering";
    private volatile TorControlConnection control;
    private PowerManager.WakeLock wakeLock;
    private String requestedSecretKey = null;
    private boolean torBound = false;
    // bindService() may succeed before onServiceConnected() runs. Track that
    // pending binding separately so shutdown can always unbind it safely.
    private volatile boolean torBindRequested = false;
    private volatile boolean shuttingDown = false;
    private final Handler reconnectHandler = new Handler(Looper.getMainLooper());
    private Runnable reconnectTask = null;
    private int reconnectAttempts = 0;
    private boolean localReceiverRegistered = false;
    private boolean systemReceiverRegistered = false;
    private volatile TorService torServiceInstance = null;

    // ── Lifecycle ───────────────────────────────────────────────

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        try {
            createChannel();
            acquireWakeLock();
            registerTorStatusReceiver();
            ackQueue = new NativeAckQueue(new NativeAckDisk(getApplicationContext()), ACK_PARALLELISM);
            for (int i = 0; i < ACK_PARALLELISM; i++)
                ackWorker.scheduleWithFixedDelay(this::retryCommittedAck, 0, 2, TimeUnit.SECONDS);
        } catch (Throwable startupFailure) {
            lastError = "Tor service initialization failed: "
                    + startupFailure.getClass().getSimpleName()
                    + ": "
                    + String.valueOf(startupFailure.getMessage());
            initFailed = true;
            Log.e(TAG, lastError, startupFailure);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            startForegroundCompat("Starting Tor…");
        } catch (Throwable notificationFailure) {
            lastError = "Unable to enter foreground mode: "
                    + notificationFailure.getClass().getSimpleName()
                    + ": "
                    + String.valueOf(notificationFailure.getMessage());
            Log.e(TAG, lastError, notificationFailure);
            stopSelf(startId);
            return START_NOT_STICKY;
        }

        try {
            if (intent != null && ACTION_STOP.equals(intent.getAction())) {
                shutdown();
                stopSelf(startId);
                return START_NOT_STICKY;
            }
            if (intent != null && intent.hasExtra(EXTRA_SECRET_KEY)) {
                String key = intent.getStringExtra(EXTRA_SECRET_KEY);
                if (key != null && !key.isEmpty()) requestedSecretKey = key;
            }
            if (initFailed) {
                updateNotification("Tor transport unavailable");
                stopSelf(startId);
                return START_NOT_STICKY;
            }
            if (requestedSecretKey == null || requestedSecretKey.isEmpty()) {
                // Android may restart a sticky service with a null Intent.
                // Restore the *original* onion key from the device Keystore.
                // Never publish NEW:ED25519-V3 in this recovery path.
                try {
                    requestedSecretKey = com.baurp.trivochat.SecureVaultPlugin
                            .recoverTorServiceKey(this);
                } catch (Exception recoveryFailure) {
                    lastError = "Persistent Tor identity could not be recovered: "
                            + recoveryFailure.getClass().getSimpleName();
                    Log.e(TAG, lastError, recoveryFailure);
                    updateNotification("Unlock Trivo Chat to restart Tor");
                    stopSelf(startId);
                    return START_NOT_STICKY;
                }
            }
            // An empty/invalid recovered key must never leave a sticky Tor
            // service running with no published identity. Keystore failure
            // is not permission to invent a replacement onion address.
            if (requestedSecretKey == null
                    || !requestedSecretKey.startsWith("ED25519-V3:")
                    || requestedSecretKey.length() <= "ED25519-V3:".length()) {
                lastError = "Verified persistent Tor identity is unavailable";
                Log.e(TAG, lastError);
                updateNotification("Unlock Trivo Chat to restart Tor");
                stopSelf(startId);
                return START_NOT_STICKY;
            }
            shuttingDown = false;
            if (!bindTor()) {
                updateNotification("Tor transport unavailable");
                stopSelf(startId);
                return START_NOT_STICKY;
            }
            return START_STICKY;
        } catch (Throwable startupFailure) {
            lastError = "Tor startup failed: "
                    + startupFailure.getClass().getSimpleName()
                    + ": "
                    + String.valueOf(startupFailure.getMessage());
            Log.e(TAG, lastError, startupFailure);
            updateNotification("Tor transport unavailable");
            stopSelf(startId);
            return START_NOT_STICKY;
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        shutdown();
        // A dead Android foreground service must not retain the old inbound
        // accept workers and sockets, or spawn a second pool on restart.
        workers.shutdownNow();
        instance = null;
        super.onDestroy();
    }

    private void shutdown() {
        synchronized (this) {
            shuttingDown = true;
            provisioning.invalidate();
        }
        if (ackQueue != null) ackQueue.close();
        closeAckSockets();
        ackWorker.shutdownNow();
        reconnectHandler.removeCallbacksAndMessages(null);
        reconnectTask = null;
        reconnectAttempts = 0;
        running = false;
        bootstrapped = false;
        listenerLoopRunning.set(false);
        closeServerSocket();
        // Interrupt hanging inbound sockets, not only the accept loop.
        // Otherwise up to 24 old workers can survive for 120 seconds after
        // stopping Tor and consume memory across a new service start.
        for (Socket client : inboundClients) Socks5Client.closeQuietly(client);
        inboundClients.clear();
        try {
            if (control != null && onionAddress != null) {
                control.delOnion(onionAddress.replace(".onion", ""));
            }
        } catch (Exception ignored) {
            // tor is going away anyway
        }
        control = null;
        if (torBindRequested) {
            try {
                unbindService(torConnection);
            } catch (Exception ignored) {
                // already unbound
            }
            torBindRequested = false;
        }
        torBound = false;
        try {
            stopService(new Intent(this, TorService.class));
        } catch (Exception ignored) {
            // nothing to do
        }
        releaseWakeLock();
        unregisterTorStatusReceiver();
        publishStatus();
        stopForeground(true);
    }

    // ── Notification ────────────────────────────────────────────

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null || nm.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "P2P Tor Onion Network", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Presence and Connectivity Check");
        channel.setShowBadge(false);
        nm.createNotificationChannel(channel);
    }

    /** Fixed, privacy-preserving notification copy (no onion address is shown). */
    private static final String NOTIFICATION_TITLE = "P2P Tor Onion Network:";
    private static final String NOTIFICATION_BODY = "Presence and Connectivity Check";

    private Notification buildNotification(String text) {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT
                | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, flags);

        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setContentTitle(NOTIFICATION_TITLE)
                .setContentText(NOTIFICATION_BODY)
                .setSmallIcon(R.drawable.ic_launcher_foreground)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setOngoing(true)
                .setSilent(true)
                .setContentIntent(pi)
                .build();
    }

    private void startForegroundCompat(String text) {
        Notification notification = buildNotification(text);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            // Android 15 limits dataSync services to 6h per 24h when the app
            // targets API 35+. The persistent Tor listener transports user
            // messages, so select the appropriate remoteMessaging type.
            startForeground(NOTIFICATION_ID, notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING);
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            // remoteMessaging was introduced in Android 14. Keep the older
            // dataSync declaration for Android 10-13 compatibility.
            startForeground(NOTIFICATION_ID, notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private void updateNotification(String text) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) nm.notify(NOTIFICATION_ID, buildNotification(text));
    }

    private void acquireWakeLock() {
        try {
            PowerManager pm = getSystemService(PowerManager.class);
            if (pm == null) return;
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "trivo:tor-transport");
            wakeLock.setReferenceCounted(false);
            // A permanent PARTIAL_WAKE_LOCK consumes CPU/battery even while
            // the messenger is idle. Keep the device awake only during startup.
            // Android foreground service governs continued transport lifetime.
            wakeLock.acquire(5 * 60_000L);
        } catch (Exception e) {
            Log.w(TAG, "wakelock unavailable: " + e.getMessage());
        }
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Exception ignored) {
            // nothing to do
        }
        wakeLock = null;
    }

    // ── Tor daemon ──────────────────────────────────────────────

    private final ServiceConnection torConnection = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder binder) {
            try {
                if (shuttingDown) return;
                if (!(binder instanceof TorService.LocalBinder)) {
                    scheduleTorRecovery("Tor service returned an invalid binder");
                    return;
                }
                torServiceInstance = ((TorService.LocalBinder) binder).getService();
                if (torServiceInstance == null) {
                    scheduleTorRecovery("Tor service returned no transport");
                    return;
                }
                torBound = true;
                running = true;
                cancelTorRecovery();
                // Do NOT reset retry budget merely because Android returned
                // a binder; only successfully published onion is healthy.
                lastError = null;
                updateNotification("Bootstrapping Tor circuits…");
                publishStatus();
                // STATUS_ON can precede Android's binder callback.
                requestTorReady();
            } catch (Throwable connectionFailure) {
                torBound = false;
                running = false;
                torServiceInstance = null;
                lastError = "tor service connection failed: "
                        + connectionFailure.getClass().getSimpleName()
                        + ": "
                        + String.valueOf(connectionFailure.getMessage());
                Log.e(TAG, lastError, connectionFailure);
                scheduleTorRecovery(lastError);
            }
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            try {
                synchronized (TorOnionService.this) {
                    provisioning.invalidate();
                    torBound = false;
                    running = false;
                    bootstrapped = false;
                    torServiceInstance = null;
                    onionAddress = null;
                    control = null;
                    closeServerSocket();
                }
                publishStatus();
                scheduleTorRecovery("Tor service disconnected");
            } catch (Throwable disconnectionFailure) {
                Log.e(TAG, "tor service disconnect handling failed", disconnectionFailure);
            }
        }

        @Override
        public void onBindingDied(ComponentName name) {
            scheduleTorRecovery("Tor daemon binding died");
        }

        @Override
        public void onNullBinding(ComponentName name) {
            scheduleTorRecovery("Tor daemon returned null binding");
        }
    };

    /** Reconnect only the existing onion identity after a daemon crash.
     * Android may rebind automatically after onServiceDisconnected; explicitly
     * release the old binding before each retry. The handler serializes retries.
     */
    private void cancelTorRecovery() {
        if (reconnectTask != null) {
            reconnectHandler.removeCallbacks(reconnectTask);
            reconnectTask = null;
        }
    }

    private void scheduleTorRecovery(String reason) {
        if (!TorReconnectPolicy.canRecover(requestedSecretKey, shuttingDown)) return;
        if (reconnectTask != null) return;
        final int nextAttempt = ++reconnectAttempts;
        final long delay = TorReconnectPolicy.delayMs(nextAttempt);
        synchronized (this) {
            provisioning.invalidate();
            lastError = reason;
            running = false;
            bootstrapped = false;
            bootstrapPercent = 0;
            onionAddress = null;
            socksPort = 0;
            localServicePort = 0;
            control = null;
            torServiceInstance = null;
            closeServerSocket();
        }
        publishStatus();
        if (torBindRequested) {
            try { unbindService(torConnection); }
            catch (Exception bindFailure) { Log.w(TAG, "Old Tor binding already gone", bindFailure); }
            torBindRequested = false;
        }
        torBound = false;
        if (delay < 0) {
            Log.e(TAG, "Native Tor reconnect retries exhausted");
            stopSelf();
            return;
        }
        reconnectTask = () -> {
            reconnectTask = null;
            if (!TorReconnectPolicy.canRecover(requestedSecretKey, shuttingDown)) return;
            if (!bindTor()) scheduleTorRecovery("Tor reconnect binding failed");
        };
        reconnectHandler.postDelayed(reconnectTask, delay);
    }

    private final BroadcastReceiver torStatusReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            String status = intent.getStringExtra(TorService.EXTRA_STATUS);
            if (status == null) return;
            if (TorService.STATUS_ON.equals(status)) {
                if (shuttingDown) return;
                bootstrapped = true;
                bootstrapPercent = 100;
                requestTorReady();
            } else if (TorService.STATUS_STARTING.equals(status)) {
                bootstrapPercent = Math.max(bootstrapPercent, 25);
                publishStatus();
            } else if (TorService.STATUS_STOPPING.equals(status)
                    || TorService.STATUS_OFF.equals(status)) {
                synchronized (TorOnionService.this) {
                    provisioning.invalidate();
                    bootstrapped = false;
                    bootstrapPercent = 0;
                    onionAddress = null;
                    control = null;
                    closeServerSocket();
                }
                publishStatus();
            }
        }
    };

    private void registerTorStatusReceiver() {
        IntentFilter filter = new IntentFilter(TorService.ACTION_STATUS);
        try {
            LocalBroadcastManager.getInstance(this).registerReceiver(torStatusReceiver, filter);
            localReceiverRegistered = true;
        } catch (Throwable localFailure) {
            Log.w(TAG, "local Tor status receiver unavailable", localFailure);
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(torStatusReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(torStatusReceiver, filter);
            }
            systemReceiverRegistered = true;
        } catch (Throwable systemFailure) {
            Log.w(TAG, "system Tor status receiver unavailable", systemFailure);
        }
    }

    private void unregisterTorStatusReceiver() {
        if (localReceiverRegistered) {
            try {
                LocalBroadcastManager.getInstance(this).unregisterReceiver(torStatusReceiver);
            } catch (Throwable ignored) {
                // Receiver may already have been detached by process teardown.
            }
            localReceiverRegistered = false;
        }
        if (systemReceiverRegistered) {
            try {
                unregisterReceiver(torStatusReceiver);
            } catch (Throwable ignored) {
                // Receiver may already have been detached by process teardown.
            }
            systemReceiverRegistered = false;
        }
    }

    private boolean bindTor() {
        if (torBound || torBindRequested) return true;
        // Deferred JNI load: never resolve TorService (whose static block calls
        // System.loadLibrary("tor")) before an explicit start request, and never
        // outside a Throwable guard.
        if (!TorNativeSupport.ensureLoaded()) {
            lastError = TorNativeSupport.failureReason();
            Log.e(TAG, "Refusing to bind tor: " + lastError);
            updateNotification("Tor transport unavailable");
            publishStatus();
            return false;
        }
        try {
            Intent intent = new Intent(this, TorService.class);
            if (!bindService(intent, torConnection, BIND_AUTO_CREATE)) {
                lastError = "tor service binding was rejected by Android";
                Log.e(TAG, lastError);
                publishStatus();
                return false;
            }
            torBindRequested = true;
            return true;
        } catch (Throwable bindFailure) {
            lastError = "tor bind failed: "
                    + bindFailure.getClass().getSimpleName()
                    + ": "
                    + String.valueOf(bindFailure.getMessage());
            Log.e(TAG, lastError, bindFailure);
            publishStatus();
            return false;
        }
    }

    /** Both binder availability and STATUS_ON are required. A late wake
     * for a new generation is coalesced while an old worker finishes. */
    private synchronized void requestTorReady() {
        if (shuttingDown || !running || !bootstrapped || torServiceInstance == null) return;
        if (onionAddress != null) {
            if (!isInboundListenerActive() && !LISTENER_RECOVERY_ERROR.equals(lastError)
                    && serverSocket != null) listenerFailed(serverSocket);
            return;
        }
        final long generation = provisioning.request();
        if (generation < 0) return;
        final TorService service = torServiceInstance;
        try { workers.execute(() -> onTorReady(generation, service)); }
        catch (RejectedExecutionException stopped) {
            provisioning.finish();
            Log.w(TAG, "Ignoring late Tor status after service shutdown", stopped);
        }
    }

    private boolean currentProvisioning(long generation, TorService service) {
        return provisioning.current(generation) && !shuttingDown && running &&
                bootstrapped && torServiceInstance == service;
    }

    private void onTorReady(long generation, TorService service) {
        boolean publicationStarted = false;
        try {
            synchronized (this) {
                if (!currentProvisioning(generation, service)) return;
            }
            final TorControlConnection publicationControl = service.getTorControlConnection();
            if (publicationControl == null) throw new IOException("Tor control connection unavailable");
            final int port = parseSocksPort(publicationControl.getInfo("net/listeners/socks"));
            final ServerSocket publicationListener;
            synchronized (this) {
                if (!currentProvisioning(generation, service)) return;
                control = publicationControl;
                socksPort = port;
                openLocalListener();
                publicationListener = serverSocket;
            }
            // Beyond this point a lost response may mean ADD_ONION succeeded.
            // Never automatically send a second ADD in the same generation.
            publicationStarted = true;
            publishOnionService(publicationControl, publicationListener, generation, service);
        } catch (Exception e) {
            synchronized (this) {
                if (!currentProvisioning(generation, service)) return;
                lastError = "tor ready failed: " + e.getMessage();
                Log.e(TAG, lastError, e);
                long delay = provisioning.failed(generation, publicationStarted);
                if (delay >= 0) {
                    reconnectHandler.postDelayed(() -> {
                        synchronized (TorOnionService.this) {
                            if (provisioning.releaseRetry(generation)) requestTorReady();
                        }
                    }, delay);
                }
                publishStatus();
            }
        } finally {
            synchronized (this) {
                if (provisioning.finish()) requestTorReady();
            }
        }
    }

    private static String shortOnion(String onion) {
        return onion.length() > 14 ? onion.substring(0, 10) + "…onion" : onion;
    }

    private static int parseSocksPort(String info) {
        // Format: "127.0.0.1:9050" (quoted, possibly space-separated list).
        if (info == null) return 9050;
        String cleaned = info.replace("\"", "").trim();
        String first = cleaned.split("\\s+")[0];
        int idx = first.lastIndexOf(':');
        if (idx < 0) return 9050;
        try {
            return Integer.parseInt(first.substring(idx + 1).trim());
        } catch (NumberFormatException e) {
            return 9050;
        }
    }

    private void publishOnionService(TorControlConnection publicationControl,
                                     ServerSocket publicationListener, long generation,
                                     TorService service) throws IOException {
        final int publishedPort = publicationListener.getLocalPort();
        Map<Integer, String> portLines = new HashMap<>();
        portLines.put(VIRTUAL_PORT, "127.0.0.1:" + publishedPort);

        // A random identity is never an acceptable substitute for the user's
        // existing onion address, including after process death.
        if (requestedSecretKey == null || !requestedSecretKey.startsWith("ED25519-V3:"))
            throw new IOException("Verified Tor identity is required");
        String keyArg = requestedSecretKey;

        Map<String, String> reply = publicationControl.addOnion(keyArg, portLines);
        if (reply == null) throw new IOException("ADD_ONION returned no reply");

        String serviceId = firstNonEmpty(
                reply.get("ServiceID"), reply.get("serviceID"), reply.get("onionAddress"));
        String privateKey = firstNonEmpty(
                reply.get("PrivateKey"), reply.get("privateKey"));

        if (serviceId == null) {
            // Some jtorctl builds key the map by the raw reply token.
            for (Map.Entry<String, String> e : reply.entrySet()) {
                String v = e.getValue();
                if (v != null && v.matches("[a-z2-7]{56}")) {
                    serviceId = v;
                    break;
                }
            }
        }
        if (serviceId == null) throw new IOException("ADD_ONION did not return a service id");

        synchronized (this) {
            // The control command may finish after the daemon or listener was
            // replaced. Never publish a stale result into the new session.
            if (!currentProvisioning(generation, service) || control != publicationControl ||
                    !TorLocalListener.matchesPublication(publicationListener, serverSocket, localServicePort)) return;
            onionAddress = serviceId.endsWith(".onion")
                    ? serviceId.toLowerCase(Locale.US)
                    : serviceId.toLowerCase(Locale.US) + ".onion";
            if (privateKey != null && !privateKey.isEmpty()) {
                onionSecretKey = privateKey.startsWith("ED25519-V3:")
                        ? privateKey
                        : "ED25519-V3:" + privateKey;
            } else if (requestedSecretKey != null) {
                onionSecretKey = requestedSecretKey;
            }
            reconnectAttempts = 0;
            if (!isInboundListenerActive()) {
                // Accept may have failed before ADD_ONION returned, when
                // listenerFailed could not yet know the published address.
                // Repair the mapped port rather than issue a duplicate ADD.
                listenerFailed(publicationListener);
                releaseWakeLock();
                return;
            }
            lastError = null;
            updateNotification("Online · " + shortOnion(onionAddress));
            publishStatus();
            releaseWakeLock();
        }
    }

    private static String firstNonEmpty(String... values) {
        for (String v : values) {
            if (v != null && !v.isEmpty()) return v;
        }
        return null;
    }

    // ── Inbound listener ────────────────────────────────────────

    private synchronized void openLocalListener() throws IOException {
        if (serverSocket != null && !serverSocket.isClosed() && listenerLoopRunning.get())
            return;
        if (shuttingDown || !bootstrapped) throw new IOException("Tor listener unavailable");
        closeServerSocket();
        installLocalListener(0);
    }

    // Caller holds the service monitor. Preserve the published port on repair;
    // ADD_ONION already maps the stable onion to this loopback endpoint.
    private void installLocalListener(int port) throws IOException {
        final ServerSocket active = TorLocalListener.bind(port);
        ServerSocket previous = serverSocket;
        serverSocket = active;
        localServicePort = active.getLocalPort();
        listenerLoopRunning.set(true);
        try {
            workers.execute(() -> acceptLoop(active));
        } catch (RejectedExecutionException stopped) {
            listenerLoopRunning.set(false);
            serverSocket = previous;
            try { active.close(); } catch (IOException ignored) { }
            throw new IOException("Tor listener worker unavailable", stopped);
        }
    }

    private synchronized void listenerFailed(ServerSocket failed) {
        if (serverSocket != failed || shuttingDown) return;
        listenerLoopRunning.set(false);
        outboundSockets.invalidate();
        closeAckSockets();
        try { failed.close(); } catch (IOException ignored) { }
        if (running && bootstrapped && onionAddress != null && localServicePort > 0) {
            lastError = LISTENER_RECOVERY_ERROR;
            // Keep failed socket as the generation token until replacement.
            reconnectHandler.postDelayed(() -> restoreLocalListener(failed, 1),
                    TorReconnectPolicy.delayMs(1));
        }
        publishStatus();
    }

    private synchronized void restoreLocalListener(ServerSocket failed, int attempt) {
        if (serverSocket != failed || shuttingDown || !running || !bootstrapped ||
                onionAddress == null || !LISTENER_RECOVERY_ERROR.equals(lastError)) return;
        try {
            installLocalListener(localServicePort);
            lastError = null;
            publishStatus();
        } catch (IOException | RuntimeException failure) {
            long delay = TorReconnectPolicy.delayMs(attempt + 1);
            if (delay < 0) {
                // Escalate to existing identity-preserving daemon recovery.
                scheduleTorRecovery("Tor local listener recovery exhausted");
            } else {
                reconnectHandler.postDelayed(() -> restoreLocalListener(failed, attempt + 1), delay);
            }
        }
    }

    /** Local liveness only, not proof that a remote peer can reach the onion. */
    public boolean isInboundListenerActive() {
        ServerSocket active = serverSocket;
        return running && bootstrapped && !shuttingDown && listenerLoopRunning.get()
                && active != null && active.isBound() && !active.isClosed();
    }

    private synchronized void closeServerSocket() {
        listenerLoopRunning.set(false);
        outboundSockets.invalidate();
        closeAckSockets();
        try {
            if (serverSocket != null) serverSocket.close();
        } catch (IOException ignored) {
            // nothing to do
        }
        serverSocket = null;
    }

    private void acceptLoop(ServerSocket active) {
        while (listenerLoopRunning.get() && serverSocket == active && !active.isClosed()) {
            try {
                final Socket client = active.accept();
                try { client.setSoTimeout(120_000); }
                catch (IOException failure) {
                    Socks5Client.closeQuietly(client);
                    continue;
                }
                if (shuttingDown || serverSocket != active || !listenerLoopRunning.get() ||
                        !inboundSlots.tryAcquire()) {
                    // No durable write, therefore no delivery ACK: the
                    // sending peer must retry when capacity is available.
                    Socks5Client.closeQuietly(client);
                    continue;
                }
                inboundClients.add(client);
                try {
                    workers.execute(() -> {
                        try {
                            handleInbound(client);
                        } finally {
                            inboundClients.remove(client);
                            inboundSlots.release();
                        }
                    });
                } catch (RejectedExecutionException rejected) {
                    inboundClients.remove(client);
                    inboundSlots.release();
                    Socks5Client.closeQuietly(client);
                    Log.w(TAG, "Inbound worker unavailable, sender will retry", rejected);
                }
            } catch (IOException e) {
                if (listenerLoopRunning.get() && serverSocket == active)
                    Log.w(TAG, "Tor local accept failed; recovering listener");
                // A persistent IOException must not spin the worker.
                break;
            }
        }
        listenerFailed(active);
    }

    private void handleInbound(Socket client) {
        try {
            String frame = Socks5Client.readFrame(client);
            // Persist sealed bytes BEFORE acknowledging the socket. Frames survive
            // WebView suspension, process restarts and a detached JS listener.
            NativeInboundQueue.store(getApplicationContext(), frame);
            Socks5Client.ack(client);
            Listener l = listener;
            if (l != null) {
                try {
                    l.onFrame(frame);
                } catch (Exception e) {
                    Log.w(TAG, "WebView unavailable; sealed frame retained for replay", e);
                }
            }
        } catch (IOException e) {
            Log.w(TAG, "inbound frame rejected: " + e.getMessage());
        } finally {
            Socks5Client.closeQuietly(client);
        }
    }

    // ── Outbound ────────────────────────────────────────────────

    /**
     * Immediate delivery attempt. `onion` is "<host>.onion" or
     * "<host>.onion:<port>".
     */
    public int committedAckCount() throws IOException {
        NativeAckQueue queue = ackQueue;
        if (shuttingDown || queue == null) throw new IOException("ACK service count unavailable");
        return queue.outstandingCount();
    }

    public boolean queueCommittedAck(String peer, String frame) {
        String owner = onionAddress;
        if (shuttingDown || !NativeAckQueue.validRoute(owner, peer) || frame == null
                || frame.length() > NativeAckQueue.MAX_FRAME_CHARS) return false;
        try {
            org.json.JSONObject outer = new org.json.JSONObject(frame);
            // The bridge accepts only the existing encrypted wire shape, not
            // plaintext. The trusted JS caller generates and signs ACKs after commit.
            if (outer.length() != 8 || outer.getInt("v") != 2
                    || !owner.equals(outer.getString("from")) || !peer.equals(outer.getString("to"))
                    || outer.getLong("ts") <= 0
                    || !outer.getString("epk").matches("[A-Za-z0-9+/]{43}=")
                    || !outer.getString("n").matches("[A-Za-z0-9+/]{32}")
                    || !outer.getString("sig").matches("[A-Za-z0-9+/]{86}==")
                    || !outer.getString("c").matches("[A-Za-z0-9+/]+={0,2}")) return false;
            NativeAckQueue queue = ackQueue;
            return queue != null && !shuttingDown && queue.offer(owner, peer, frame, System.currentTimeMillis());
        } catch (org.json.JSONException failure) {
            return false;
        }
    }

    private void closeAckSockets() {
        synchronized (ackSocketLock) {
            for (Socket socket : ackSockets) Socks5Client.closeQuietly(socket);
            ackSockets.clear();
        }
    }

    private void retryCommittedAck() {
        if (!networkReady()) return;
        final long generation = networkEpoch();
        NativeAckQueue queue = ackQueue;
        if (queue == null) return;
        NativeAckQueue.Entry entry = queue.take(onionAddress, System.currentTimeMillis());
        if (entry == null) return;
        boolean accepted = false;
        boolean admitted = false;
        Socket socket = new Socket();
        try {
            synchronized (ackSocketLock) {
                if (!networkReady() || !outboundSockets.current(generation)
                        || !entry.owner.equals(onionAddress)) return;
                ackSockets.add(socket);
            }
            // The local listener can be replaced after reserving the ACK.
            // Do not spend its retry budget unless a socket attempt begins.
            if (!networkReady() || !outboundSockets.current(generation) ||
                    !entry.owner.equals(onionAddress)) return;
            admitted = true;
            accepted = Socks5Client.sendFrame(socket, socksPort, entry.peer, VIRTUAL_PORT,
                    entry.frame, 20_000);
        } catch (RuntimeException failure) {
            Log.w(TAG, "Committed ACK retry failed");
        } finally {
            Socks5Client.closeQuietly(socket);
            synchronized (ackSocketLock) {
                ackSockets.remove(socket);
            }
            final long now = System.currentTimeMillis();
            if (admitted) {
                queue.finish(entry, accepted && outboundSockets.current(generation) && networkReady(), now);
            } else {
                queue.deferBeforeSend(entry, now);
            }
        }
    }

    public long networkEpoch() { return outboundSockets.generation(); }

    /** Distinguish both socket invalidation and a new service instance even
     * if the published onion address and ports remain identical. */
    public String networkSession() { return networkSession(networkEpoch()); }

    /** Token for the exact captured generation, not a later volatile read. */
    public String networkSession(long generation) { return networkInstance + ":" + generation; }

    private boolean networkReady() {
        return isInboundListenerActive() && onionAddress != null
                && socksPort > 0 && socksPort <= 65535
                && (lastError == null || lastError.isEmpty());
    }

    private static String peerHost(String route) {
        if (route == null) return null;
        String suffix = ":" + VIRTUAL_PORT;
        String host = route.endsWith(suffix) ? route.substring(0, route.length() - suffix.length()) : route;
        return host.matches("[a-z2-7]{56}\\.onion") ? host : null;
    }

    public boolean sendNow(String onion, String frame) {
        return sendNow(onion, frame, networkEpoch());
    }

    public boolean sendNow(String onion, String frame, long generation) {
        return Boolean.TRUE.equals(sendNowObserved(onion, frame, generation));
    }

    /** Null is local admission/revocation, not evidence of a remote failure.
     * Existing boolean callers (including durable ACK maintenance) retain
     * their original semantics; the bridge can distinguish these outcomes. */
    public Boolean sendNowObserved(String onion, String frame, long generation) {
        String host = peerHost(onion);
        if (host == null || frame == null || frame.isEmpty()) return null;
        Socket socket = outboundSockets.acquire(generation, this::networkReady);
        if (socket == null) return null;
        try {
            boolean accepted = Socks5Client.sendFrame(socket, socksPort, host, VIRTUAL_PORT, frame, DIAL_TIMEOUT_MS);
            return outboundSockets.current(generation) && networkReady() ? Boolean.valueOf(accepted) : null;
        } finally { outboundSockets.release(socket); }
    }

    public boolean probe(String onion) {
        return probe(onion, networkEpoch());
    }

    public boolean probe(String onion, long generation) {
        return Boolean.TRUE.equals(probeObserved(onion, generation));
    }

    public Boolean probeObserved(String onion, long generation) {
        String host = peerHost(onion);
        if (host == null) return null;
        Socket socket = outboundSockets.acquire(generation, this::networkReady);
        if (socket == null) return null;
        try {
            boolean reachable = Socks5Client.probe(socket, socksPort, host, VIRTUAL_PORT, DIAL_TIMEOUT_MS);
            return outboundSockets.current(generation) && networkReady() ? Boolean.valueOf(reachable) : null;
        } finally { outboundSockets.release(socket); }
    }

    private void publishStatus() {
        Listener l = listener;
        if (l != null) {
            try {
                l.onStatus(this);
            } catch (Exception ignored) {
                // plugin detached
            }
        }
    }
}
