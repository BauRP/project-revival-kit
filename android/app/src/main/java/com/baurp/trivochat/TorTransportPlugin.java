package com.baurp.trivochat;

import android.content.Intent;
import android.os.Build;
import android.util.Log;

import com.baurp.trivochat.tor.TorOnionService;
import com.baurp.trivochat.tor.NativeInboundQueue;
import com.baurp.trivochat.tor.NativeAckQueue;
import com.baurp.trivochat.tor.NativeAckDisk;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Capacitor bridge for the Tor onion transport.
 * Every blocking call (dial, probe, ADD_ONION wait) runs off the UI thread.
 */
@CapacitorPlugin(name = "TorTransport")
public class TorTransportPlugin extends Plugin {

    private static final String TAG = "TorTransportPlugin";

    private final ExecutorService io = Executors.newCachedThreadPool();
    private volatile TorOnionService.Listener ownedListener;

    @Override
    public void load() {
        TorOnionService.Listener registration = new TorOnionService.Listener() {
            @Override
            public void onFrame(String frame) {
                if (ownedListener != this) return;
                JSObject evt = new JSObject();
                evt.put("frame", frame);
                evt.put("receivedAt", System.currentTimeMillis());
                notifyListeners("onionMessage", evt);
            }

            @Override
            public void onStatus(TorOnionService service) {
                if (ownedListener != this || service != TorOnionService.get()) return;
                notifyListeners("onionStatus", statusOf(service));
            }
        };
        ownedListener = registration;
        TorOnionService.setListener(registration);
    }

    private JSObject statusOf(TorOnionService s) {
        JSObject o = new JSObject();
        if (s == null) {
            o.put("running", false);
            o.put("bootstrapped", false);
            o.put("bootstrapPercent", 0);
            o.put("onion", org.json.JSONObject.NULL);
            o.put("socksPort", 0);
            o.put("servicePort", 0);
            o.put("inboundListening", false);
            o.put("lastError", "service not started");
            return o;
        }
        final String session = s.networkSession();
        o.put("networkSession", session);
        o.put("running", s.running);
        o.put("bootstrapped", s.bootstrapped);
        o.put("bootstrapPercent", s.bootstrapPercent);
        o.put("onion", s.onionAddress == null ? org.json.JSONObject.NULL : s.onionAddress);
        o.put("socksPort", s.socksPort);
        o.put("servicePort", TorOnionService.VIRTUAL_PORT);
        o.put("inboundListening", s.isInboundListenerActive());
        o.put("lastError", s.lastError);
        // A snapshot spanning a native generation change is not evidence
        // of readiness. The next normal status poll/event can recover it.
        if (s != TorOnionService.get() || !session.equals(s.networkSession())) {
            o.put("inboundListening", false);
            o.put("lastError", "Tor network session changed during status read");
        }
        return o;
    }

    /** Read a bounded batch of previously persisted sealed inbound frames. */
    @PluginMethod
    public void pendingInbound(PluginCall call) {
        final int offset = call.getInt("offset", 0);
        if (offset < 0 || offset > 4096) {
            call.reject("Invalid native inbound queue offset");
            return;
        }
        io.execute(() -> {
            try {
                com.getcapacitor.JSArray entries = new com.getcapacitor.JSArray();
                for (NativeInboundQueue.Entry entry : NativeInboundQueue.pending(getContext(), 8, offset)) {
                    JSObject item = new JSObject();
                    item.put("id", entry.id);
                    item.put("frame", entry.frame);
                    entries.put(item);
                }
                JSObject result = new JSObject();
                result.put("entries", entries);
                call.resolve(result);
            } catch (Exception error) {
                call.reject("Cannot load inbound queue", error);
            }
        });
    }

    @PluginMethod
    public void inboundCount(PluginCall call) {
        io.execute(() -> {
            try {
                JSObject result = new JSObject();
                result.put("count", NativeInboundQueue.count(getContext()));
                call.resolve(result);
            } catch (Exception error) {
                call.reject("Cannot count native sealed inbox", error);
            }
        });
    }

