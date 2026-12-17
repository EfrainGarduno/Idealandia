package mx.com.idealandia.app.gateway;

import android.content.Context;
import android.database.sqlite.SQLiteException;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.PowerManager;
import android.util.Log;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;

public class GatewayDispatchCoordinator {

    private static final String TAG = "GWCoordinator";

    public static final String STATE_DISABLED = "DISABLED";
    public static final String STATE_STARTING = "STARTING";
    public static final String STATE_RUNNING = "RUNNING";
    public static final String STATE_IDLE = "IDLE";
    public static final String STATE_WAITING_NETWORK = "WAITING_NETWORK";
    public static final String STATE_SIM_INVALID = "SIM_INVALID";
    public static final String STATE_ERROR = "ERROR";
    public static final String STATE_STOPPING = "STOPPING";

    public static final long HEARTBEAT_INTERVAL_MS = 45000L;
    public static final long WAKE_LOCK_TIMEOUT_MS = 150000L;
    public static final long D1_TIMEOUT_MS = 110000L;
    public static final long D1_PREPARING_TIMEOUT_MS = 15000L;
    public static final long D1_POLL_MS = 2000L;
    public static final long D2_NON_RESOLUTIVE_DEAD_MS = 150000L;
    public static final long CLOSE_WAIT_TIMEOUT_MS = 10000L;

    private static final Set<String> TERMINAL_DISPATCH_STATES = new HashSet<>();
    private static final Set<String> RESOLUTIVE_D2_CODES = new HashSet<>();

    static {
        TERMINAL_DISPATCH_STATES.add("SENT_OK");
        TERMINAL_DISPATCH_STATES.add("DELIVERED_OK");
        TERMINAL_DISPATCH_STATES.add("DELIVERY_FAILED");
        TERMINAL_DISPATCH_STATES.add("UNCERTAIN_DISPATCH");
        TERMINAL_DISPATCH_STATES.add("PRE_SEND_ERROR");
        RESOLUTIVE_D2_CODES.add("INVALID_RESULT_TRANSITION");
        RESOLUTIVE_D2_CODES.add("DISPATCH_AUTH_ALREADY_COMPLETED");
        RESOLUTIVE_D2_CODES.add("SMS_NOT_ASSIGNED_TO_DEVICE");
        RESOLUTIVE_D2_CODES.add("SMS_MESSAGE_NOT_FOUND");
        RESOLUTIVE_D2_CODES.add("DEVICE_NOT_FOUND");
        RESOLUTIVE_D2_CODES.add("GATEWAY_REVOKED");
    }

    public interface EngineFactory {
        SequentialDispatchEngine create();
    }

    public interface DispatchStatusReader {
        GatewayLocalDb.DispatchRecord findLatestDispatch();

        GatewayLocalDb.DispatchRecord findDispatchByUuid(String mensajeUuid);

        List<GatewayLocalDb.OutboxRecord> findOutboxForMessage(String mensajeUuid);

        int updateDispatchStateIfInStates(String mensajeUuid, String newState, String errorCodigo,
                                          String errorDetalle, long nowMs, String... allowedStates);

        boolean enqueueDispatchReport(String mensajeUuid, String leaseToken, JSONObject payload,
                                      String estadoResultado, long nowMs);
    }

    public interface HeartbeatSender {
        GatewayApiClient.ApiResult send(JSONObject simJson, JSONObject flags);
    }

    public static class Snapshot {
        public boolean enabled;
        public String state = STATE_DISABLED;
        public long lastHeartbeatAtMs;
        public long lastCycleAtMs;
        public String lastOutcomeCode = "";
        public String lastErrorCode = "";
        public String lastErrorMessage = "";
        public String blockedReason = "";
        public String bootResultCode = "";
        public long lastBootAtMs;
    }

    public static class IterationResult {
        public final boolean ok;
        public final String code;
        public final String message;
        public final String state;
        public final long sleepMs;
        public final String blockedReason;

        public IterationResult(boolean ok, String code, String message, String state, long sleepMs, String blockedReason) {
            this.ok = ok;
            this.code = code != null ? code : "";
            this.message = message != null ? message : "";
            this.state = state != null ? state : STATE_IDLE;
            this.sleepMs = Math.max(0L, sleepMs);
            this.blockedReason = blockedReason != null ? blockedReason : "";
        }
    }

    public static class HeartbeatResult {
        public final boolean ok;
        public final String code;
        public final String message;

        public HeartbeatResult(boolean ok, String code, String message) {
            this.ok = ok;
            this.code = code != null ? code : "";
            this.message = message != null ? message : "";
        }
    }

    private static class D2Evaluation {
        final boolean blocked;
        final String reason;
        final String code;

        D2Evaluation(boolean blocked, String reason, String code) {
            this.blocked = blocked;
            this.reason = reason != null ? reason : "";
            this.code = code != null ? code : "";
        }
    }

    public static class D1RecoveryResult {
        public final String outcome;
        public final String state;
        public final boolean transitioned;
        public final boolean reportEnqueued;
        public final boolean hasLease;
        public final boolean stale;

        public D1RecoveryResult(String outcome, String state, boolean transitioned,
                                boolean reportEnqueued, boolean hasLease, boolean stale) {
            this.outcome = outcome != null ? outcome : "";
            this.state = state != null ? state : "";
            this.transitioned = transitioned;
            this.reportEnqueued = reportEnqueued;
            this.hasLease = hasLease;
            this.stale = stale;
        }
    }

    private static class ProductionReader implements DispatchStatusReader {
        private final GatewayLocalDb localDb;

        ProductionReader(GatewayLocalDb localDb) {
            this.localDb = localDb;
        }

        @Override
        public GatewayLocalDb.DispatchRecord findLatestDispatch() {
            return localDb != null ? localDb.findLatestDispatchRecord() : null;
        }

        @Override
        public GatewayLocalDb.DispatchRecord findDispatchByUuid(String mensajeUuid) {
            return localDb != null ? localDb.findDispatchByUuid(mensajeUuid) : null;
        }

        @Override
        public List<GatewayLocalDb.OutboxRecord> findOutboxForMessage(String mensajeUuid) {
            if (localDb == null) {
                // Nunca devolver una lista vacia como si la lectura hubiera tenido exito:
                // evaluateD2Block debe bloquear ante la imposibilidad de verificar.
                throw new IllegalStateException("GatewayLocalDb no disponible para verificar Outbox");
            }
            return localDb.findOutboxRecordsForMessage(mensajeUuid);
        }

        @Override
        public int updateDispatchStateIfInStates(String mensajeUuid, String newState, String errorCodigo,
                                                 String errorDetalle, long nowMs, String... allowedStates) {
            return localDb != null
                    ? localDb.updateStateIfInStates(mensajeUuid, newState, null, errorCodigo, errorDetalle, nowMs, allowedStates)
                    : 0;
        }

        @Override
        public boolean enqueueDispatchReport(String mensajeUuid, String leaseToken, JSONObject payload,
                                             String estadoResultado, long nowMs) {
            return localDb != null
                    && localDb.enqueueReport(mensajeUuid, leaseToken, payload, estadoResultado, nowMs, nowMs);
        }
    }

