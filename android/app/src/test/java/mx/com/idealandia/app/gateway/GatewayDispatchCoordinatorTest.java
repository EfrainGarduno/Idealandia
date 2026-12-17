package mx.com.idealandia.app.gateway;

import org.json.JSONObject;
import org.junit.Test;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

public class GatewayDispatchCoordinatorTest {

    private static class FakeConfigStore extends GatewayConfigStore {
        private JSONObject config;

        FakeConfigStore() {
            super();
            try {
                config = new JSONObject();
                config.put("api_base_url", "https://api.example.com");
                config.put("device_uuid", "dev-uuid-1");
                config.put("device_secret", "super-secret-123");
                config.put("secret_version", 1);
                JSONObject authSim = new JSONObject();
                authSim.put("identity_mode", "CARD_ID");
                authSim.put("card_id", 10);
                authSim.put("carrier_id", 2476);
                authSim.put("mcc", "334");
                authSim.put("mnc", "140");
                authSim.put("mcc_mnc", "334140");
                authSim.put("slot_index", 0);
                authSim.put("sub_id", 13);
                authSim.put("sim_identity_epoch", 1);
                authSim.put("requires_revalidation", false);
                config.put("sealed_authorized_sim", authSim);
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
        }

        @Override
        public synchronized JSONObject readDecryptedConfig() {
            if (config == null) return null;
            try {
                return new JSONObject(config.toString());
            } catch (Exception e) {
                return null;
            }
        }

        @Override
        public synchronized void saveConfig(JSONObject cfg) {
            try {
                this.config = cfg != null ? new JSONObject(cfg.toString()) : null;
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
        }

        @Override
        public synchronized void clearAll() {
            this.config = null;
        }
    }

    private static class FakeReader implements GatewayDispatchCoordinator.DispatchStatusReader {
        GatewayLocalDb.DispatchRecord latest;
        final List<GatewayLocalDb.OutboxRecord> outbox = new ArrayList<>();
        int byUuidSentInvokedCallsBeforeTerminal = 0;
        boolean manualControl = false;
        Runnable beforeTransitionHook;
        int transitionCalls = 0;
        private int byUuidCalls = 0;

        @Override
        public GatewayLocalDb.DispatchRecord findLatestDispatch() {
            return latest;
        }

        @Override
        public GatewayLocalDb.DispatchRecord findDispatchByUuid(String mensajeUuid) {
            if (latest == null || mensajeUuid == null || !mensajeUuid.equals(latest.mensajeUuid)) {
                return null;
            }
            if (manualControl) {
                return copyDispatch(latest);
            }
            byUuidCalls++;
            GatewayLocalDb.DispatchRecord copy = copyDispatch(latest);
            if ("SENT_INVOKED".equals(copy.state) && byUuidCalls <= byUuidSentInvokedCallsBeforeTerminal) {
                return copy;
            }
            if ("SENT_INVOKED".equals(copy.state) && byUuidSentInvokedCallsBeforeTerminal >= 0 && byUuidCalls > byUuidSentInvokedCallsBeforeTerminal) {
                copy.state = byUuidSentInvokedCallsBeforeTerminal == Integer.MAX_VALUE ? "SENT_INVOKED" : "SENT_OK";
            }
            return copy;
        }

        @Override
        public List<GatewayLocalDb.OutboxRecord> findOutboxForMessage(String mensajeUuid) {
            List<GatewayLocalDb.OutboxRecord> out = new ArrayList<>();
            for (GatewayLocalDb.OutboxRecord record : outbox) {
                if (mensajeUuid != null && mensajeUuid.equals(record.mensajeUuid)) {
                    out.add(record);
                }
            }
            return out;
        }

        @Override
        public int updateDispatchStateIfInStates(String mensajeUuid, String newState, String errorCodigo,
                                                 String errorDetalle, long nowMs, String... allowedStates) {
            transitionCalls++;
            if (beforeTransitionHook != null) {
                Runnable hook = beforeTransitionHook;
                beforeTransitionHook = null;
                hook.run();
            }
            if (latest == null || mensajeUuid == null || !mensajeUuid.equals(latest.mensajeUuid)) {
                return 0;
            }
            for (String allowed : allowedStates) {
                if (allowed != null && allowed.equals(latest.state)) {
                    latest.state = newState;
                    latest.errorCodigo = errorCodigo;
                    latest.errorDetalle = errorDetalle;
                    latest.updatedAtMs = nowMs;
                    return 1;
                }
            }
            return 0;
        }

        @Override
        public boolean enqueueDispatchReport(String mensajeUuid, String leaseToken, JSONObject payload,
                                             String estadoResultado, long nowMs) {
            if (mensajeUuid == null || payload == null) {
                return false;
            }
            String eventKey = mensajeUuid + ":" + estadoResultado;
            for (GatewayLocalDb.OutboxRecord existing : outbox) {
                if (eventKey.equals(existing.eventKey)) {
                    return true;
                }
            }
            GatewayLocalDb.OutboxRecord record = outbox(mensajeUuid, estadoResultado, "PENDING",
                    payload.toString(), nowMs);
            record.leaseToken = leaseToken;
            outbox.add(record);
            return true;
        }
    }

    private static class FakeEngine extends SequentialDispatchEngine {
        String nextCode = "QUEUE_EMPTY";
        int runCalls = 0;
        int flushCalls = 0;
        Runnable onRun;

        FakeEngine() {
            super(null, null, null,
                    (SequentialDispatchEngine.SimProvider) null,
                    (SequentialDispatchEngine.SmsTransport) null);
        }

        @Override
        public SequentialDispatchEngine.EngineOutcome runSequentialCycle(long nowMs) {
            runCalls++;
            if (onRun != null) {
                onRun.run();
            }
            String code = nextCode;
            return new SequentialDispatchEngine.EngineOutcome(
                    "QUEUE_EMPTY".equals(code) || "SENT_INVOKED".equals(code),
                    code,
                    code,
                    "SENT_INVOKED".equals(code) ? 1 : 0
            );
        }

        @Override
        public int flushOutbox(long nowMs) {
            flushCalls++;
            return 0;
        }
    }

    private static class FakeHeartbeatSender implements GatewayDispatchCoordinator.HeartbeatSender {
        boolean ok = true;
        String code = "OK";
        JSONObject lastSim;
        JSONObject lastFlags;
        int calls = 0;

        @Override
        public GatewayApiClient.ApiResult send(JSONObject simJson, JSONObject flags) {
            calls++;
            lastSim = simJson;
            lastFlags = flags;
            return new GatewayApiClient.ApiResult(ok, ok ? 200 : 500, code, code, null);
        }
    }

    private static GatewayLocalDb.DispatchRecord dispatch(String uuid, String state) {
        GatewayLocalDb.DispatchRecord record = new GatewayLocalDb.DispatchRecord();
        record.mensajeUuid = uuid;
        record.state = state;
        record.createdAtMs = System.currentTimeMillis();
        record.updatedAtMs = record.createdAtMs;
        return record;
    }

    private static GatewayLocalDb.DispatchRecord dispatchAt(String uuid, String state, long updatedAtMs,
                                                            String leaseToken, int subIdUsado) {
        GatewayLocalDb.DispatchRecord record = dispatch(uuid, state);
        record.updatedAtMs = updatedAtMs;
        record.leaseToken = leaseToken;
        record.subIdUsado = subIdUsado;
        return record;
    }

    private static FakeReader manualReader(GatewayLocalDb.DispatchRecord record) {
        FakeReader reader = new FakeReader();
        reader.manualControl = true;
        reader.latest = record;
        return reader;
    }

    private static class ForegroundServiceStartNotAllowedException extends RuntimeException {
        ForegroundServiceStartNotAllowedException(String message) {
            super(message);
        }
    }

    private static class NotificationPermissionRuntimeException extends RuntimeException {
        NotificationPermissionRuntimeException(String message) {
            super(message);
        }
    }

    private static GatewayLocalDb.DispatchRecord copyDispatch(GatewayLocalDb.DispatchRecord source) {
        GatewayLocalDb.DispatchRecord copy = new GatewayLocalDb.DispatchRecord();
        copy.id = source.id;
        copy.mensajeUuid = source.mensajeUuid;
        copy.claimedSimEpoch = source.claimedSimEpoch;
        copy.state = source.state;
        copy.subIdUsado = source.subIdUsado;
        copy.carrierResultCode = source.carrierResultCode;
        copy.errorCodigo = source.errorCodigo;
        copy.errorDetalle = source.errorDetalle;
        copy.leaseToken = source.leaseToken;
        copy.createdAtMs = source.createdAtMs;
        copy.updatedAtMs = source.updatedAtMs;
        return copy;
    }

    private static GatewayLocalDb.OutboxRecord outbox(String uuid, String type, String state, String payloadJson, long updatedAtMs) {
        GatewayLocalDb.OutboxRecord record = new GatewayLocalDb.OutboxRecord();
        record.mensajeUuid = uuid;
        record.eventKey = uuid + ":" + type;
        record.estadoResultado = type;
        record.state = state;
        record.payloadJson = payloadJson;
        record.updatedAtMs = updatedAtMs;
        record.createdAtMs = updatedAtMs;
        return record;
    }

    private static SimValidator.SimTelemetry baitTelemetry() {
        SimValidator.SimTelemetry sim = new SimValidator.SimTelemetry();
        sim.slotIndex = 0;
        sim.carrierId = 2476;
        sim.subId = 13;
        sim.cardId = 10;
        sim.carrier = "BAIT";
        sim.mcc = "334";
        sim.mnc = "140";
        sim.mccMnc = "334140";
        sim.isEmbedded = false;
        sim.loaded = true;
        sim.simState = "READY";
        return sim;
    }

    private GatewayDispatchCoordinator newCoordinator(FakeConfigStore store, FakeReader reader, FakeEngine engine, FakeHeartbeatSender heartbeat) {
        return new GatewayDispatchCoordinator(
                null,
                store,
                () -> engine,
                reader,
                heartbeat,
                () -> {
                    List<SimValidator.SimTelemetry> sims = new ArrayList<>();
                    sims.add(baitTelemetry());
                    return sims;
                }
        );
    }

    private static String readProjectFile(String relative) throws IOException {
        Path p1 = Paths.get(relative);
        if (Files.exists(p1)) {
            return new String(Files.readAllBytes(p1), StandardCharsets.UTF_8);
        }
        Path p2 = Paths.get("..", relative);
        if (Files.exists(p2)) {
            return new String(Files.readAllBytes(p2), StandardCharsets.UTF_8);
        }
        throw new IOException("File not found: " + relative);
    }

    @Test
    public void configStore_enabledFlagAndDiagnosticsPersistWithoutSecrets() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);

