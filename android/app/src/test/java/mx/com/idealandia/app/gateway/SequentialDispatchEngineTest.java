package mx.com.idealandia.app.gateway;

import org.json.JSONObject;
import org.junit.Test;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.*;

public class SequentialDispatchEngineTest {

    // ---- In-memory fakes ----

    private static class FakeConfigStore extends GatewayConfigStore {
        private JSONObject config;
        boolean cleared = false;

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
                authSim.put("card_id", 100);
                authSim.put("sub_id", 1);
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
            this.cleared = true;
        }
    }

    private static class FakeDispatchStore implements SequentialDispatchEngine.DispatchStore, SequentialDispatchEngine.OutboxStore {
        final Map<String, GatewayLocalDb.DispatchRecord> records = new HashMap<>();
        final List<GatewayLocalDb.OutboxRecord> outbox = new ArrayList<>();
        boolean sendSmsGranted = true;
        long nextOutboxId = 1;

        @Override
        public synchronized boolean hasSendSmsPermission() {
            return sendSmsGranted;
        }

        @Override
        public synchronized List<GatewayLocalDb.DispatchRecord> findStaleInFlight(long preparingCutoffMs, long sentInvokedCutoffMs) {
            List<GatewayLocalDb.DispatchRecord> out = new ArrayList<>();
            for (GatewayLocalDb.DispatchRecord r : records.values()) {
                if (("PREPARING_SEND".equals(r.state) && r.updatedAtMs < preparingCutoffMs)
                        || ("SENT_INVOKED".equals(r.state) && r.updatedAtMs < sentInvokedCutoffMs)) {
                    out.add(r);
                }
            }
            return out;
        }

        @Override
        public synchronized boolean markPreparingSend(String mensajeUuid, int claimedSimEpoch, int subIdUsado, long nowMs) {
            if (records.containsKey(mensajeUuid)) {
                return false;
            }
            GatewayLocalDb.DispatchRecord r = new GatewayLocalDb.DispatchRecord();
            r.mensajeUuid = mensajeUuid;
            r.claimedSimEpoch = claimedSimEpoch;
            r.subIdUsado = subIdUsado;
            r.state = "PREPARING_SEND";
            r.createdAtMs = nowMs;
            r.updatedAtMs = nowMs;
            records.put(mensajeUuid, r);
            return true;
        }

        @Override
        public synchronized int updateState(String mensajeUuid, String newState, Integer carrierResultCode, String errorCodigo, String errorDetalle, long nowMs) {
            GatewayLocalDb.DispatchRecord r = records.get(mensajeUuid);
            if (r == null) return 0;
            r.state = newState;
            if (carrierResultCode != null) r.carrierResultCode = carrierResultCode;
            r.errorCodigo = errorCodigo;
            r.errorDetalle = errorDetalle;
            r.updatedAtMs = nowMs;
            return 1;
        }

        @Override
        public synchronized boolean markPreparingSend(String mensajeUuid, int claimedSimEpoch, int subIdUsado, String leaseToken, long nowMs) {
            boolean created = markPreparingSend(mensajeUuid, claimedSimEpoch, subIdUsado, nowMs);
            if (created) {
                records.get(mensajeUuid).leaseToken = leaseToken;
            }
            return created;
        }

        @Override
        public synchronized boolean enqueueReport(String mensajeUuid, String leaseToken, JSONObject payload, String estadoResultado, long nowMs, long nextRetryAtMs) {
            String eventKey = mensajeUuid + ":" + estadoResultado;
            for (GatewayLocalDb.OutboxRecord rec : outbox) {
                if (eventKey.equals(rec.eventKey)) return true;
            }
            GatewayLocalDb.OutboxRecord rec = new GatewayLocalDb.OutboxRecord();
            rec.id = nextOutboxId++;
            rec.mensajeUuid = mensajeUuid;
            rec.eventKey = eventKey;
            rec.estadoResultado = estadoResultado;
            rec.leaseToken = leaseToken;
            rec.payloadJson = payload.toString();
            rec.state = "PENDING";
            rec.attempts = 0;
            rec.nextRetryAtMs = nextRetryAtMs;
            rec.createdAtMs = nowMs;
            rec.updatedAtMs = nowMs;
            outbox.add(rec);
            return true;
        }

        @Override
        public synchronized List<GatewayLocalDb.OutboxRecord> findDueReports(long nowMs, int limit) {
            List<GatewayLocalDb.OutboxRecord> due = new ArrayList<>();
            for (GatewayLocalDb.OutboxRecord rec : outbox) {
                if ("PENDING".equals(rec.state) && rec.nextRetryAtMs <= nowMs) {
                    due.add(rec);
                    if (due.size() >= limit) break;
                }
            }
            return due;
        }

        @Override
        public synchronized boolean markReportSent(long id, long nowMs) {
            for (GatewayLocalDb.OutboxRecord rec : outbox) {
                if (rec.id == id && "PENDING".equals(rec.state)) {
                    rec.state = "SENT";
                    rec.updatedAtMs = nowMs;
                    return true;
                }
            }
            return false;
        }

        @Override
        public synchronized boolean markReportRetry(long id, int attempts, long nextRetryAtMs, String lastError, long nowMs) {
            for (GatewayLocalDb.OutboxRecord rec : outbox) {
                if (rec.id == id && "PENDING".equals(rec.state)) {
                    rec.attempts = attempts;
                    rec.nextRetryAtMs = nextRetryAtMs;
                    rec.lastError = lastError;
                    rec.updatedAtMs = nowMs;
                    return true;
                }
            }
            return false;
        }

        @Override
        public synchronized boolean markReportDead(long id, String lastError, long nowMs) {
            for (GatewayLocalDb.OutboxRecord rec : outbox) {
                if (rec.id == id && "PENDING".equals(rec.state)) {
                    rec.state = "DEAD";
                    rec.lastError = lastError;
                    rec.updatedAtMs = nowMs;
                    return true;
                }
            }
            return false;
        }

        @Override
        public synchronized List<GatewayLocalDb.DispatchRecord> findDispatchesByStates(String... states) {
            List<GatewayLocalDb.DispatchRecord> out = new ArrayList<>();
            for (GatewayLocalDb.DispatchRecord r : records.values()) {
                for (String s : states) {
                    if (s.equals(r.state)) {
                        out.add(r);
                        break;
                    }
                }
            }
            out.sort((a, b) -> a.mensajeUuid.compareTo(b.mensajeUuid));
            return out;
        }

        @Override
        public synchronized boolean hasOutboxEvent(String eventKey) {
            for (GatewayLocalDb.OutboxRecord rec : outbox) {
                if (eventKey.equals(rec.eventKey)) return true;
            }
            return false;
        }
    }

    private static class FakeHttpTransport implements GatewayApiClient.HttpTransport {
        interface Handler {
            GatewayApiClient.HttpResponse handle(String url, Map<String, String> headers, String jsonBody) throws Exception;
        }
        interface GetHandler {
            GatewayApiClient.HttpResponse handle(String url, Map<String, String> headers) throws Exception;
        }
        final List<String> calls = new ArrayList<>();
        final List<String> getCalls = new ArrayList<>();
        Handler handler;
        GetHandler getHandler;
        int authorizedEpoch = 1;
        boolean authorizedSendConceded = true;

        String authorizedProfileJson() {
            return "{\"sim_validada\":true,\"sim_identity_mode\":\"CARD_ID\",\"sim_card_id\":100,"
                    + "\"sim_is_embedded\":false,\"sim_carrier_id\":-1,\"sim_mcc\":null,\"sim_mnc\":null,"
                    + "\"sim_mcc_mnc\":null,\"sim_slot_index\":-1,\"sim_identity_epoch\":" + authorizedEpoch + ","
                    + "\"requires_revalidation\":false,\"estado_dispositivo\":\"ACTIVO\",\"auth_generation\":1,"
                    + "\"send_sms_concedido\":" + authorizedSendConceded + "}";
        }

        @Override
        public GatewayApiClient.HttpResponse post(String url, Map<String, String> headers, String jsonBody, int connectTimeoutMs, int readTimeoutMs) throws Exception {
            calls.add(url);
            return handler.handle(url, headers, jsonBody);
        }

        @Override
        public GatewayApiClient.HttpResponse get(String url, Map<String, String> headers, int connectTimeoutMs, int readTimeoutMs) throws Exception {
            calls.add(url);
            getCalls.add(url);
            if (getHandler != null) {
                return getHandler.handle(url, headers);
            }
            return new GatewayApiClient.HttpResponse(200, authorizedProfileJson());
        }
    }

    private static SimValidator.SimTelemetry simWith(int subId, int cardId, String carrier) {
        SimValidator.SimTelemetry t = new SimValidator.SimTelemetry();
        t.subId = subId;
        t.cardId = cardId;
        t.isEmbedded = false;
        t.loaded = true;
        return t;
    }

    private static SimValidator.SimTelemetry validSim(int subId) {
        return simWith(subId, 100, "Telcel");
    }

    // ---- 14 Mandatory Tests ----

    @Test
    public void test01_enrollSavesCredentialsWithoutExposingSecret() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        store.clearAll();
        store.cleared = false;

        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> new GatewayApiClient.HttpResponse(200,
                "{\"success\":true,\"device_uuid\":\"uuid-99\",\"device_secret\":\"sec-99\",\"secret_version\":1,\"estado\":\"ACTIVO\",\"sim_identity_mode\":\"CARD_ID\",\"sim_validada\":1}");

        GatewayApiClient client = new GatewayApiClient(store, http, 5000, 5000);
        GatewayApiClient.ApiResult resp = client.enroll("https://api.example.com", "gwe_token_1", new JSONObject());

        assertTrue(resp.ok);
        assertEquals("uuid-99", resp.data.getString("device_uuid"));
        assertFalse(resp.data.has("device_secret"));
        assertEquals("sec-99", store.readDecryptedConfig().getString("device_secret"));
    }

    @Test
    public void test02_revoked403ClearsLocalCredentials() {
        FakeConfigStore store = new FakeConfigStore();
        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> new GatewayApiClient.HttpResponse(403,
                "{\"success\":false,\"code\":\"GATEWAY_REVOKED\",\"message\":\"Device revoked\"}");

        GatewayApiClient client = new GatewayApiClient(store, http, 5000, 5000);
        GatewayApiClient.ApiResult resp = client.heartbeat(null, null);

        assertFalse(resp.ok);
        assertEquals("GATEWAY_REVOKED", resp.code);
        assertTrue(store.cleared);
        assertNull(store.readDecryptedConfig());
    }

    @Test
    public void test03_happyPathPullAckSendReport() {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> {
            if (u.endsWith("/pull")) {
                return new GatewayApiClient.HttpResponse(200,
                        "{\"success\":true,\"mensajes\":[{\"mensaje_uuid\":\"msg-10\",\"lease_token\":\"lease-10\",\"destinatario_e164\":\"+525512345678\",\"cuerpo_sms\":\"Hola\"}]}");
            }
            if (u.endsWith("/authorize-dispatch")) {
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"dispatch_auth_token\":\"gwa_mock_token\"}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };

        List<String> sent = new ArrayList<>();
        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> sent.add(subId + ":" + phone + ":" + msg)
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(1000L);
        assertTrue(out.ok);
        assertEquals("SENT_INVOKED", out.code);
        assertEquals(1, out.processedCount);
        assertEquals(1, sent.size());
        assertEquals("1:+525512345678:Hola", sent.get(0));
        assertEquals("SENT_INVOKED", db.records.get("msg-10").state);
    }

    @Test
    public void test04_emptyQueueReturnsNoMessages() {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"mensajes\":[]}");

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Should not send SMS")
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(1000L);
        assertTrue(out.ok);
        assertEquals("QUEUE_EMPTY", out.code);
        assertEquals(0, out.processedCount);
    }

    @Test
    public void test05_simSubIdUpdatedIsAcceptedAndResolved() {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> {
            if (u.endsWith("/pull")) {
                return new GatewayApiClient.HttpResponse(200,
                        "{\"success\":true,\"mensajes\":[{\"mensaje_uuid\":\"msg-20\",\"lease_token\":\"lease-20\",\"destinatario_e164\":\"+525599998888\",\"cuerpo_sms\":\"Test\"}]}");
            }
            if (u.endsWith("/authorize-dispatch")) {
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"dispatch_auth_token\":\"gwa_mock_token\"}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };

        AtomicInteger usedSubId = new AtomicInteger(-1);
        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(7)),
                (subId, phone, msg) -> usedSubId.set(subId)
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(1000L);
        assertTrue(out.ok);
        assertEquals(7, usedSubId.get());
    }

    @Test
    public void test06_simMismatchBlocksDispatch() {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> {
            fail("Should not call backend when SIM is invalid");
            return null;
        };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(simWith(1, 999, "ATT")),
                (subId, phone, msg) -> fail("Should not send SMS")
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(1000L);
        assertFalse(out.ok);
        assertEquals("SIM_CARD_ID_MISMATCH", out.code);
    }

    @Test
    public void test07_epochMismatchRejectsMessageWithoutSending() throws Exception {
        FakeConfigStore store = new FakeConfigStore();

        FakeDispatchStore db = new FakeDispatchStore();
        FakeHttpTransport http = new FakeHttpTransport();
        http.authorizedEpoch = 2;
        http.handler = (u, h, b) -> {
            if (u.endsWith("/pull")) {
                return new GatewayApiClient.HttpResponse(200,
                        "{\"success\":true,\"sim_identity_epoch\":1,\"mensajes\":[{\"mensaje_uuid\":\"msg-30\",\"lease_token\":\"lease-30\",\"destinatario_e164\":\"+525511112222\",\"cuerpo_sms\":\"Old\"}]}");
            }
            if (u.endsWith("/authorize-dispatch")) {
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"dispatch_auth_token\":\"gwa_mock_token\"}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Should not send SMS for stale epoch")
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(1000L);
        assertFalse(out.ok);
        assertEquals("SIM_EPOCH_MISMATCH", out.code);
    }

    @Test
    public void test08_ackFailureAbortsSend() {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> {
            if (u.endsWith("/pull")) {
                return new GatewayApiClient.HttpResponse(200,
                        "{\"success\":true,\"mensajes\":[{\"mensaje_uuid\":\"msg-40\",\"lease_token\":\"lease-40\",\"destinatario_e164\":\"+525511112222\",\"cuerpo_sms\":\"Hi\"}]}");
            }
            if (u.endsWith("/ack")) {
                return new GatewayApiClient.HttpResponse(409, "{\"success\":false,\"code\":\"LEASE_EXPIRED\",\"message\":\"Expired\"}");
            }
            if (u.endsWith("/authorize-dispatch")) {
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"dispatch_auth_token\":\"gwa_mock_token\"}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Should not send SMS if ACK fails")
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(1000L);
        assertFalse(out.ok);
        assertEquals("LEASE_EXPIRED", out.code);
    }

    @Test
    public void test09_preSendExceptionReportsFailed() {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> {
            if (u.endsWith("/pull")) {
                return new GatewayApiClient.HttpResponse(200,
                        "{\"success\":true,\"mensajes\":[{\"mensaje_uuid\":\"msg-50\",\"lease_token\":\"lease-50\",\"destinatario_e164\":\"+525511112222\",\"cuerpo_sms\":\"Hi\"}]}");
            }
            if (u.endsWith("/authorize-dispatch")) {
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"dispatch_auth_token\":\"gwa_mock_token\"}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> { throw new SequentialDispatchEngine.PreSendException("RADIO_OFF", "Radio off", true); }
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(1000L);
        assertFalse(out.ok);
        assertEquals("RADIO_OFF", out.code);
        assertEquals("PRE_SEND_ERROR", db.records.get("msg-50").state);
    }

    @Test
    public void test10_staleSentInvokedRecoveredAsUncertainDispatch() {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        db.markPreparingSend("msg-60", 1, 1, 100L);
        db.updateState("msg-60", "SENT_INVOKED", null, null, null, 100L);

        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> {
            if (u.endsWith("/pull")) {
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"mensajes\":[]}");
            }
            if (u.endsWith("/authorize-dispatch")) {
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"dispatch_auth_token\":\"gwa_mock_token\"}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Should not resend uncertain message")
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(1_000_000L);
        assertTrue(out.ok);
        assertEquals("UNCERTAIN_DISPATCH", db.records.get("msg-60").state);
        assertEquals("UNCERTAIN_DISPATCH_RECOVERY", db.records.get("msg-60").errorCodigo);
    }

    @Test
    public void test11_stalePreparingSendRecoveredAsPreSendError() {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        db.markPreparingSend("msg-70", 1, 1, 100L);

        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> {
            if (u.endsWith("/pull")) {
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"mensajes\":[]}");
            }
            if (u.endsWith("/authorize-dispatch")) {
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"dispatch_auth_token\":\"gwa_mock_token\"}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Should not send")
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(1_000_000L);
        assertTrue(out.ok);
        assertEquals("UNCERTAIN_DISPATCH", db.records.get("msg-70").state);
        assertEquals("UNCERTAIN_DISPATCH_RECOVERY", db.records.get("msg-70").errorCodigo);
    }

    @Test
    public void test12_concurrentCyclesBlockedByLocalMutualExclusion() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        CountDownLatch inSend = new CountDownLatch(1);
        CountDownLatch releaseSend = new CountDownLatch(1);

        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> {
            if (u.endsWith("/pull")) {
                return new GatewayApiClient.HttpResponse(200,
                        "{\"success\":true,\"mensajes\":[{\"mensaje_uuid\":\"msg-80\",\"lease_token\":\"lease-80\",\"destinatario_e164\":\"+525511112222\",\"cuerpo_sms\":\"Hi\"}]}");
            }
            if (u.endsWith("/authorize-dispatch")) {
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"dispatch_auth_token\":\"gwa_mock_token\"}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> {
                    inSend.countDown();
                    try {
                        releaseSend.await();
                    } catch (InterruptedException ignored) {
                    }
                }
        );

        ExecutorService pool = Executors.newFixedThreadPool(2);
        Future<SequentialDispatchEngine.EngineOutcome> f1 = pool.submit(() -> engine.runSequentialCycle(1000L));
        assertTrue("Timed out waiting for send", inSend.await(2, java.util.concurrent.TimeUnit.SECONDS));
        SequentialDispatchEngine.EngineOutcome second = engine.runSequentialCycle(1001L);
        releaseSend.countDown();
        SequentialDispatchEngine.EngineOutcome first = f1.get();
        pool.shutdown();

        assertTrue(first.ok);
        assertFalse(second.ok);
        assertEquals("LOCAL_DISPATCH_BUSY", second.code);
    }

    @Test
    public void test13_missingConfigBlocksCycle() {
        FakeConfigStore store = new FakeConfigStore();
        store.clearAll();
        FakeDispatchStore db = new FakeDispatchStore();
        FakeHttpTransport http = new FakeHttpTransport();

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Should not send")
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(1000L);
        assertFalse(out.ok);
    }

    @Test
    public void test14_errorSanitizationRedactsSecrets() {
        RuntimeException ex = new RuntimeException("Failed with gwe_secret123 and Bearer tok_999");
        String sanitized = GatewayConfigStore.sanitizeErrorMessage(ex);
        assertFalse(sanitized.contains("gwe_secret123"));
        assertFalse(sanitized.contains("tok_999"));
    }

    @Test
    public void test15_permissionDeniedBlocksBeforeAnyNetworkCall() {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        db.sendSmsGranted = false;
        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> { throw new AssertionError("Ninguna llamada de red con SEND_SMS denegado"); };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Should not send")
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(1000L);
        assertFalse(out.ok);
        assertEquals("SMS_PERMISSION_DENIED", out.code);
        assertTrue(http.calls.isEmpty());
        assertTrue(http.getCalls.isEmpty());
    }

    @Test
    public void test16_backendSendNotConcededBlocksBeforePull() {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        FakeHttpTransport http = new FakeHttpTransport();
        http.authorizedSendConceded = false;
        http.handler = (u, h, b) -> { throw new AssertionError("No debe hacer Pull sin permiso backend"); };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Should not send")
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(1000L);
        assertFalse(out.ok);
        assertEquals("SEND_SMS_NOT_CONCEDED", out.code);
        assertEquals(1, http.getCalls.size());
        assertFalse(http.calls.stream().anyMatch(u -> u.endsWith("/pull")));
    }

    @Test
    public void test17_preSendFailureReportPersistsInOutboxWhenHttpFails() {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> {
            if (u.endsWith("/pull")) {
                return new GatewayApiClient.HttpResponse(200,
                        "{\"success\":true,\"mensajes\":[{\"mensaje_uuid\":\"msg-95\",\"lease_token\":\"lease-95\",\"destinatario_e164\":\"+525511112222\",\"cuerpo_sms\":\"Hi\"}]}");
            }
            if (u.endsWith("/authorize-dispatch")) {
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"dispatch_auth_token\":\"gwa_mock_token\"}");
            }
            if (u.endsWith("/resultado")) {
                return new GatewayApiClient.HttpResponse(500, "{\"code\":\"HTTP_500\"}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> { throw new SequentialDispatchEngine.PreSendException("RADIO_OFF", "Radio off", true); }
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(1000L);
        assertFalse(out.ok);
        assertEquals("RADIO_OFF", out.code);
        assertEquals(1, db.outbox.size());
        assertEquals("PENDING", db.outbox.get(0).state);
        assertEquals(1, db.outbox.get(0).attempts);
        assertTrue(db.outbox.get(0).payloadJson.contains("\"estado\":\"ERROR\""));
        assertTrue(db.outbox.get(0).payloadJson.contains("lease-95"));
    }

    @Test
    public void test18_flushOutboxReportsWithoutResendingSms() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        JSONObject payload = new JSONObject();
        payload.put("lease_token", "lease-outbox");
        payload.put("estado", "ENVIADO");
        payload.put("sub_id_usado", 1);
        assertTrue(db.enqueueReport("msg-outbox", "lease-outbox", payload, "ENVIADO", 100L, 100L));

        List<String> resultadoBodies = new ArrayList<>();
        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> {
            if (u.endsWith("/resultado")) {
                resultadoBodies.add(b);
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
            }
            if (u.endsWith("/pull")) {
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"mensajes\":[]}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Flush outbox nunca debe reenviar SMS")
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(1000L);
        assertTrue(out.ok);
        assertEquals(1, resultadoBodies.size());
        assertTrue(resultadoBodies.get(0).contains("lease-outbox"));
        assertEquals("SENT", db.outbox.get(0).state);
    }

    @Test
    public void test19_recoveryReportUsesStoredLeaseToken() {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        db.markPreparingSend("msg-99", 1, 1, "lease-stale-99", 100L);
        db.updateState("msg-99", "SENT_INVOKED", null, null, null, 100L);

        List<String> resultadoBodies = new ArrayList<>();
        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> {
            if (u.endsWith("/resultado")) {
                resultadoBodies.add(b);
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
            }
            if (u.endsWith("/pull")) {
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"mensajes\":[]}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Should not resend")
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(1_000_000L);
        assertTrue(out.ok);
        assertEquals(1, resultadoBodies.size());
        assertTrue(resultadoBodies.get(0).contains("lease-stale-99"));
        assertTrue(resultadoBodies.get(0).contains("UNCERTAIN_DISPATCH_RECOVERY"));
        assertEquals("SENT", db.outbox.get(0).state);
    }

    private static GatewayLocalDb.DispatchRecord dispatchRec(String uuid, String state, String lease, int subId, int carrier) {
        GatewayLocalDb.DispatchRecord r = new GatewayLocalDb.DispatchRecord();
        r.mensajeUuid = uuid;
        r.state = state;
        r.leaseToken = lease;
        r.subIdUsado = subId;
        r.carrierResultCode = carrier;
        r.createdAtMs = 100L;
        r.updatedAtMs = 100L;
        return r;
    }

    @Test
    public void test20_reconcileEnqueuesMissingTerminalReports() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        db.records.put("uuid-a", dispatchRec("uuid-a", "SENT_OK", "lease-a", 13, -1));
        db.records.put("uuid-b", dispatchRec("uuid-b", "DELIVERED_OK", "lease-b", 13, -1));
        db.records.put("uuid-c", dispatchRec("uuid-c", "SENT_OK", "lease-c", 13, -1));
        db.records.put("uuid-d", dispatchRec("uuid-d", "DELIVERED_OK", "lease-d", 13, -1));
        db.records.put("uuid-e", dispatchRec("uuid-e", "SENT_OK", null, 13, -1));
        db.records.put("uuid-f", dispatchRec("uuid-f", "SENT_INVOKED", "lease-f", 13, 0));
        JSONObject p = new JSONObject();
        p.put("estado", "ENVIADO");
        db.enqueueReport("uuid-c", "lease-c", p, "ENVIADO", 100L, 100L);
        db.enqueueReport("uuid-d", "lease-d", p, "ENVIADO", 100L, 100L);
        db.enqueueReport("uuid-d", "lease-d", p, "ENTREGADO", 100L, 100L);
        db.outbox.get(1).state = "SENT";
        db.outbox.get(2).state = "DEAD";

        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Reconcile must never invoke SmsManager")
        );

        int enqueued = engine.reconcileOutbox(5000L);
        assertEquals(3, enqueued);
        assertEquals(0, engine.reconcileOutbox(6000L));

        List<String> keys = new ArrayList<>();
        for (GatewayLocalDb.OutboxRecord rec : db.outbox) keys.add(rec.eventKey + ":" + rec.state);
        assertEquals(6, db.outbox.size());
        assertTrue(keys.contains("uuid-a:ENVIADO:PENDING"));
        assertTrue(keys.contains("uuid-b:ENVIADO:PENDING"));
        assertTrue(keys.contains("uuid-b:ENTREGADO:PENDING"));
        assertTrue(keys.indexOf("uuid-b:ENVIADO:PENDING") < keys.indexOf("uuid-b:ENTREGADO:PENDING"));
        assertEquals("SENT", db.outbox.get(1).state);
        assertEquals("DEAD", db.outbox.get(2).state);
        assertTrue(http.calls.isEmpty());
        for (GatewayLocalDb.OutboxRecord rec : db.outbox) {
            if (rec.eventKey.startsWith("uuid-a:") || rec.eventKey.startsWith("uuid-b:")) {
                JSONObject payload = new JSONObject(rec.payloadJson);
                assertEquals(rec.estadoResultado, payload.getString("estado"));
                assertEquals("lease-" + rec.mensajeUuid.substring(5), payload.getString("lease_token"));
                assertFalse(payload.getBoolean("pre_send_failure"));
                assertFalse(payload.getBoolean("retryable"));
            }
        }
    }

    @Test
    public void test21_reconcileRunsBeforeFlushInsideCycle() {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        db.records.put("uuid-a", dispatchRec("uuid-a", "SENT_OK", "lease-a", 13, -1));

        List<String> resultadoBodies = new ArrayList<>();
        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> {
            if (u.endsWith("/resultado")) {
                resultadoBodies.add(b);
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
            }
            if (u.endsWith("/pull")) {
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"mensajes\":[]}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Should not resend")
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(5000L);
        assertTrue(out.ok);
        assertEquals("QUEUE_EMPTY", out.code);
        assertEquals(1, resultadoBodies.size());
        assertTrue(resultadoBodies.get(0).contains("lease-a"));
        assertTrue(resultadoBodies.get(0).contains("ENVIADO"));
        assertEquals(1, db.outbox.size());
        assertEquals("SENT", db.outbox.get(0).state);
    }

    @Test
    public void test22_reconcileUncertainWithLeaseEnqueuesReport() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        GatewayLocalDb.DispatchRecord rec = dispatchRec("uuid-u1", "UNCERTAIN_DISPATCH", "lease-u1", 13, -1);
        rec.errorCodigo = "UNCERTAIN_DISPATCH_EXCEPTION";
        rec.errorDetalle = "boom";
        db.records.put(rec.mensajeUuid, rec);

        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Reconcile must never invoke SmsManager")
        );

        assertEquals(1, engine.reconcileOutbox(5000L));
        assertEquals(0, engine.reconcileOutbox(6000L));
        assertEquals(1, db.outbox.size());
        GatewayLocalDb.OutboxRecord ev = db.outbox.get(0);
        assertEquals("uuid-u1:UNCERTAIN_DISPATCH", ev.eventKey);
        assertEquals("PENDING", ev.state);
        JSONObject payload = new JSONObject(ev.payloadJson);
        assertEquals("UNCERTAIN_DISPATCH", payload.getString("estado"));
        assertEquals("lease-u1", payload.getString("lease_token"));
        assertEquals("UNCERTAIN_DISPATCH_EXCEPTION", payload.getString("error_codigo"));
        assertEquals("boom", payload.getString("error_detalle"));
        assertFalse(payload.getBoolean("pre_send_failure"));
        assertFalse(payload.getBoolean("retryable"));
        assertTrue(http.calls.isEmpty());
    }

    @Test
    public void test23_reconcileUncertainWithoutLeaseCreatesNoReport() {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        db.records.put("uuid-u2", dispatchRec("uuid-u2", "UNCERTAIN_DISPATCH", null, 13, -1));
        db.records.put("uuid-u3", dispatchRec("uuid-u3", "UNCERTAIN_DISPATCH", "", 13, -1));

        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Reconcile must never invoke SmsManager")
        );

        assertEquals(0, engine.reconcileOutbox(5000L));
        assertTrue(db.outbox.isEmpty());
    }

    @Test
    public void test24_reconcileUncertainExistingAndDeadEventsNotDuplicated() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        db.records.put("uuid-u1", dispatchRec("uuid-u1", "UNCERTAIN_DISPATCH", "lease-u1", 13, -1));
        db.records.put("uuid-u2", dispatchRec("uuid-u2", "UNCERTAIN_DISPATCH", "lease-u2", 13, -1));
        db.records.put("uuid-u3", dispatchRec("uuid-u3", "UNCERTAIN_DISPATCH", "lease-u3", 13, -1));
        JSONObject p = new JSONObject();
        p.put("estado", "UNCERTAIN_DISPATCH");
        db.enqueueReport("uuid-u1", "lease-u1", p, "UNCERTAIN_DISPATCH", 100L, 100L);
        db.enqueueReport("uuid-u2", "lease-u2", p, "UNCERTAIN_DISPATCH", 100L, 100L);
        db.outbox.get(1).state = "DEAD";

        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Reconcile must never invoke SmsManager")
        );

        assertEquals(1, engine.reconcileOutbox(5000L));
        assertEquals(0, engine.reconcileOutbox(6000L));
        assertEquals(3, db.outbox.size());
        assertEquals("PENDING", db.outbox.get(0).state);
        assertEquals("DEAD", db.outbox.get(1).state);
        assertEquals("uuid-u3:UNCERTAIN_DISPATCH", db.outbox.get(2).eventKey);
        assertEquals("PENDING", db.outbox.get(2).state);
    }

    @Test
    public void test25_reconcilePreSendErrorEnqueuesErrorReport() throws Exception {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        GatewayLocalDb.DispatchRecord rec = dispatchRec("uuid-p1", "PRE_SEND_ERROR", "lease-p1", 13, -1);
        rec.errorCodigo = "RADIO_OFF";
        rec.errorDetalle = "radio apagada";
        db.records.put(rec.mensajeUuid, rec);
        db.records.put("uuid-p2", dispatchRec("uuid-p2", "PRE_SEND_ERROR", null, 13, -1));

        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Reconcile must never invoke SmsManager")
        );

        assertEquals(1, engine.reconcileOutbox(5000L));
        assertEquals(0, engine.reconcileOutbox(6000L));
        assertEquals(1, db.outbox.size());
        GatewayLocalDb.OutboxRecord ev = db.outbox.get(0);
        assertEquals("uuid-p1:ERROR", ev.eventKey);
        JSONObject payload = new JSONObject(ev.payloadJson);
        assertEquals("ERROR", payload.getString("estado"));
        assertEquals("lease-p1", payload.getString("lease_token"));
        assertEquals("RADIO_OFF", payload.getString("error_codigo"));
        assertTrue(payload.getBoolean("pre_send_failure"));
        assertFalse(payload.getBoolean("retryable"));
    }

    @Test
    public void test26_recoverStaleWithoutLeaseDoesNotEnqueue() {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        db.records.put("uuid-s1", dispatchRec("uuid-s1", "SENT_INVOKED", null, 13, 0));

        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Recovery must never invoke SmsManager")
        );

        assertEquals(1, engine.recoverStaleInFlight(1_000_000L));
        assertEquals("UNCERTAIN_DISPATCH", db.records.get("uuid-s1").state);
        assertTrue(db.outbox.isEmpty());
    }

    @Test
    public void test27_reconcileThenFlushReportsUncertainWithoutResending() {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        db.records.put("uuid-r1", dispatchRec("uuid-r1", "UNCERTAIN_DISPATCH", "lease-r1", 13, -1));

        List<String> resultadoBodies = new ArrayList<>();
        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> {
            if (u.endsWith("/resultado")) {
                resultadoBodies.add(b);
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
            }
            if (u.endsWith("/pull")) {
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"mensajes\":[]}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Reconcile/flush must never resend SMS")
        );

        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(5000L);
        assertTrue(out.ok);
        assertEquals(1, resultadoBodies.size());
        assertTrue(resultadoBodies.get(0).contains("UNCERTAIN_DISPATCH"));
        assertTrue(resultadoBodies.get(0).contains("lease-r1"));
        assertEquals(1, db.outbox.size());
        assertEquals("SENT", db.outbox.get(0).state);

        SequentialDispatchEngine.EngineOutcome out2 = engine.runSequentialCycle(6000L);
        assertTrue(out2.ok);
        assertEquals(1, resultadoBodies.size());
        assertEquals(1, db.outbox.size());
    }

    @Test
    public void test28_flushFailureOnlyRetriesHttpWithoutResending() {
        FakeConfigStore store = new FakeConfigStore();
        FakeDispatchStore db = new FakeDispatchStore();
        db.records.put("uuid-f1", dispatchRec("uuid-f1", "UNCERTAIN_DISPATCH", "lease-f1", 13, -1));

        List<String> resultadoBodies = new ArrayList<>();
        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> {
            if (u.endsWith("/resultado")) {
                resultadoBodies.add(b);
                return new GatewayApiClient.HttpResponse(500, "{\"success\":false,\"code\":\"HTTP_500\"}");
            }
            if (u.endsWith("/pull")) {
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"mensajes\":[]}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };

        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(validSim(1)),
                (subId, phone, msg) -> fail("Flush retry must never resend SMS")
        );

        engine.runSequentialCycle(5000L);
        assertEquals(1, resultadoBodies.size());
        assertEquals(1, db.outbox.size());
        assertEquals("PENDING", db.outbox.get(0).state);
        assertEquals(1, db.outbox.get(0).attempts);

        engine.runSequentialCycle(75000L);
        assertEquals(2, resultadoBodies.size());
        assertEquals(1, db.outbox.size());
        assertEquals("PENDING", db.outbox.get(0).state);
        assertEquals(2, db.outbox.get(0).attempts);
    }
}