    private static volatile GatewayDispatchCoordinator instance;

    private final Context appContext;
    private final GatewayConfigStore configStore;
    private final EngineFactory engineFactory;
    private final DispatchStatusReader statusReader;
    private final HeartbeatSender heartbeatSender;
    private final SequentialDispatchEngine.SimProvider simProvider;

    private SequentialDispatchEngine engine;
    private volatile boolean runningLoop;
    private Thread loopThread;
    private Thread heartbeatThread;

    private final AtomicBoolean cycleInProgress = new AtomicBoolean(false);
    private final AtomicBoolean heartbeatInProgress = new AtomicBoolean(false);

    // Instancia SQLite SHARED creada por el ctor publico: este coordinador es su
    // unico propietario y solo el puede cerrarla (ver close()). En el ctor
    // package-private de tests es null y no se cierra ninguna BD ajena.
    private final GatewayLocalDb ownedLocalDb;
    private final Object lifecycleLock = new Object();
    private boolean lifecycleClosed;
    private final AtomicBoolean closeCompleted = new AtomicBoolean(false);
    private int inFlightOperations;

    private volatile String currentState = STATE_DISABLED;
    private volatile long lastHeartbeatAtMs;
    private volatile long lastCycleAtMs;
    private volatile String lastOutcomeCode = "";
    private volatile String lastErrorCode = "";
    private volatile String lastErrorMessage = "";
    private volatile String blockedReason = "";
    private volatile String bootResultCode = "";
    private volatile long lastBootAtMs;

    private int networkBackoffAttempt;
    private int errorBackoffAttempt;
    private int simInvalidAttempt;
    private boolean wasWaitingNetwork;

    public static GatewayDispatchCoordinator getInstance(Context context) {
        GatewayDispatchCoordinator local = instance;
        if (local == null) {
            synchronized (GatewayDispatchCoordinator.class) {
                local = instance;
                if (local == null) {
                    local = new GatewayDispatchCoordinator(context);
                    instance = local;
                }
            }
        }
        return local;
    }

    public GatewayDispatchCoordinator(Context context) {
        this.appContext = context != null ? context.getApplicationContext() : null;
        this.configStore = this.appContext != null ? new GatewayConfigStore(this.appContext) : null;
        final GatewayLocalDb localDb = this.appContext != null ? new GatewayLocalDb(this.appContext) : null;
        this.ownedLocalDb = localDb;
        final GatewayConfigStore store = this.configStore;
        final Context ctx = this.appContext;
        this.engineFactory = () -> {
            GatewayApiClient apiClient = new GatewayApiClient(store);
            return new SequentialDispatchEngine(
                    store,
                    apiClient,
                    localDb,
                    localDb,
                    () -> SimValidator.inspectFromSystem(ctx),
                    new AndroidSmsTransport(ctx, localDb)
            );
        };
        this.statusReader = new ProductionReader(localDb);
        this.heartbeatSender = (simJson, flags) -> new GatewayApiClient(store).heartbeat(simJson, flags);
        this.simProvider = () -> ctx != null ? SimValidator.inspectFromSystem(ctx) : new ArrayList<>();
        restorePersistedDiagnostics();
    }

    GatewayDispatchCoordinator(
            Context appContext,
            GatewayConfigStore configStore,
            EngineFactory engineFactory,
            DispatchStatusReader statusReader,
            HeartbeatSender heartbeatSender,
            SequentialDispatchEngine.SimProvider simProvider
    ) {
        this.appContext = appContext;
        this.configStore = configStore;
        this.engineFactory = engineFactory;
        this.statusReader = statusReader;
        this.heartbeatSender = heartbeatSender;
        this.simProvider = simProvider;
        this.ownedLocalDb = null;
        restorePersistedDiagnostics();
    }

    static synchronized void resetInstanceForTests() {
        instance = null;
    }

    private boolean enterOperation() {
        synchronized (lifecycleLock) {
            if (lifecycleClosed || closeCompleted.get()) return false;
            inFlightOperations++;
            return true;
        }
    }

    private void exitOperation() {
        synchronized (lifecycleLock) {
            if (inFlightOperations > 0) inFlightOperations--;
            lifecycleLock.notifyAll();
        }
    }

    private boolean isLifecycleClosed() {
        synchronized (lifecycleLock) {
            return lifecycleClosed || closeCompleted.get();
        }
    }

    /**
     * Cierre ordenado de este coordinador, unico propietario de la instancia SQLite
     * compartida: detiene el loop autonomo, rechaza operaciones nuevas y espera a
     * que las operaciones en curso terminen (plazo acotado) antes de cerrar la BD.
     * Si el plazo vence, aborta sin cerrar nada y devuelve false. Tras un cierre
     * completo, getInstance() crea una instancia nueva sobre los datos persistidos.
     * Idempotente.
     */
    public boolean close() {
        if (closeCompleted.get()) return true;
        stopAutonomousLoopInstance();
        synchronized (lifecycleLock) {
            if (closeCompleted.get()) return true;
            lifecycleClosed = true;
            long deadline = System.currentTimeMillis() + CLOSE_WAIT_TIMEOUT_MS;
            while (inFlightOperations > 0) {
                long remaining = deadline - System.currentTimeMillis();
                if (remaining <= 0) {
                    lifecycleClosed = false;
                    lifecycleLock.notifyAll();
                    Log.w(TAG, "gw_coordinator_close aborted=inflight_timeout");
                    return false;
                }
                try {
                    lifecycleLock.wait(Math.min(remaining, 50L));
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    lifecycleClosed = false;
                    lifecycleLock.notifyAll();
                    return false;
                }
            }
            closeCompleted.set(true);
        }
        synchronized (GatewayDispatchCoordinator.class) {
            if (instance == this) instance = null;
        }
        engine = null;
        if (ownedLocalDb != null) {
            try {
                ownedLocalDb.close();
            } catch (RuntimeException ignored) {
            }
        }
        return true;
    }

    public synchronized SequentialDispatchEngine ensureDispatchEngine() {
        if (isLifecycleClosed()) return engine;
        if (engine == null) {
            engine = engineFactory.create();
        }
        return engine;
    }

    public boolean isAutonomousLoopRunning() {
        return runningLoop;
    }

    public Snapshot getSnapshot() {
        Snapshot snapshot = new Snapshot();
        boolean persistedEnabled = false;
        try {
            if (configStore != null) {
                persistedEnabled = configStore.isGatewayServiceEnabled();
            }
        } catch (RuntimeException ignored) {
        }
        snapshot.enabled = persistedEnabled || runningLoop;
        snapshot.state = currentState != null ? currentState : STATE_DISABLED;
        snapshot.lastHeartbeatAtMs = lastHeartbeatAtMs;
        snapshot.lastCycleAtMs = lastCycleAtMs;
        snapshot.lastOutcomeCode = lastOutcomeCode != null ? lastOutcomeCode : "";
        snapshot.lastErrorCode = lastErrorCode != null ? lastErrorCode : "";
        snapshot.lastErrorMessage = lastErrorMessage != null ? lastErrorMessage : "";
        snapshot.blockedReason = blockedReason != null ? blockedReason : "";
        snapshot.bootResultCode = bootResultCode != null ? bootResultCode : "";
        snapshot.lastBootAtMs = lastBootAtMs;
        if (!snapshot.enabled && !runningLoop) {
            snapshot.state = STATE_DISABLED;
        }
        return snapshot;
    }