        assertTrue(store.isGatewayServiceEnabled());
        JSONObject safe = store.getSafePublicStatus();
        assertTrue(safe.optBoolean("autonomousEnabled", false));
        assertTrue(safe.optBoolean("serviceEnabled", false));
        assertTrue(safe.optBoolean("enabled", false));
        assertEquals("STARTING", safe.optString("serviceState", ""));
        assertFalse(safe.has("device_secret"));
        assertFalse(safe.has("deviceSecret"));

        JSONObject diag = new JSONObject();
        diag.put("state", GatewayDispatchCoordinator.STATE_IDLE);
        diag.put("last_outcome_code", "QUEUE_EMPTY");
        diag.put("blocked_reason", "");
        diag.put("lease_token", "must-not-persist");
        store.recordGatewayServiceDiagnostic(diag);

        JSONObject persisted = store.getGatewayServiceDiagnostics();
        assertEquals(GatewayDispatchCoordinator.STATE_IDLE, persisted.optString("state", ""));
        assertEquals("QUEUE_EMPTY", persisted.optString("last_outcome_code", ""));
        assertFalse(persisted.has("lease_token"));

        store.setGatewayServiceEnabled(false);
        assertFalse(store.isGatewayServiceEnabled());
        assertEquals(GatewayDispatchCoordinator.STATE_DISABLED, store.getGatewayServiceDiagnostics().optString("state", ""));
    }