    @PluginMethod
    public void committedAckCount(PluginCall call) {
        io.execute(() -> {
            try {
                JSObject result = new JSObject();
                TorOnionService service = TorOnionService.get();
                int count = service == null
                        ? NativeAckQueue.storedCount(new NativeAckDisk(getContext()))
                        : service.committedAckCount();
                if (service != TorOnionService.get())
                    throw new IllegalStateException("ACK service changed during count");
                result.put("count", count);
                call.resolve(result);
            } catch (Exception error) { call.reject("Cannot count native ACK journal", error); }
        });
    }

    @PluginMethod
    public void acknowledgeInbound(PluginCall call) {
        String id = call.getString("id", "");
        io.execute(() -> {
            try {
                if (!NativeInboundQueue.acknowledge(getContext(), id)) {
                    call.reject("Inbound queue entry could not be removed");
                    return;
                }
                call.resolve();
            } catch (Exception error) {
                call.reject("Cannot acknowledge inbound entry", error);
            }
        });
    }

    /** Explicit account wipe only, never invoked on ordinary app closure. */
    @PluginMethod
    public void clearInbound(PluginCall call) {
        io.execute(() -> {
            try {
                if (TorOnionService.get() != null) throw new IllegalStateException("Stop Tor before clearing queues");
                NativeInboundQueue.clear(getContext());
                new NativeAckDisk(getContext()).clear();
                call.resolve();
            } catch (Exception error) {
                call.reject("Cannot erase native Tor inbox", error);
            }
        });
    }

    @PluginMethod
    public void start(PluginCall call) {
        String secretKey = call.getString("secretKey", null);
        Intent intent = new Intent(getContext(), TorOnionService.class);
        intent.setAction(TorOnionService.ACTION_START);
        if (secretKey != null && !secretKey.isEmpty()) {
            intent.putExtra(TorOnionService.EXTRA_SECRET_KEY, secretKey);
        }
        // A dataSync foreground service may only be started while the app is
        // visible (API 31+). The JS layer starts Tor after first paint and only
        // while the document is visible; double-check here and reject instead
        // of attempting an invalid start.
        if (getActivity() == null || getActivity().isFinishing()
                || !getActivity().getLifecycle().getCurrentState()
                        .isAtLeast(androidx.lifecycle.Lifecycle.State.STARTED)) {
            call.reject("FOREGROUND_REQUIRED", "Tor can only be started while the app is open");
            return;
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                getContext().startForegroundService(intent);
            } else {
                getContext().startService(intent);
            }
        } catch (Throwable startFailure) {
            // ForegroundServiceStartNotAllowedException (API 31+) or a
            // SecurityException for a missing FGS type permission. A background
            // service would be killed within a minute on API 26+, so do not
            // pretend — report the rejection so the UI can offer a retry.
            Log.e(TAG, "Unable to start Tor foreground service", startFailure);
            call.reject("FOREGROUND_START_REJECTED",
                    startFailure.getClass().getSimpleName() + ": " + startFailure.getMessage());
            return;
        }