    public synchronized Snapshot startAutonomousService() {
        if (configStore == null || !configStore.hasCredentials()) {
            currentState = STATE_ERROR;
            lastErrorCode = "NO_GATEWAY_CONFIG";
            lastErrorMessage = sanitize("Dispositivo sin credenciales gateway.");
            persistDiagnostics();
            Snapshot snapshot = getSnapshot();
            snapshot.enabled = false;
            snapshot.state = STATE_ERROR;
            return snapshot;
        }
        try {
            configStore.setGatewayServiceEnabled(true);
        } catch (Exception e) {
            currentState = STATE_ERROR;
            lastErrorCode = "CONFIG_PERSIST_FAILED";
            lastErrorMessage = sanitize(e.getMessage());
            persistDiagnostics();
            Snapshot snapshot = getSnapshot();
            snapshot.enabled = false;
            snapshot.state = STATE_ERROR;
            return snapshot;
        }
        if (runningLoop) {
            currentState = currentState != null && !STATE_DISABLED.equals(currentState) ? currentState : STATE_RUNNING;
            persistDiagnostics();
            return getSnapshot();
        }
        runningLoop = true;
        currentState = STATE_STARTING;
        lastErrorCode = "";
        lastErrorMessage = "";
        blockedReason = "";
        persistDiagnostics();
        heartbeatThread = new Thread(this::heartbeatLoop, "gateway-heartbeat-loop");
        heartbeatThread.setDaemon(true);
        heartbeatThread.start();
        loopThread = new Thread(this::autonomousLoop, "gateway-autonomous-loop");
        loopThread.setDaemon(true);
        loopThread.start();
        return getSnapshot();
    }

    public synchronized Snapshot stopAutonomousService() {
        return stopAutonomousLoopInternal(true);
    }

    public synchronized Snapshot stopAutonomousLoopInstance() {
        return stopAutonomousLoopInternal(false);
    }

    private Snapshot stopAutonomousLoopInternal(boolean explicitUserDisable) {
        boolean wasRunning = runningLoop;
        runningLoop = false;
        currentState = STATE_STOPPING;
        persistDiagnostics();
        Thread loop = loopThread;
        Thread heartbeat = heartbeatThread;
        loopThread = null;
        heartbeatThread = null;
        if (loop != null) {
            loop.interrupt();
        }
        if (heartbeat != null) {
            heartbeat.interrupt();
        }
        if (explicitUserDisable) {
            try {
                if (configStore != null) {
                    configStore.setGatewayServiceEnabled(false);
                }
            } catch (Exception ignored) {
            }
        }
        currentState = STATE_DISABLED;
        blockedReason = "";
        persistDiagnostics();
        Snapshot snapshot = getSnapshot();
        if (explicitUserDisable) {
            snapshot.enabled = false;
        }
        snapshot.state = STATE_DISABLED;
        if (!wasRunning && snapshot.lastOutcomeCode == null) {
            snapshot.lastOutcomeCode = "";
        }
        return snapshot;
    }

    public IterationResult runAutonomousIteration() {
        if (configStore == null || !configStore.isGatewayServiceEnabled()) {
            currentState = STATE_DISABLED;
            return new IterationResult(false, "SERVICE_DISABLED", "Servicio autónomo desactivado.", STATE_DISABLED, 20000L, "");
        }
        return runCycleInternal();
    }

    public IterationResult runManualCycle() {
        return runCycleInternal();
    }

    public HeartbeatResult sendHeartbeatOnce() {
        if (!enterOperation()) {
            return new HeartbeatResult(false, "COORDINATOR_CLOSED",
                    "Coordinador cerrado; heartbeat rechazado.");
        }
        try {
            return sendHeartbeatOnceBody();
        } finally {
            exitOperation();
        }
    }

    private HeartbeatResult sendHeartbeatOnceBody() {
        if (!heartbeatInProgress.compareAndSet(false, true)) {
            return new HeartbeatResult(false, "HEARTBEAT_IN_FLIGHT", "Ya hay un heartbeat en curso.");
        }
        try {
            if (configStore == null || !configStore.hasCredentials()) {
                lastErrorCode = "NO_GATEWAY_CONFIG";
                lastErrorMessage = sanitize("Dispositivo sin credenciales gateway.");
                persistDiagnostics();
                return new HeartbeatResult(false, lastErrorCode, lastErrorMessage);
            }
            if (heartbeatSender == null) {
                lastErrorCode = "HEARTBEAT_UNAVAILABLE";
                lastErrorMessage = sanitize("Cliente heartbeat no disponible.");
                persistDiagnostics();
                return new HeartbeatResult(false, lastErrorCode, lastErrorMessage);
            }
            JSONObject flags = new JSONObject();
            try {
                flags.put("autonomous_enabled", configStore.isGatewayServiceEnabled());
                flags.put("service_state", currentState);
            } catch (Exception ignored) {
            }
            GatewayApiClient.ApiResult res = heartbeatSender.send(buildHeartbeatSimJson(), flags);
            if (res != null && res.ok) {
                lastHeartbeatAtMs = System.currentTimeMillis();
                lastOutcomeCode = "HEARTBEAT_OK";
                lastErrorCode = "";
                lastErrorMessage = "";
                persistDiagnostics();
                return new HeartbeatResult(true, "HEARTBEAT_OK", "Heartbeat registrado.");
            }
            String code = res != null && res.code != null && !res.code.isEmpty() ? res.code : "HEARTBEAT_FAILED";
            String message = res != null && res.message != null ? res.message : "Error de heartbeat.";
            lastErrorCode = code;
            lastErrorMessage = sanitize(message);
            persistDiagnostics();
            return new HeartbeatResult(false, code, lastErrorMessage);
        } catch (Exception e) {
            lastErrorCode = "HEARTBEAT_FAILED";
            lastErrorMessage = sanitize(e.getMessage());
            persistDiagnostics();
            return new HeartbeatResult(false, lastErrorCode, lastErrorMessage);
        } finally {
            heartbeatInProgress.set(false);
        }
    }

    public int flushOutboxOnly() {
        if (!enterOperation()) {
            return SequentialDispatchEngine.FLUSH_OUTBOX_READ_ERROR;
        }
        try {
            return flushOutboxOnlyBody();
        } finally {
            exitOperation();
        }
    }