    @Test
    public void d2_pendingOutboxBlocksPullAndOnlyFlushes() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        FakeReader reader = new FakeReader();
        reader.latest = dispatch("uuid-1", "SENT_OK");
        reader.outbox.add(outbox("uuid-1", "ENVIADO", "PENDING", "{}", System.currentTimeMillis()));
        FakeEngine engine = new FakeEngine();
        GatewayDispatchCoordinator coordinator = newCoordinator(store, reader, engine, new FakeHeartbeatSender());

        GatewayDispatchCoordinator.IterationResult result = coordinator.runManualCycle();

        assertEquals("OUTBOX_BLOCKED", result.code);
        assertTrue(result.blockedReason.startsWith("D2_OUTBOX_PENDING"));
        assertEquals(0, engine.runCalls);
        assertTrue(engine.flushCalls >= 1);
    }

    @Test
    public void d2_deadResolutiveDoesNotBlock() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        FakeReader reader = new FakeReader();
        reader.latest = dispatch("uuid-2", "SENT_OK");
        reader.outbox.add(outbox("uuid-2", "ENVIADO", "DEAD",
                "{\"error_codigo\":\"SMS_MESSAGE_NOT_FOUND\"}", System.currentTimeMillis()));
        FakeEngine engine = new FakeEngine();
        GatewayDispatchCoordinator coordinator = newCoordinator(store, reader, engine, new FakeHeartbeatSender());

        GatewayDispatchCoordinator.IterationResult result = coordinator.runManualCycle();

        assertEquals("QUEUE_EMPTY", result.code);
        assertEquals(1, engine.runCalls);
    }

    @Test
    public void d2_deadNonResolutiveBlocksUntil150Seconds() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        FakeReader reader = new FakeReader();
        reader.latest = dispatch("uuid-3", "SENT_OK");
        long now = System.currentTimeMillis();
        GatewayLocalDb.OutboxRecord dead = outbox("uuid-3", "ENVIADO", "DEAD",
                "{\"error_codigo\":\"LEASE_TOKEN_MISMATCH\"}", now);
        reader.outbox.add(dead);
        FakeEngine engine = new FakeEngine();
        GatewayDispatchCoordinator coordinator = newCoordinator(store, reader, engine, new FakeHeartbeatSender());

        GatewayDispatchCoordinator.IterationResult blocked = coordinator.runManualCycle();
        assertEquals("OUTBOX_BLOCKED", blocked.code);
        assertEquals(0, engine.runCalls);

        dead.updatedAtMs = now - 151000L;
        GatewayDispatchCoordinator.IterationResult allowed = coordinator.runManualCycle();
        assertEquals("QUEUE_EMPTY", allowed.code);
        assertEquals(1, engine.runCalls);
    }

    @Test
    public void d1_sentInvokedWaitsForTerminalBeforePull() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        FakeReader reader = new FakeReader();
        reader.latest = dispatch("uuid-4", "SENT_INVOKED");
        reader.byUuidSentInvokedCallsBeforeTerminal = 1;
        FakeEngine engine = new FakeEngine();
        GatewayDispatchCoordinator coordinator = newCoordinator(store, reader, engine, new FakeHeartbeatSender());

        GatewayDispatchCoordinator.IterationResult result = coordinator.runManualCycle();

        assertEquals("QUEUE_EMPTY", result.code);
        assertEquals(1, engine.runCalls);
    }

    @Test
    public void sentInvokedOutcomeDrainsToTerminal() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        FakeReader reader = new FakeReader();
        FakeEngine engine = new FakeEngine();
        engine.nextCode = "SENT_INVOKED";
        engine.onRun = () -> reader.latest = dispatch("uuid-5", "SENT_INVOKED");
        GatewayDispatchCoordinator coordinator = newCoordinator(store, reader, engine, new FakeHeartbeatSender());

        GatewayDispatchCoordinator.IterationResult result = coordinator.runManualCycle();

        assertEquals("SENT_INVOKED", result.code);
        assertEquals(GatewayDispatchCoordinator.STATE_RUNNING, result.state);
        assertEquals(1000L, result.sleepMs);
    }

    @Test
    public void queueEmptyGoesIdleAndDisabledAutonomousSkipsEngine() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        FakeReader reader = new FakeReader();
        FakeEngine engine = new FakeEngine();
        GatewayDispatchCoordinator coordinator = newCoordinator(store, reader, engine, new FakeHeartbeatSender());

        GatewayDispatchCoordinator.IterationResult idle = coordinator.runManualCycle();
        assertEquals("QUEUE_EMPTY", idle.code);
        assertEquals(GatewayDispatchCoordinator.STATE_IDLE, idle.state);
        assertEquals(20000L, idle.sleepMs);

        store.setGatewayServiceEnabled(false);
        GatewayDispatchCoordinator.IterationResult disabled = coordinator.runAutonomousIteration();
        assertEquals("SERVICE_DISABLED", disabled.code);
        assertEquals(1, engine.runCalls);
    }

    @Test
    public void simInvalidOutcomeMapsToSimInvalidState() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        FakeEngine engine = new FakeEngine();
        engine.nextCode = "SIM_CARD_ID_MISMATCH";
        GatewayDispatchCoordinator coordinator = newCoordinator(store, new FakeReader(), engine, new FakeHeartbeatSender());

        GatewayDispatchCoordinator.IterationResult result = coordinator.runManualCycle();

        assertEquals("SIM_CARD_ID_MISMATCH", result.code);
        assertEquals(GatewayDispatchCoordinator.STATE_SIM_INVALID, result.state);
        assertTrue(result.sleepMs >= 60000L);
    }

    @Test
    public void heartbeatSendsSanitizedSimTelemetryAndPersistsSuccess() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        FakeHeartbeatSender heartbeat = new FakeHeartbeatSender();
        GatewayDispatchCoordinator coordinator = newCoordinator(store, new FakeReader(), new FakeEngine(), heartbeat);

        GatewayDispatchCoordinator.HeartbeatResult result = coordinator.sendHeartbeatOnce();

        assertTrue(result.ok);
        assertEquals(1, heartbeat.calls);
        assertNotNull(heartbeat.lastSim);
        assertEquals(2476, heartbeat.lastSim.optInt("carrierId", -1));
        assertEquals("334140", heartbeat.lastSim.optString("mccMnc", ""));
        assertEquals(0, heartbeat.lastSim.optInt("slotIndex", -1));
        assertTrue(heartbeat.lastSim.optBoolean("loaded", false));
        assertFalse(heartbeat.lastSim.optBoolean("isEmbedded", true));
        assertTrue(heartbeat.lastFlags.optBoolean("autonomous_enabled", false));
        GatewayDispatchCoordinator.Snapshot snapshot = coordinator.getSnapshot();
        assertTrue(snapshot.lastHeartbeatAtMs > 0);
        assertTrue(store.getGatewayServiceDiagnostics().optLong("last_heartbeat_at_ms", 0L) > 0);
    }

    @Test
    public void startStopTogglesPersistedEnabled() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        GatewayDispatchCoordinator coordinator = newCoordinator(store, new FakeReader(), new FakeEngine(), new FakeHeartbeatSender());
        try {
            GatewayDispatchCoordinator.Snapshot started = coordinator.startAutonomousService();
            assertTrue(started.enabled);
            assertTrue(coordinator.isAutonomousLoopRunning());
            assertTrue(store.isGatewayServiceEnabled());
        } finally {
            coordinator.stopAutonomousService();
        }
        GatewayDispatchCoordinator.Snapshot stopped = coordinator.getSnapshot();
        assertFalse(stopped.enabled);
        assertEquals(GatewayDispatchCoordinator.STATE_DISABLED, stopped.state);
        assertFalse(coordinator.isAutonomousLoopRunning());
        assertFalse(store.isGatewayServiceEnabled());
    }

    @Test
    public void manifestAndPluginDeclareAutonomousServiceSurface() throws IOException {
        String manifest = readProjectFile("src/main/AndroidManifest.xml");
        assertTrue(manifest.contains("FOREGROUND_SERVICE_SPECIAL_USE"));
        assertTrue(manifest.contains("ACCESS_NETWORK_STATE"));
        assertTrue(manifest.contains("RECEIVE_BOOT_COMPLETED"));
        assertTrue(manifest.contains("POST_NOTIFICATIONS"));
        assertTrue(manifest.contains("android.permission.WAKE_LOCK"));
        assertTrue(manifest.contains(".gateway.GatewayForegroundService"));
        assertTrue(manifest.contains("foregroundServiceType=\"specialUse\""));
        assertTrue(manifest.contains("PROPERTY_SPECIAL_USE_FGS_SUBTYPE"));
        assertTrue(manifest.contains(".gateway.BootReceiver"));
        assertTrue(manifest.contains("BOOT_COMPLETED"));
        assertTrue(manifest.contains("MY_PACKAGE_REPLACED"));
        assertFalse(manifest.contains("android:process"));

        String plugin = readProjectFile("src/main/java/mx/com/idealandia/app/gateway/GatewaySmsPlugin.java");
        assertTrue(plugin.contains("public void getGatewayServiceStatus(PluginCall call)"));
        assertTrue(plugin.contains("public void setGatewayServiceEnabled(PluginCall call)"));
        assertTrue(plugin.contains("public void requestNotificationPermission(PluginCall call)"));
        assertTrue(plugin.contains("runManualCycle()"));
        assertTrue(plugin.contains("sendHeartbeatOnce()"));
        assertFalse(plugin.contains("heartbeat(null, null)"));
    }

    // ---------- AG-1F D-01: 12 casos + umbral PREPARING_SEND ----------

    @Test
    public void ag1f_d01_01_expiredSentInvokedRecoversWithoutPullOrResend() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        long now = System.currentTimeMillis();
        FakeReader reader = manualReader(dispatchAt("ag1f-d01-01", "SENT_INVOKED", now - 111000L, "lease-1", 13));
        FakeEngine engine = new FakeEngine();
        GatewayDispatchCoordinator coordinator = newCoordinator(store, reader, engine, new FakeHeartbeatSender());

        GatewayDispatchCoordinator.IterationResult result = coordinator.runManualCycle();

        assertEquals("OUTBOX_BLOCKED", result.code);
        assertEquals(0, engine.runCalls);
        assertTrue(engine.flushCalls >= 1);
        assertEquals("UNCERTAIN_DISPATCH", reader.latest.state);
        assertEquals(1, reader.outbox.size());
        assertEquals("PENDING", reader.outbox.get(0).state);
        assertEquals("UNCERTAIN_DISPATCH", reader.outbox.get(0).estadoResultado);
    }

    @Test
    public void ag1f_d01_02_recoveryRepeatedIsIdempotent() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        long now = System.currentTimeMillis();
        FakeReader reader = manualReader(dispatchAt("ag1f-d01-02", "SENT_INVOKED", now - 111000L, "lease-2", 13));
        GatewayDispatchCoordinator coordinator = newCoordinator(store, reader, new FakeEngine(), new FakeHeartbeatSender());

        GatewayDispatchCoordinator.D1RecoveryResult first = coordinator.recoverStaleDispatchIfExpired("ag1f-d01-02", now);
        GatewayDispatchCoordinator.D1RecoveryResult second = coordinator.recoverStaleDispatchIfExpired("ag1f-d01-02", now + 1000L);

        assertEquals("RECOVERED", first.outcome);
        assertTrue(first.transitioned);
        assertTrue(first.reportEnqueued);
        assertEquals("ALREADY_TERMINAL", second.outcome);
        assertFalse(second.transitioned);
        assertEquals(1, reader.transitionCalls);
        assertEquals(1, reader.outbox.size());
        assertEquals("UNCERTAIN_DISPATCH_RECOVERY", reader.latest.errorCodigo);
    }

    @Test
    public void ag1f_d01_03_pendingAfterRecoveryOnlyFlushes() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        long now = System.currentTimeMillis();
        FakeReader reader = manualReader(dispatchAt("ag1f-d01-03", "UNCERTAIN_DISPATCH", now - 1000L, "lease-3", 13));
        reader.outbox.add(outbox("ag1f-d01-03", "UNCERTAIN_DISPATCH", "PENDING", "{}", now - 1000L));
        FakeEngine engine = new FakeEngine();
        GatewayDispatchCoordinator coordinator = newCoordinator(store, reader, engine, new FakeHeartbeatSender());

        GatewayDispatchCoordinator.IterationResult result = coordinator.runManualCycle();

        assertEquals("OUTBOX_BLOCKED", result.code);
        assertEquals(0, engine.runCalls);
        assertTrue(engine.flushCalls >= 1);
    }

    @Test
    public void ag1f_d01_04_deadResolutiveCodesReleaseAfterRecovery() throws Exception {
        String[] codes = {"INVALID_RESULT_TRANSITION", "DISPATCH_AUTH_ALREADY_COMPLETED",
                "SMS_NOT_ASSIGNED_TO_DEVICE", "SMS_MESSAGE_NOT_FOUND", "DEVICE_NOT_FOUND", "GATEWAY_REVOKED"};
        for (String code : codes) {
            FakeConfigStore store = new FakeConfigStore();
            store.setGatewayServiceEnabled(true);
            long now = System.currentTimeMillis();
            String uuid = "ag1f-d01-04-" + code;
            FakeReader reader = manualReader(dispatchAt(uuid, "UNCERTAIN_DISPATCH", now - 1000L, "lease-4", 13));
            reader.outbox.add(outbox(uuid, "UNCERTAIN_DISPATCH", "DEAD",
                    "{\"error_codigo\":\"" + code + "\"}", now - 1000L));
            FakeEngine engine = new FakeEngine();
            GatewayDispatchCoordinator coordinator = newCoordinator(store, reader, engine, new FakeHeartbeatSender());

            GatewayDispatchCoordinator.IterationResult result = coordinator.runManualCycle();

            assertEquals(code, "QUEUE_EMPTY", result.code);
            assertEquals(code, 1, engine.runCalls);
        }
    }

    @Test
    public void ag1f_d01_05_deadNonResolutive149Blocks() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        long now = System.currentTimeMillis();
        FakeReader reader = manualReader(dispatchAt("ag1f-d01-05", "UNCERTAIN_DISPATCH", now - 1000L, "lease-5", 13));
        reader.outbox.add(outbox("ag1f-d01-05", "UNCERTAIN_DISPATCH", "DEAD",
                "{\"error_codigo\":\"LEASE_TOKEN_MISMATCH\"}", now - 149000L));
        FakeEngine engine = new FakeEngine();
        GatewayDispatchCoordinator coordinator = newCoordinator(store, reader, engine, new FakeHeartbeatSender());

        GatewayDispatchCoordinator.IterationResult result = coordinator.runManualCycle();

        assertEquals("OUTBOX_BLOCKED", result.code);
        assertEquals(0, engine.runCalls);
    }

    @Test
    public void ag1f_d01_06_deadNonResolutive150Releases() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        long now = System.currentTimeMillis();
        FakeReader reader = manualReader(dispatchAt("ag1f-d01-06", "UNCERTAIN_DISPATCH", now - 1000L, "lease-6", 13));
        reader.outbox.add(outbox("ag1f-d01-06", "UNCERTAIN_DISPATCH", "DEAD",
                "{\"error_codigo\":\"LEASE_TOKEN_MISMATCH\"}", now - 150000L));
        FakeEngine engine = new FakeEngine();
        GatewayDispatchCoordinator coordinator = newCoordinator(store, reader, engine, new FakeHeartbeatSender());

        GatewayDispatchCoordinator.IterationResult result = coordinator.runManualCycle();

        assertEquals("QUEUE_EMPTY", result.code);
        assertEquals(1, engine.runCalls);
    }

    @Test
    public void ag1f_d01_07_callbackWinningRaceKeepsSentOk() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        long now = System.currentTimeMillis();
        FakeReader reader = manualReader(dispatchAt("ag1f-d01-07", "SENT_INVOKED", now - 111000L, "lease-7", 13));
        reader.beforeTransitionHook = () -> {
            reader.latest.state = "SENT_OK";
            reader.latest.updatedAtMs = now;
            reader.outbox.add(outbox("ag1f-d01-07", "ENVIADO", "PENDING", "{}", now));
        };
        GatewayDispatchCoordinator coordinator = newCoordinator(store, reader, new FakeEngine(), new FakeHeartbeatSender());

        GatewayDispatchCoordinator.D1RecoveryResult result = coordinator.recoverStaleDispatchIfExpired("ag1f-d01-07", now);

        assertEquals("ALREADY_TERMINAL", result.outcome);
        assertFalse(result.transitioned);
        assertEquals("SENT_OK", reader.latest.state);
        assertEquals(1, reader.transitionCalls);
        assertEquals(1, reader.outbox.size());
        assertEquals("ENVIADO", reader.outbox.get(0).estadoResultado);
    }

    @Test
    public void ag1f_d01_08_callbackAfterRecoveryCannotOverwriteUncertain() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        long now = System.currentTimeMillis();
        FakeReader reader = manualReader(dispatchAt("ag1f-d01-08", "SENT_INVOKED", now - 111000L, "lease-8", 13));
        GatewayDispatchCoordinator coordinator = newCoordinator(store, reader, new FakeEngine(), new FakeHeartbeatSender());
        coordinator.recoverStaleDispatchIfExpired("ag1f-d01-08", now);

        int callbackUpdated = reader.updateDispatchStateIfInStates("ag1f-d01-08", "SENT_OK", null, null,
                now + 1000L, "SENT_INVOKED", "PREPARING_SEND");

        assertEquals(0, callbackUpdated);
        assertEquals("UNCERTAIN_DISPATCH", reader.latest.state);
        assertEquals(1, reader.outbox.size());
        assertEquals("UNCERTAIN_DISPATCH", reader.outbox.get(0).estadoResultado);
    }

    @Test
    public void ag1f_d01_09_processRestartUsesPersistedUpdatedAt() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        long updated = System.currentTimeMillis() - 200000L;
        FakeReader reader = manualReader(dispatchAt("ag1f-d01-09", "SENT_INVOKED", updated, "lease-9", 13));

        GatewayDispatchCoordinator first = newCoordinator(store, reader, new FakeEngine(), new FakeHeartbeatSender());
        GatewayDispatchCoordinator.D1RecoveryResult notYet = first.recoverStaleDispatchIfExpired("ag1f-d01-09", updated + 109000L);
        assertEquals("NOT_STALE", notYet.outcome);
        assertEquals("SENT_INVOKED", reader.latest.state);

        GatewayDispatchCoordinator restarted = newCoordinator(store, reader, new FakeEngine(), new FakeHeartbeatSender());
        GatewayDispatchCoordinator.D1RecoveryResult recovered = restarted.recoverStaleDispatchIfExpired("ag1f-d01-09", updated + 111000L);
        assertEquals("RECOVERED", recovered.outcome);
        assertEquals("UNCERTAIN_DISPATCH", reader.latest.state);
    }

    @Test
    public void ag1f_d01_10_restartAfterRecoveryPendingFlushOnly() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        long now = System.currentTimeMillis();
        FakeReader reader = manualReader(dispatchAt("ag1f-d01-10", "UNCERTAIN_DISPATCH", now - 5000L, "lease-10", 13));
        reader.outbox.add(outbox("ag1f-d01-10", "UNCERTAIN_DISPATCH", "PENDING", "{}", now - 5000L));
        FakeEngine engine = new FakeEngine();
        GatewayDispatchCoordinator restarted = newCoordinator(store, reader, engine, new FakeHeartbeatSender());

        GatewayDispatchCoordinator.IterationResult result = restarted.runManualCycle();

        assertEquals("OUTBOX_BLOCKED", result.code);
        assertEquals(0, engine.runCalls);
        assertTrue(engine.flushCalls >= 1);
    }

    @Test
    public void ag1f_d01_11_noOutboxKeepsBlock() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        long now = System.currentTimeMillis();
        FakeReader reader = manualReader(dispatchAt("ag1f-d01-11", "SENT_INVOKED", now - 111000L, null, 13));
        FakeEngine engine = new FakeEngine();
        GatewayDispatchCoordinator coordinator = newCoordinator(store, reader, engine, new FakeHeartbeatSender());

        GatewayDispatchCoordinator.IterationResult first = coordinator.runManualCycle();
        assertEquals("D1_RECOVERED_NO_OUTBOX", first.code);
        assertEquals("D1_RECOVERED_NO_OUTBOX", first.blockedReason);
        assertEquals("UNCERTAIN_DISPATCH", reader.latest.state);
        assertEquals(0, reader.outbox.size());
        assertEquals(0, engine.runCalls);

        GatewayDispatchCoordinator.IterationResult second = coordinator.runManualCycle();
        assertEquals("D1_RECOVERED_NO_OUTBOX", second.code);
        assertEquals(0, engine.runCalls);
    }

    @Test
    public void ag1f_d01_12_manualAndAutonomousPathsMatch() throws Exception {
        long now = System.currentTimeMillis();
        FakeConfigStore manualStore = new FakeConfigStore();
        manualStore.setGatewayServiceEnabled(true);
        FakeReader manualReader = manualReader(dispatchAt("ag1f-d01-12", "SENT_INVOKED", now - 111000L, "lease-12", 13));
        FakeEngine manualEngine = new FakeEngine();
        GatewayDispatchCoordinator manual = newCoordinator(manualStore, manualReader, manualEngine, new FakeHeartbeatSender());

        FakeConfigStore autoStore = new FakeConfigStore();
        autoStore.setGatewayServiceEnabled(true);
        FakeReader autoReader = manualReader(dispatchAt("ag1f-d01-12", "SENT_INVOKED", now - 111000L, "lease-12", 13));
        FakeEngine autoEngine = new FakeEngine();
        GatewayDispatchCoordinator autonomous = newCoordinator(autoStore, autoReader, autoEngine, new FakeHeartbeatSender());

        GatewayDispatchCoordinator.IterationResult manualResult = manual.runManualCycle();
        GatewayDispatchCoordinator.IterationResult autoResult = autonomous.runAutonomousIteration();

        assertEquals(manualResult.code, autoResult.code);
        assertEquals("OUTBOX_BLOCKED", manualResult.code);
        assertEquals(0, manualEngine.runCalls);
        assertEquals(0, autoEngine.runCalls);
        assertEquals("UNCERTAIN_DISPATCH", manualReader.latest.state);
        assertEquals("UNCERTAIN_DISPATCH", autoReader.latest.state);
    }

    @Test
    public void ag1f_d01_preparingSendUses15SecondThreshold() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        long updated = System.currentTimeMillis() - 100000L;
        FakeReader reader = manualReader(dispatchAt("ag1f-d01-prep", "PREPARING_SEND", updated, "lease-prep", 13));
        GatewayDispatchCoordinator coordinator = newCoordinator(store, reader, new FakeEngine(), new FakeHeartbeatSender());

        assertEquals("NOT_STALE", coordinator.recoverStaleDispatchIfExpired("ag1f-d01-prep", updated + 14999L).outcome);
        assertEquals("PREPARING_SEND", reader.latest.state);
        GatewayDispatchCoordinator.D1RecoveryResult recovered =
                coordinator.recoverStaleDispatchIfExpired("ag1f-d01-prep", updated + 15000L);
        assertEquals("RECOVERED", recovered.outcome);
        assertEquals("UNCERTAIN_DISPATCH", reader.latest.state);
        assertEquals(1, reader.outbox.size());
    }

    // ---------- AG-1F D-03: 7 casos ----------

    @Test
    public void ag1f_d03_01_instanceStopPreservesEnabledFlag() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        GatewayDispatchCoordinator coordinator = newCoordinator(store, new FakeReader(), new FakeEngine(), new FakeHeartbeatSender());

        GatewayDispatchCoordinator.Snapshot snapshot = coordinator.stopAutonomousLoopInstance();

        assertTrue(store.isGatewayServiceEnabled());
        assertTrue(snapshot.enabled);
        assertEquals(GatewayDispatchCoordinator.STATE_DISABLED, snapshot.state);
        assertFalse(coordinator.isAutonomousLoopRunning());
    }

    @Test
    public void ag1f_d03_02_stickyRecreationRestartsSingleLoop() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        GatewayDispatchCoordinator coordinator = newCoordinator(store, new FakeReader(), new FakeEngine(), new FakeHeartbeatSender());
        try {
            coordinator.startAutonomousService();
            coordinator.startAutonomousService();
            assertTrue(coordinator.isAutonomousLoopRunning());
            coordinator.stopAutonomousLoopInstance();
            assertFalse(coordinator.isAutonomousLoopRunning());
            assertTrue(store.isGatewayServiceEnabled());
            coordinator.startAutonomousService();
            assertTrue(coordinator.isAutonomousLoopRunning());
        } finally {
            coordinator.stopAutonomousService();
        }
    }

    @Test
    public void ag1f_d03_03_explicitStopClearsFlagAndLoops() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        GatewayDispatchCoordinator coordinator = newCoordinator(store, new FakeReader(), new FakeEngine(), new FakeHeartbeatSender());

        GatewayDispatchCoordinator.Snapshot snapshot = coordinator.stopAutonomousService();

        assertFalse(snapshot.enabled);
        assertFalse(store.isGatewayServiceEnabled());
        assertFalse(coordinator.isAutonomousLoopRunning());
    }

    @Test
    public void ag1f_d03_04_disabledPlusBootDoesNotStart() throws Exception {
        assertEquals("SKIPPED_DISABLED", BootReceiver.classifyBootCode(false, true));
        String service = readProjectFile("src/main/java/mx/com/idealandia/app/gateway/GatewayForegroundService.java");
        assertTrue(service.contains("isAutonomousEnabled()"));
        assertTrue(service.contains("stopSelf()"));
        assertTrue(service.indexOf("isAutonomousEnabled()") < service.indexOf("coordinator.startAutonomousService()"));
    }

    @Test
    public void ag1f_d03_05_repeatedInstanceDestroyKeepsFlag() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        GatewayDispatchCoordinator coordinator = newCoordinator(store, new FakeReader(), new FakeEngine(), new FakeHeartbeatSender());

        coordinator.stopAutonomousLoopInstance();
        coordinator.stopAutonomousLoopInstance();
        coordinator.stopAutonomousLoopInstance();

        assertTrue(store.isGatewayServiceEnabled());
        assertFalse(coordinator.isAutonomousLoopRunning());
    }

    @Test
    public void ag1f_d03_06_toggleOffOnFastKeepsSingleInstance() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        GatewayDispatchCoordinator coordinator = newCoordinator(store, new FakeReader(), new FakeEngine(), new FakeHeartbeatSender());
        try {
            coordinator.startAutonomousService();
            coordinator.stopAutonomousService();
            assertFalse(store.isGatewayServiceEnabled());
            coordinator.startAutonomousService();
            assertTrue(coordinator.isAutonomousLoopRunning());
            assertTrue(store.isGatewayServiceEnabled());
        } finally {
            coordinator.stopAutonomousService();
        }
    }

    @Test
    public void ag1f_d03_07_clearCredentialsStopsExplicitly() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        GatewayDispatchCoordinator coordinator = newCoordinator(store, new FakeReader(), new FakeEngine(), new FakeHeartbeatSender());
        coordinator.startAutonomousService();
        try {
            coordinator.stopAutonomousService();
            store.clearAll();
            assertFalse(store.hasCredentials());
            assertFalse(store.isGatewayServiceEnabled());
            assertFalse(coordinator.isAutonomousLoopRunning());
        } finally {
            coordinator.stopAutonomousService();
        }
        String plugin = readProjectFile("src/main/java/mx/com/idealandia/app/gateway/GatewaySmsPlugin.java");
        int clearStart = plugin.indexOf("public void clearCredentials");
        int stopAt = plugin.indexOf("stopAutonomousService()", clearStart);
        int clearAt = plugin.indexOf("clearAll()", clearStart);
        assertTrue(clearStart >= 0 && stopAt > clearStart && clearAt > stopAt);
    }

    // ---------- AG-1F D-04: 8 casos ----------

    @Test
    public void ag1f_d04_01_bootSkippedDisabled() {
        assertEquals("SKIPPED_DISABLED", BootReceiver.classifyBootCode(false, false));
        assertEquals("SKIPPED_DISABLED", BootReceiver.classifyBootCode(false, true));
    }

    @Test
    public void ag1f_d04_02_bootSkippedNoCredentials() {
        assertEquals("SKIPPED_NO_CREDENTIALS", BootReceiver.classifyBootCode(true, false));
    }

    @Test
    public void ag1f_d04_03_bootFgsRequested() throws Exception {
        assertEquals("FGS_REQUESTED", BootReceiver.classifyBootCode(true, true));
        JSONObject diag = BootReceiver.buildBootDiagnostic("FGS_REQUESTED", 12345L, null);
        assertEquals("FGS_REQUESTED", diag.optString("boot_result_code", ""));
        assertEquals(12345L, diag.optLong("last_boot_at_ms", 0L));
        assertEquals("", diag.optString("last_error_code", "x"));
    }

    @Test
    public void ag1f_d04_04_bootDeniedBySystemSanitized() throws Exception {
        Throwable denied = new ForegroundServiceStartNotAllowedException("secret-message-must-not-persist");
        assertEquals("FGS_DENIED_SYSTEM", BootReceiver.classifyBootFailure(denied));
        JSONObject diag = BootReceiver.buildBootDiagnostic("FGS_DENIED_SYSTEM", 222L, denied);
        assertEquals("FGS_DENIED_SYSTEM", diag.optString("last_error_code", ""));
        assertEquals("ForegroundServiceStartNotAllowedException", diag.optString("boot_error_type", ""));
        assertFalse(diag.toString().contains("secret-message-must-not-persist"));
    }

    @Test
    public void ag1f_d04_05_bootPermissionFailures() {
        assertEquals("FGS_PERMISSION", BootReceiver.classifyBootFailure(new SecurityException("denied")));
        assertEquals("FGS_PERMISSION", BootReceiver.classifyBootFailure(new NotificationPermissionRuntimeException("denied")));
    }

    @Test
    public void ag1f_d04_06_bootInternalErrorOnlySimpleClass() throws Exception {
        Throwable error = new IllegalStateException("internal-secret-detail");
        assertEquals("INTERNAL_ERROR", BootReceiver.classifyBootFailure(error));
        JSONObject diag = BootReceiver.buildBootDiagnostic("INTERNAL_ERROR", 333L, error);
        assertEquals("IllegalStateException", diag.optString("boot_error_type", ""));
        assertFalse(diag.toString().contains("internal-secret-detail"));
    }

    @Test
    public void ag1f_d04_07_twoBootsNoRetryLoop() throws Exception {
        assertEquals(BootReceiver.classifyBootCode(true, true), BootReceiver.classifyBootCode(true, true));
        String receiver = readProjectFile("src/main/java/mx/com/idealandia/app/gateway/BootReceiver.java");
        assertEquals(1, receiver.split("startForegroundService", -1).length - 1);
        assertFalse(receiver.contains("while"));
        assertFalse(receiver.contains("AlarmManager"));
        assertFalse(receiver.contains("WorkManager"));
    }

    @Test
    public void ag1f_d04_08_diagnosticPersistedAndExposedSanitized() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.setGatewayServiceEnabled(true);
        Throwable denied = new ForegroundServiceStartNotAllowedException("token=gwe_must-not-leak");
        store.recordGatewayServiceDiagnostic(BootReceiver.buildBootDiagnostic("FGS_DENIED_SYSTEM", 4242L, denied));

        JSONObject persisted = store.getGatewayServiceDiagnostics();
        assertEquals("FGS_DENIED_SYSTEM", persisted.optString("boot_result_code", ""));
        assertEquals(4242L, persisted.optLong("last_boot_at_ms", 0L));
        assertFalse(persisted.toString().contains("must-not-leak"));

        JSONObject safe = store.getSafePublicStatus();
        assertEquals("FGS_DENIED_SYSTEM", safe.optString("bootResultCode", ""));
        assertEquals(4242L, safe.optLong("lastBootAtMs", 0L));
        assertFalse(safe.has("device_secret"));
        assertFalse(safe.toString().contains("must-not-leak"));
        assertTrue(store.isGatewayServiceEnabled());

        GatewayDispatchCoordinator coordinator = newCoordinator(store, new FakeReader(), new FakeEngine(), new FakeHeartbeatSender());
        GatewayDispatchCoordinator.Snapshot snapshot = coordinator.getSnapshot();
        assertEquals("FGS_DENIED_SYSTEM", snapshot.bootResultCode);
        assertEquals(4242L, snapshot.lastBootAtMs);
    }
}