        io.execute(() -> {
            // Wait (bounded) for tor to bootstrap and publish the onion service.
            long deadline = android.os.SystemClock.elapsedRealtime() + 180_000L;
            TorOnionService svc = TorOnionService.get();
            boolean observedService = svc != null;
            while (android.os.SystemClock.elapsedRealtime() < deadline) {
                svc = TorOnionService.get();
                // Once a service has appeared and stopped, do not leave
                // the UI waiting for the full three-minute startup timeout.
                if (svc == null && observedService) break;
                if (svc != null) observedService = true;
                if (svc != null && svc.onionAddress != null && svc.isInboundListenerActive()) break;
                try {
                    Thread.sleep(500);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            JSObject res = statusOf(svc);
            res.put("secretKey", svc == null ? null : svc.onionSecretKey);
            call.resolve(res);
        });
    }

    /**
     * Confirm Service.onDestroy has completed before reporting success.
     * Deleting identity keys immediately after an unconfirmed stop is unsafe.
     * Never start a new service just to stop an existing one.
     */
    @PluginMethod
    public void stop(PluginCall call) {
        io.execute(() -> {
            try {
                getContext().stopService(new Intent(getContext(), TorOnionService.class));
                long deadline = android.os.SystemClock.elapsedRealtime() + 15_000L;
                while (TorOnionService.get() != null
                        && android.os.SystemClock.elapsedRealtime() < deadline) {
                    Thread.sleep(50L);
                }
                if (TorOnionService.get() != null)
                    call.reject("Tor shutdown not confirmed before timeout");
                else call.resolve();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                call.reject("Tor stop interrupted before shutdown");
            } catch (Throwable stopFailure) {
                call.reject("Unable to stop Tor foreground service",
                        String.valueOf(stopFailure.getMessage()));
            }
        });
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        call.resolve(statusOf(TorOnionService.get()));
    }

    @PluginMethod
    public void send(PluginCall call) {
        final String id = call.getString("id", "");
        final String onion = call.getString("onion", "");
        final String frame = call.getString("frame", "");
        final String expectedSession = call.getString("networkSession", null);
        if (onion == null || onion.isEmpty() || frame == null || frame.isEmpty()) {
            call.reject("onion and frame are required");
            return;
        }
        // Do not run a queued call against a replacement service/identity.
        final TorOnionService svc = TorOnionService.get();
        final long generation = svc == null ? -1 : svc.networkEpoch();
        final String session = svc == null ? null : svc.networkSession(generation);
        io.execute(() -> {
            JSObject res = new JSObject();
            if (svc == null || svc != TorOnionService.get()) {
                res.put("delivered", false);
                res.put("reason", "transport not started");
                call.resolve(res);
                return;
            }
            res.put("networkSession", session);
            if (!session.equals(svc.networkSession()) ||
                    (expectedSession != null && !expectedSession.equals(session))) {
                res.put("delivered", false);
                res.put("reason", "network session changed");
                call.resolve(res);
                return;
            }
            Boolean observed = svc.sendNowObserved(onion, frame, generation);
            boolean current = svc == TorOnionService.get() && session.equals(svc.networkSession());
            res.put("delivered", Boolean.TRUE.equals(observed) && current);
            if (!current) res.put("reason", "network session changed");
            else if (observed == null) res.put("reason", "local socket unavailable");
            else if (!observed) res.put("reason", svc.bootstrapped ? "peer offline" : "tor not bootstrapped");
            call.resolve(res);
        });
    }

    /** Accepted into the service retry queue, NOT delivery to the peer. */
    @PluginMethod
    public void queueCommittedAck(PluginCall call) {
        final String peer = call.getString("peer", ""), frame = call.getString("frame", "");
        // Capture the service before scheduling; a delayed request must not
        // enter a replacement service after logout or identity transfer.
        final TorOnionService service = TorOnionService.get();
        io.execute(() -> {
            JSObject result = new JSObject();
            result.put("accepted", service != null && service == TorOnionService.get()
                    && service.queueCommittedAck(peer, frame));
            call.resolve(result);
        });
    }

    @PluginMethod
    public void probe(PluginCall call) {
        final String onion = call.getString("onion", "");
        final String expectedSession = call.getString("networkSession", null);
        final TorOnionService svc = TorOnionService.get();
        final long generation = svc == null ? -1 : svc.networkEpoch();
        final String session = svc == null ? null : svc.networkSession(generation);
        io.execute(() -> {
            long started = android.os.SystemClock.elapsedRealtime();
            JSObject res = new JSObject();
            if (session != null) res.put("networkSession", session);
            boolean admitted = svc != null && svc == TorOnionService.get() &&
                    session.equals(svc.networkSession()) &&
                    (expectedSession == null || expectedSession.equals(session));
            Boolean observed = admitted && onion != null ? svc.probeObserved(onion, generation) : null;
            boolean current = admitted && svc == TorOnionService.get() && session.equals(svc.networkSession());
            res.put("reachable", Boolean.TRUE.equals(observed) && current);
            if (svc == null) res.put("reason", "transport not started");
            else if (!current) res.put("reason", "network session changed");
            else if (observed == null) res.put("reason", "local socket unavailable");
            else if (!observed && !svc.bootstrapped) res.put("reason", "tor not bootstrapped");
            res.put("rttMs", android.os.SystemClock.elapsedRealtime() - started);
            call.resolve(res);
        });
    }

    @Override
    protected void handleOnDestroy() {
        TorOnionService.Listener registration = ownedListener;
        ownedListener = null;
        if (registration != null) TorOnionService.clearListener(registration);
        io.shutdownNow();
        super.handleOnDestroy();
    }
}