    private int flushOutboxOnlyBody() {
        try {
            SequentialDispatchEngine currentEngine = ensureDispatchEngine();
            if (currentEngine == null) {
                lastErrorCode = "OUTBOX_READ_ERROR";
                lastErrorMessage = sanitize("Motor de despacho no disponible para drenar/verificar el Outbox.");
                persistDiagnostics();
                Log.w(TAG, "gw_outbox_flush_only phase=engine error=OUTBOX_READ_ERROR result=FLUSH_OUTBOX_READ_ERROR");
                return SequentialDispatchEngine.FLUSH_OUTBOX_READ_ERROR;
            }
            int result = currentEngine.flushOutbox(System.currentTimeMillis());
            if (result == SequentialDispatchEngine.FLUSH_OUTBOX_READ_ERROR) {
                String engineCode = currentEngine.getLastOutboxReadErrorCode();
                String engineDetail = currentEngine.getLastOutboxReadErrorDetail();
                lastErrorCode = engineCode != null && !engineCode.isEmpty() ? engineCode : "OUTBOX_READ_ERROR";
                lastErrorMessage = sanitize(engineDetail != null && !engineDetail.isEmpty()
                        ? engineDetail : "No se pudo verificar el Outbox.");
                persistDiagnostics();
                Log.w(TAG, "gw_outbox_flush_only phase=flushOutbox error=" + lastErrorCode
                        + " result=FLUSH_OUTBOX_READ_ERROR");
            }
            return result;
        } catch (Exception e) {
            lastErrorCode = "OUTBOX_FLUSH_FAILED";
            lastErrorMessage = sanitize(e.getMessage());
            persistDiagnostics();
            Log.w(TAG, "gw_outbox_flush_only phase=flushOutbox error=OUTBOX_FLUSH_FAILED exception="
                    + e.getClass().getSimpleName() + " result=FLUSH_OUTBOX_READ_ERROR");
            return SequentialDispatchEngine.FLUSH_OUTBOX_READ_ERROR;
        }
    }

    private IterationResult runCycleInternal() {
        if (!enterOperation()) {
            return new IterationResult(false, "COORDINATOR_CLOSED",
                    "Coordinador cerrado; ciclo rechazado sin tocar la base.", STATE_DISABLED, 60000L, "");
        }
        try {
            return runCycleInternalBody();
        } finally {
            exitOperation();
        }
    }

    private IterationResult runCycleInternalBody() {
        if (!cycleInProgress.compareAndSet(false, true)) {
            return new IterationResult(false, "LOCAL_DISPATCH_BUSY", "Ciclo de despacho ya en curso.", STATE_RUNNING, 5000L, "");
        }
        PowerManager.WakeLock wakeLock = acquireCycleWakeLock();
        try {
            long nowMs = System.currentTimeMillis();
            currentState = STATE_RUNNING;
            blockedReason = "";

            if (configStore == null || !configStore.hasCredentials()) {
                currentState = STATE_ERROR;
                lastErrorCode = "NO_GATEWAY_CONFIG";
                lastErrorMessage = sanitize("Dispositivo sin credenciales gateway.");
                lastOutcomeCode = lastErrorCode;
                persistDiagnostics();
                return new IterationResult(false, lastErrorCode, lastErrorMessage, currentState, 60000L, "");
            }

            IterationResult drainBefore = drainPendingBeforePull(nowMs);
            if (drainBefore != null) {
                return drainBefore;
            }

            if (!isNetworkAvailable()) {
                wasWaitingNetwork = true;
                currentState = STATE_WAITING_NETWORK;
                lastOutcomeCode = "WAITING_NETWORK";
                lastErrorCode = "";
                lastErrorMessage = "";
                persistDiagnostics();
                long sleepMs = nextNetworkBackoffMs();
                return new IterationResult(false, "WAITING_NETWORK", "Sin conexión a Internet.", currentState, sleepMs, "");
            }
            if (wasWaitingNetwork) {
                wasWaitingNetwork = false;
                networkBackoffAttempt = 0;
                sendHeartbeatOnce();
                nowMs = System.currentTimeMillis();
                IterationResult drainAfterNetwork = drainPendingBeforePull(nowMs);
                if (drainAfterNetwork != null) {
                    return drainAfterNetwork;
                }
            } else {
                networkBackoffAttempt = 0;
            }

            SequentialDispatchEngine currentEngine = ensureDispatchEngine();
            if (currentEngine == null) {
                currentState = STATE_ERROR;
                lastErrorCode = "ENGINE_UNAVAILABLE";
                lastErrorMessage = sanitize("Motor de despacho no disponible.");
                lastOutcomeCode = lastErrorCode;
                persistDiagnostics();
                return new IterationResult(false, lastErrorCode, lastErrorMessage, currentState, nextErrorBackoffMs(), "");
            }

            lastCycleAtMs = System.currentTimeMillis();
            SequentialDispatchEngine.EngineOutcome outcome = currentEngine.runSequentialCycle(lastCycleAtMs);
            String code = outcome != null && outcome.code != null ? outcome.code : "ENGINE_ERROR";
            String message = outcome != null && outcome.message != null ? outcome.message : "";
            lastOutcomeCode = code;

            if ("SENT_INVOKED".equals(code)) {
                simInvalidAttempt = 0;
                errorBackoffAttempt = 0;
                IterationResult drained = drainAfterSentInvoked();
                if (drained != null) {
                    return drained;
                }
                currentState = STATE_RUNNING;
                lastErrorCode = "";
                lastErrorMessage = "";
                blockedReason = "";
                persistDiagnostics();
                return new IterationResult(true, code, message, currentState, 1000L, "");
            }

            if ("QUEUE_EMPTY".equals(code)) {
                simInvalidAttempt = 0;
                errorBackoffAttempt = 0;
                currentState = STATE_IDLE;
                lastErrorCode = "";
                lastErrorMessage = "";
                blockedReason = "";
                persistDiagnostics();
                return new IterationResult(true, code, message, currentState, 20000L, "");
            }

            if ("LOCAL_DISPATCH_BUSY".equals(code) || "DEVICE_DISPATCH_BUSY".equals(code) || "DUPLICATE_LOCAL_DISPATCH".equals(code)) {
                currentState = STATE_IDLE;
                lastErrorCode = code;
                lastErrorMessage = sanitize(message);
                persistDiagnostics();
                return new IterationResult(false, code, lastErrorMessage, currentState, 5000L, "");
            }

            lastErrorCode = code;
            lastErrorMessage = sanitize(message);
            if (isSimInvalidCode(code)) {
                currentState = STATE_SIM_INVALID;
                persistDiagnostics();
                return new IterationResult(false, code, lastErrorMessage, currentState, nextSimInvalidBackoffMs(), "");
            }

            simInvalidAttempt = 0;
            currentState = STATE_ERROR;
            persistDiagnostics();
            long sleepMs = nextErrorBackoffMs();
            return new IterationResult(false, code, lastErrorMessage, currentState, sleepMs, "");
        } catch (Exception e) {
            currentState = STATE_ERROR;
            lastErrorCode = "COORDINATOR_ERROR";
            lastErrorMessage = sanitize(e.getMessage());
            lastOutcomeCode = lastErrorCode;
            persistDiagnostics();
            return new IterationResult(false, lastErrorCode, lastErrorMessage, currentState, nextErrorBackoffMs(), "");
        } finally {
            releaseWakeLock(wakeLock);
            cycleInProgress.set(false);
        }
    }

    private IterationResult drainPendingBeforePull(long nowMs) {
        GatewayLocalDb.DispatchRecord latest = safeFindLatestDispatch();
        if (latest == null || latest.mensajeUuid == null || latest.mensajeUuid.isEmpty()) {
            return null;
        }
        if ("SENT_INVOKED".equals(latest.state) || "PREPARING_SEND".equals(latest.state)) {
            return drainAfterSentInvoked();
        }
        if ("UNCERTAIN_DISPATCH".equals(latest.state)) {
            recoverStaleDispatchIfExpired(latest.mensajeUuid, nowMs);
            Boolean presence = outboxPresence(latest.mensajeUuid);
            if (presence == null) {
                return blockedResult(outboxReadErrorEvaluation(lastErrorCode));
            }
            if (!presence) {
                return noOutboxBlockedResult();
            }
        }
        D2Evaluation evaluation = evaluateD2Block(latest.mensajeUuid, nowMs);
        if (!evaluation.blocked) {
            blockedReason = "";
            return null;
        }
        int flushed = flushOutboxOnly();
        D2Evaluation afterFlush = evaluateD2Block(latest.mensajeUuid, System.currentTimeMillis());
        if (flushed == SequentialDispatchEngine.FLUSH_OUTBOX_READ_ERROR) {
            // Nunca liberar en esta pasada: el drenado no pudo verificar el Outbox.
            // Si la reevaluacion ya tiene una razon D2 especifica, se conserva.
            if (afterFlush.blocked && !afterFlush.reason.startsWith("D2_OUTBOX_READ_ERROR")) {
                return blockedResult(afterFlush);
            }
            return blockedResult(outboxReadErrorEvaluation(lastErrorCode));
        }
        if (!afterFlush.blocked) {
            blockedReason = "";
            return null;
        }
        return blockedResult(afterFlush);
    }

    private IterationResult drainAfterSentInvoked() {
        GatewayLocalDb.DispatchRecord latest = safeFindLatestDispatch();
        if (latest == null || latest.mensajeUuid == null || latest.mensajeUuid.isEmpty()) {
            return null;
        }
        String mensajeUuid = latest.mensajeUuid;
        GatewayLocalDb.DispatchRecord current = safeFindDispatchByUuid(mensajeUuid);
        if (current == null || !mensajeUuid.equals(current.mensajeUuid)) {
            current = latest;
        }
        while (current != null && isInFlightDispatchState(current.state)) {
            long nowMs = System.currentTimeMillis();
            if (isStaleForD1(current, nowMs)) {
                D1RecoveryResult recovery = recoverStaleDispatchIfExpired(mensajeUuid, nowMs);
                current = safeFindDispatchByUuid(mensajeUuid);
                if (current == null) {
                    current = safeFindLatestDispatch();
                }
                if (current != null && TERMINAL_DISPATCH_STATES.contains(current.state)) {
                    break;
                }
                if (recovery != null && "RACE_LOST".equals(recovery.outcome)
                        && current != null && isInFlightDispatchState(current.state)) {
                    if (!sleepInterruptibly(Math.min(D1_POLL_MS, 500L))) {
                        return interruptedD1Result();
                    }
                    current = safeFindDispatchByUuid(mensajeUuid);
                    continue;
                }
                if (current != null && isInFlightDispatchState(current.state)) {
                    if (!sleepInterruptibly(Math.min(D1_POLL_MS, 500L))) {
                        return interruptedD1Result();
                    }
                    current = safeFindDispatchByUuid(mensajeUuid);
                    continue;
                }
                break;
            }
            long remainingMs = d1DeadlineMs(current) - nowMs;
            if (remainingMs <= 0L) {
                continue;
            }
            if (!sleepInterruptibly(Math.min(D1_POLL_MS, remainingMs))) {
                return interruptedD1Result();
            }
            GatewayLocalDb.DispatchRecord reread = safeFindDispatchByUuid(mensajeUuid);
            if (reread != null && mensajeUuid.equals(reread.mensajeUuid)) {
                current = reread;
            }
        }
        if (current == null || !TERMINAL_DISPATCH_STATES.contains(current.state)) {
            return null;
        }
        if ("UNCERTAIN_DISPATCH".equals(current.state)) {
            recoverStaleDispatchIfExpired(mensajeUuid, System.currentTimeMillis());
            GatewayLocalDb.DispatchRecord reread = safeFindDispatchByUuid(mensajeUuid);
            if (reread != null && mensajeUuid.equals(reread.mensajeUuid)) {
                current = reread;
            }
        }
        D2Evaluation evaluation = evaluateD2Block(mensajeUuid, System.currentTimeMillis());
        if (!evaluation.blocked) {
            if ("UNCERTAIN_DISPATCH".equals(current.state)) {
                Boolean presence = outboxPresence(mensajeUuid);
                if (presence == null) {
                    return blockedResult(outboxReadErrorEvaluation(lastErrorCode));
                }
                if (!presence) {
                    return noOutboxBlockedResult();
                }
            }
            blockedReason = "";
            return null;
        }
        int flushed = flushOutboxOnly();
        D2Evaluation afterFlush = evaluateD2Block(mensajeUuid, System.currentTimeMillis());
        if (flushed == SequentialDispatchEngine.FLUSH_OUTBOX_READ_ERROR) {
            // Nunca liberar en esta pasada: el drenado no pudo verificar el Outbox.
            if (afterFlush.blocked && !afterFlush.reason.startsWith("D2_OUTBOX_READ_ERROR")) {
                return blockedResult(afterFlush);
            }
            return blockedResult(outboxReadErrorEvaluation(lastErrorCode));
        }
        if (!afterFlush.blocked) {
            GatewayLocalDb.DispatchRecord reread = safeFindDispatchByUuid(mensajeUuid);
            String stateNow = reread != null ? reread.state : current.state;
            if ("UNCERTAIN_DISPATCH".equals(stateNow)) {
                Boolean presence = outboxPresence(mensajeUuid);
                if (presence == null) {
                    return blockedResult(outboxReadErrorEvaluation(lastErrorCode));
                }
                if (!presence) {
                    return noOutboxBlockedResult();
                }
            }
            blockedReason = "";
            return null;
        }
        return blockedResult(afterFlush);
    }

    public D1RecoveryResult recoverStaleDispatchIfExpired(String mensajeUuid, long nowMs) {
        if (!enterOperation()) {
            return new D1RecoveryResult("ERROR", "", false, false, false, false);
        }
        try {
            return recoverStaleDispatchIfExpiredBody(mensajeUuid, nowMs);
        } finally {
            exitOperation();
        }
    }

    private D1RecoveryResult recoverStaleDispatchIfExpiredBody(String mensajeUuid, long nowMs) {
        if (mensajeUuid == null || mensajeUuid.isEmpty() || statusReader == null) {
            return new D1RecoveryResult("NO_RECORD", "", false, false, false, false);
        }
        GatewayLocalDb.DispatchRecord current = safeFindDispatchByUuid(mensajeUuid);
        if (current == null || !mensajeUuid.equals(current.mensajeUuid)) {
            return new D1RecoveryResult("NO_RECORD", "", false, false, false, false);
        }
        String state = current.state != null ? current.state : "";
        boolean hasLease = current.leaseToken != null && !current.leaseToken.isEmpty();
        if ("UNCERTAIN_DISPATCH".equals(state)) {
            boolean enqueued = enqueueUncertainReport(current, nowMs, null, null);
            return new D1RecoveryResult("ALREADY_TERMINAL", state, false, enqueued, hasLease, false);
        }
        if (TERMINAL_DISPATCH_STATES.contains(state)) {
            return new D1RecoveryResult("ALREADY_TERMINAL", state, false, false, hasLease, false);
        }
        if (!isInFlightDispatchState(state)) {
            return new D1RecoveryResult("NOT_IN_FLIGHT", state, false, false, hasLease, false);
        }
        if (!isStaleForD1(current, nowMs)) {
            return new D1RecoveryResult("NOT_STALE", state, false, false, hasLease, false);
        }
        int updated;
        try {
            updated = statusReader.updateDispatchStateIfInStates(
                    mensajeUuid,
                    "UNCERTAIN_DISPATCH",
                    "UNCERTAIN_DISPATCH_RECOVERY",
                    "Proceso interrumpido tras ACK/sendTextMessage; prohibido reintento automático.",
                    nowMs,
                    state);
        } catch (RuntimeException e) {
            return new D1RecoveryResult("ERROR", state, false, false, hasLease, true);
        }
        if (updated <= 0) {
            GatewayLocalDb.DispatchRecord reread = safeFindDispatchByUuid(mensajeUuid);
            String rereadState = reread != null && reread.state != null ? reread.state : "";
            if (TERMINAL_DISPATCH_STATES.contains(rereadState)) {
                return new D1RecoveryResult("ALREADY_TERMINAL", rereadState, false, false,
                        reread != null && reread.leaseToken != null && !reread.leaseToken.isEmpty(), true);
            }
            return new D1RecoveryResult("RACE_LOST", rereadState, false, false, hasLease, true);
        }
        GatewayLocalDb.DispatchRecord fresh = safeFindDispatchByUuid(mensajeUuid);
        if (fresh == null || !mensajeUuid.equals(fresh.mensajeUuid)) {
            fresh = current;
        }
        boolean freshHasLease = fresh.leaseToken != null && !fresh.leaseToken.isEmpty();
        boolean enqueued = enqueueUncertainReport(fresh, nowMs,
                "UNCERTAIN_DISPATCH_RECOVERY", "Recuperación WAL tras cierre inesperado.");
        String freshState = fresh.state != null ? fresh.state : "UNCERTAIN_DISPATCH";
        return new D1RecoveryResult("RECOVERED", freshState, true, enqueued, freshHasLease, true);
    }

    private boolean enqueueUncertainReport(GatewayLocalDb.DispatchRecord record, long nowMs,
                                           String errorCodigoOverride, String errorDetalleOverride) {
        if (record == null || statusReader == null
                || record.leaseToken == null || record.leaseToken.isEmpty()) {
            return false;
        }
        try {
            JSONObject payload = new JSONObject();
            payload.put("lease_token", record.leaseToken);
            payload.put("estado", "UNCERTAIN_DISPATCH");
            String errorCodigo = errorCodigoOverride != null && !errorCodigoOverride.isEmpty()
                    ? errorCodigoOverride
                    : (record.errorCodigo != null && !record.errorCodigo.isEmpty()
                    ? record.errorCodigo : "UNCERTAIN_DISPATCH_RECOVERY");
            payload.put("error_codigo", errorCodigo);
            String errorDetalle = errorDetalleOverride != null && !errorDetalleOverride.isEmpty()
                    ? errorDetalleOverride
                    : (record.errorDetalle != null && !record.errorDetalle.isEmpty()
                    ? record.errorDetalle : "Recuperación WAL tras cierre inesperado.");
            payload.put("error_detalle", errorDetalle);
            payload.put("pre_send_failure", false);
            payload.put("retryable", false);
            payload.put("sub_id_usado", record.subIdUsado);
            return statusReader.enqueueDispatchReport(
                    record.mensajeUuid, record.leaseToken, payload, "UNCERTAIN_DISPATCH", nowMs);
        } catch (Exception e) {
            return false;
        }
    }

    private IterationResult interruptedD1Result() {
        currentState = STATE_RUNNING;
        lastOutcomeCode = "INTERRUPTED";
        lastErrorCode = "INTERRUPTED";
        lastErrorMessage = sanitize("Drenado D1 interrumpido.");
        persistDiagnostics();
        return new IterationResult(false, "INTERRUPTED", lastErrorMessage, currentState, 5000L, "");
    }

    private IterationResult noOutboxBlockedResult() {
        blockedReason = "D1_RECOVERED_NO_OUTBOX";
        currentState = STATE_RUNNING;
        lastOutcomeCode = "D1_RECOVERED_NO_OUTBOX";
        lastErrorCode = "D1_RECOVERED_NO_OUTBOX";
        lastErrorMessage = sanitize("Despacho incierto sin Outbox; bloqueo persistente sin Pull.");
        persistDiagnostics();
        return new IterationResult(false, "D1_RECOVERED_NO_OUTBOX", lastErrorMessage, currentState, 5000L, blockedReason);
    }

    /**
     * Presencia de registros Outbox en tres estados: TRUE (hay), FALSE (lectura exitosa
     * sin filas) y null (no se pudo verificar). Los llamadores conservan el bloqueo
     * ante FALSE para UNCERTAIN_DISPATCH y ante null con motivo explicito de lectura.
     */
    private Boolean outboxPresence(String mensajeUuid) {
        try {
            if (statusReader == null) {
                Log.w(TAG, "gw_outbox_presence phase=findOutboxForMessage error=OUTBOX_READ_ERROR message=reader_null");
                return null;
            }
            List<GatewayLocalDb.OutboxRecord> records = statusReader.findOutboxForMessage(mensajeUuid);
            if (records == null) {
                Log.w(TAG, "gw_outbox_presence phase=findOutboxForMessage error=OUTBOX_READ_ERROR message=null_result");
                return null;
            }
            return !records.isEmpty();
        } catch (RuntimeException e) {
            String code = outboxReadErrorCode(e);
            Log.w(TAG, "gw_outbox_presence phase=findOutboxForMessage error=" + code
                    + " exception=" + e.getClass().getSimpleName()
                    + " message=" + sanitize(e.getMessage()));
            return null;
        }
    }

    private D2Evaluation outboxReadErrorEvaluation(String code) {
        String safeCode = code != null && !code.isEmpty() ? code : "OUTBOX_READ_ERROR";
        return new D2Evaluation(true, "D2_OUTBOX_READ_ERROR:" + safeCode, safeCode);
    }

    private static String outboxReadErrorCode(Throwable t) {
        if (t instanceof SQLiteException) {
            String msg = t.getMessage();
            if (msg != null) {
                String upper = msg.toUpperCase(java.util.Locale.ROOT);
                if (upper.contains("SQLITE_BUSY")
                        || upper.contains("DATABASE IS LOCKED")
                        || upper.contains("DATABASE TABLE IS LOCKED")) {
                    return "SQLITE_BUSY";
                }
            }
        }
        return "OUTBOX_READ_ERROR";
    }

    static boolean isInFlightDispatchState(String state) {
        return "SENT_INVOKED".equals(state) || "PREPARING_SEND".equals(state);
    }

    static long d1ThresholdMs(String state) {
        return "PREPARING_SEND".equals(state) ? D1_PREPARING_TIMEOUT_MS : D1_TIMEOUT_MS;
    }

    static long d1DeadlineMs(GatewayLocalDb.DispatchRecord record) {
        if (record == null) {
            return 0L;
        }
        long updated = record.updatedAtMs > 0 ? record.updatedAtMs : 0L;
        return updated + d1ThresholdMs(record.state);
    }

    static boolean isStaleForD1(GatewayLocalDb.DispatchRecord record, long nowMs) {
        if (record == null || !isInFlightDispatchState(record.state)) {
            return false;
        }
        long updated = record.updatedAtMs > 0 ? record.updatedAtMs : 0L;
        return nowMs - updated >= d1ThresholdMs(record.state);
    }

    private IterationResult blockedResult(D2Evaluation evaluation) {
        blockedReason = evaluation.reason;
        currentState = STATE_RUNNING;
        lastOutcomeCode = "OUTBOX_BLOCKED";
        lastErrorCode = evaluation.code != null && !evaluation.code.isEmpty() ? evaluation.code : "OUTBOX_BLOCKED";
        lastErrorMessage = sanitize(evaluation.reason);
        persistDiagnostics();
        return new IterationResult(false, "OUTBOX_BLOCKED", lastErrorMessage, currentState, 5000L, blockedReason);
    }

    D2Evaluation evaluateD2Block(String mensajeUuid, long nowMs) {
        if (!enterOperation()) {
            return outboxReadErrorEvaluation("OUTBOX_READ_ERROR");
        }
        try {
            return evaluateD2BlockBody(mensajeUuid, nowMs);
        } finally {
            exitOperation();
        }
    }

    private D2Evaluation evaluateD2BlockBody(String mensajeUuid, long nowMs) {
        if (mensajeUuid == null || mensajeUuid.isEmpty()) {
            return new D2Evaluation(false, "", "");
        }
        List<GatewayLocalDb.OutboxRecord> records;
        try {
            if (statusReader == null) {
                throw new IllegalStateException("DispatchStatusReader no disponible");
            }
            records = statusReader.findOutboxForMessage(mensajeUuid);
        } catch (RuntimeException e) {
            // Una lectura fallida NUNCA equivale a Outbox vacio: se conserva el bloqueo.
            String code = outboxReadErrorCode(e);
            Log.w(TAG, "gw_d2_block phase=findOutboxForMessage error=" + code
                    + " exception=" + e.getClass().getSimpleName()
                    + " message=" + sanitize(e.getMessage()));
            return outboxReadErrorEvaluation(code);
        }
        if (records == null) {
            Log.w(TAG, "gw_d2_block phase=findOutboxForMessage error=OUTBOX_READ_ERROR message=null_result");
            return outboxReadErrorEvaluation("OUTBOX_READ_ERROR");
        }
        for (GatewayLocalDb.OutboxRecord record : records) {
            if (record == null) {
                continue;
            }
            String state = record.state != null ? record.state : "";
            if ("PENDING".equalsIgnoreCase(state)) {
                String eventType = record.estadoResultado != null ? record.estadoResultado : "";
                return new D2Evaluation(true, "D2_OUTBOX_PENDING:" + eventType, "OUTBOX_PENDING");
            }
            if ("DEAD".equalsIgnoreCase(state)) {
                String errorCode = extractOutboxErrorCode(record);
                if (isResolutiveD2Code(errorCode)) {
                    continue;
                }
                long ageMs = record.updatedAtMs > 0 ? nowMs - record.updatedAtMs : 0L;
                if (ageMs >= D2_NON_RESOLUTIVE_DEAD_MS) {
                    continue;
                }
                String suffix = errorCode != null && !errorCode.isEmpty() ? errorCode : "UNKNOWN";
                return new D2Evaluation(true, "D2_DEAD_NON_RESOLUTIVE:" + suffix, suffix);
            }
        }
        return new D2Evaluation(false, "", "");
    }

    private void autonomousLoop() {
        while (runningLoop) {
            IterationResult result;
            try {
                result = runAutonomousIteration();
            } catch (RuntimeException e) {
                result = new IterationResult(false, "COORDINATOR_ERROR", sanitize(e.getMessage()), STATE_ERROR, 5000L, "");
            }
            if (!runningLoop) {
                break;
            }
            long sleepMs = result != null ? result.sleepMs : 5000L;
            if (!sleepInterruptibly(sleepMs)) {
                break;
            }
        }
    }

    private void heartbeatLoop() {
        while (runningLoop) {
            try {
                sendHeartbeatOnce();
            } catch (RuntimeException ignored) {
            }
            if (!runningLoop || !sleepInterruptibly(HEARTBEAT_INTERVAL_MS)) {
                break;
            }
        }
    }

    private boolean isNetworkAvailable() {
        if (appContext == null) {
            return true;
        }
        try {
            ConnectivityManager manager = (ConnectivityManager) appContext.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (manager == null) {
                return true;
            }
            Network network = manager.getActiveNetwork();
            if (network == null) {
                return false;
            }
            NetworkCapabilities capabilities = manager.getNetworkCapabilities(network);
            return capabilities != null && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
        } catch (RuntimeException e) {
            return true;
        }
    }

    private JSONObject buildHeartbeatSimJson() {
        try {
            List<SimValidator.SimTelemetry> sims = simProvider != null ? simProvider.getActiveSims() : new ArrayList<>();
            if (sims == null || sims.isEmpty()) {
                return new JSONObject();
            }
            JSONObject cfg = configStore != null ? configStore.readDecryptedConfig() : null;
            JSONObject sealed = cfg != null ? cfg.optJSONObject("sealed_authorized_sim") : null;
            if (sealed != null) {
                SimValidator.AuthorizedSimProfile profile = SimValidator.AuthorizedSimProfile.fromJson(sealed);
                if (profile != null) {
                    SimValidator.ValidationResult validation = SimValidator.resolveAndVerify(sims, profile, profile.simIdentityEpoch);
                    if (validation != null && validation.ok && validation.matchedSim != null) {
                        return validation.matchedSim.toSanitizedJson();
                    }
                }
            }
            for (SimValidator.SimTelemetry sim : sims) {
                if (sim != null && !sim.isEmbedded && sim.loaded) {
                    return sim.toSanitizedJson();
                }
            }
            for (SimValidator.SimTelemetry sim : sims) {
                if (sim != null && !sim.isEmbedded) {
                    return sim.toSanitizedJson();
                }
            }
            return sims.get(0) != null ? sims.get(0).toSanitizedJson() : new JSONObject();
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private GatewayLocalDb.DispatchRecord safeFindLatestDispatch() {
        try {
            return statusReader != null ? statusReader.findLatestDispatch() : null;
        } catch (RuntimeException e) {
            return null;
        }
    }

    private GatewayLocalDb.DispatchRecord safeFindDispatchByUuid(String mensajeUuid) {
        try {
            return statusReader != null ? statusReader.findDispatchByUuid(mensajeUuid) : null;
        } catch (RuntimeException e) {
            return null;
        }
    }

    private PowerManager.WakeLock acquireCycleWakeLock() {
        if (appContext == null) {
            return null;
        }
        try {
            PowerManager powerManager = (PowerManager) appContext.getSystemService(Context.POWER_SERVICE);
            if (powerManager == null) {
                return null;
            }
            PowerManager.WakeLock wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Idealandia:GatewayDispatch");
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire(WAKE_LOCK_TIMEOUT_MS);
            return wakeLock;
        } catch (RuntimeException e) {
            return null;
        }
    }

    private void releaseWakeLock(PowerManager.WakeLock wakeLock) {
        if (wakeLock == null) {
            return;
        }
        try {
            if (wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (RuntimeException ignored) {
        }
    }

    private void restorePersistedDiagnostics() {
        try {
            if (configStore == null) {
                return;
            }
            JSONObject diag = configStore.getGatewayServiceDiagnostics();
            if (diag == null) {
                return;
            }
            boolean enabled = diag.optBoolean("enabled", false);
            String state = diag.optString("state", "");
            currentState = state != null && !state.isEmpty() ? state : (enabled ? STATE_STARTING : STATE_DISABLED);
            lastHeartbeatAtMs = diag.optLong("last_heartbeat_at_ms", 0L);
            lastCycleAtMs = diag.optLong("last_cycle_at_ms", 0L);
            lastOutcomeCode = diag.optString("last_outcome_code", "");
            lastErrorCode = diag.optString("last_error_code", "");
            lastErrorMessage = diag.optString("last_error_message", "");
            blockedReason = diag.optString("blocked_reason", "");
            bootResultCode = diag.optString("boot_result_code", "");
            lastBootAtMs = diag.optLong("last_boot_at_ms", 0L);
        } catch (RuntimeException ignored) {
        }
    }

    private void persistDiagnostics() {
        try {
            if (configStore == null) {
                return;
            }
            boolean enabled = configStore.isGatewayServiceEnabled();
            JSONObject diag = new JSONObject();
            diag.put("enabled", enabled);
            diag.put("state", currentState != null ? currentState : STATE_DISABLED);
            diag.put("last_heartbeat_at_ms", lastHeartbeatAtMs);
            diag.put("last_cycle_at_ms", lastCycleAtMs);
            diag.put("last_outcome_code", lastOutcomeCode != null ? lastOutcomeCode : "");
            diag.put("last_error_code", lastErrorCode != null ? lastErrorCode : "");
            diag.put("last_error_message", lastErrorMessage != null ? lastErrorMessage : "");
            diag.put("blocked_reason", blockedReason != null ? blockedReason : "");
            diag.put("boot_result_code", bootResultCode != null ? bootResultCode : "");
            diag.put("last_boot_at_ms", lastBootAtMs);
            configStore.recordGatewayServiceDiagnostic(diag);
        } catch (Exception ignored) {
        }
    }

    private long nextNetworkBackoffMs() {
        long[] steps = {5000L, 10000L, 20000L, 40000L, 60000L};
        int index = Math.min(networkBackoffAttempt, steps.length - 1);
        networkBackoffAttempt++;
        return steps[index];
    }

    private long nextErrorBackoffMs() {
        long[] steps = {5000L, 10000L, 20000L, 40000L, 60000L, 120000L, 300000L};
        int index = Math.min(errorBackoffAttempt, steps.length - 1);
        errorBackoffAttempt++;
        return steps[index];
    }

    private long nextSimInvalidBackoffMs() {
        long[] steps = {60000L, 120000L, 240000L, 300000L};
        int index = Math.min(simInvalidAttempt, steps.length - 1);
        simInvalidAttempt++;
        return steps[index];
    }

    private static boolean sleepInterruptibly(long sleepMs) {
        if (sleepMs <= 0) {
            return !Thread.currentThread().isInterrupted();
        }
        try {
            Thread.sleep(sleepMs);
            return true;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    private static boolean isSimInvalidCode(String code) {
        if (code == null) {
            return false;
        }
        return code.startsWith("SIM_")
                || code.startsWith("CARD_ID")
                || "DEVICE_NOT_ACTIVE".equals(code)
                || "SEND_SMS_NOT_CONCEDED".equals(code);
    }

    public static boolean isTerminalDispatchState(String state) {
        return state != null && TERMINAL_DISPATCH_STATES.contains(state);
    }

    public static boolean isResolutiveD2Code(String code) {
        return code != null && RESOLUTIVE_D2_CODES.contains(code);
    }

    public static String extractOutboxErrorCode(GatewayLocalDb.OutboxRecord record) {
        if (record == null) {
            return "";
        }
        String fromPayload = "";
        if (record.payloadJson != null && !record.payloadJson.isEmpty()) {
            try {
                JSONObject payload = new JSONObject(record.payloadJson);
                fromPayload = firstNonEmpty(
                        payload.optString("errorCode", ""),
                        payload.optString("error_code", ""),
                        payload.optString("error_codigo", ""),
                        payload.optString("code", "")
                );
            } catch (Exception ignored) {
            }
        }
        if (fromPayload != null && !fromPayload.isEmpty()) {
            return fromPayload.trim();
        }
        return record.lastError != null ? record.lastError.trim() : "";
    }

    private static String firstNonEmpty(String... values) {
        if (values == null) {
            return "";
        }
        for (String value : values) {
            if (value != null && !value.trim().isEmpty()) {
                return value;
            }
        }
        return "";
    }

    private static String sanitize(String value) {
        if (value == null) {
            return "";
        }
        String safe = GatewayConfigStore.sanitizeErrorMessage(new Exception(value));
        safe = safe.replaceAll("(?i)(device_secret|lease_token|dispatch_auth_token|enrollment_token|authorization|bearer)\\s*[:=]?\\s*[^\\s,;]+", "$1=[REDACTED]");
        safe = safe.replaceAll("gwe_[A-Za-z0-9_\\-\\.]+", "gwe_[REDACTED]");
        if (safe.length() > 240) {
            safe = safe.substring(0, 240);
        }
        return safe;
    }
}
