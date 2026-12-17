package mx.com.idealandia.app.gateway;

import org.json.JSONObject;
import org.junit.Test;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/**
 * Fase 10.1 — Regresión H-04 (clasificación/diagnóstico/recuperación Outbox)
 * y H-05 (orden ENVIADO -> ENTREGADO) sobre SequentialDispatchEngine real.
 * El transporte cuenta invocaciones: el Outbox jamás debe reenviar SMS.
 */
public class SequentialDispatchEngineOutboxF101Test {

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
        public synchronized void clearAll() {
            config = null;
        }
    }

    private static class FakeStore implements SequentialDispatchEngine.DispatchStore, SequentialDispatchEngine.OutboxStore {
        final Map<String, GatewayLocalDb.DispatchRecord> records = new HashMap<>();
        final List<GatewayLocalDb.OutboxRecord> outbox = new ArrayList<>();
        long nextOutboxId = 1;

        @Override
        public synchronized boolean hasSendSmsPermission() {
            return true;
        }

        @Override
        public synchronized List<GatewayLocalDb.DispatchRecord> findStaleInFlight(long p, long s) {
            return new ArrayList<>();
        }

        @Override
        public synchronized boolean markPreparingSend(String u, int e, int s, long n) {
            return false;
        }

        @Override
        public synchronized int updateState(String u, String s, Integer c, String ec, String ed, long n) {
            return 0;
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
            return markReportDead(id, 0, lastError, nowMs);
        }

        @Override
        public synchronized boolean markReportDead(long id, int attempts, String lastError, long nowMs) {
            for (GatewayLocalDb.OutboxRecord rec : outbox) {
                if (rec.id == id && "PENDING".equals(rec.state)) {
                    rec.state = "DEAD";
                    rec.attempts = attempts;
                    rec.lastError = lastError;
                    rec.updatedAtMs = nowMs;
                    return true;
                }
            }
            return false;
        }

        @Override
        public synchronized boolean recoverDeadReport(long id, long nowMs) {
            for (GatewayLocalDb.OutboxRecord rec : outbox) {
                if (rec.id == id && "DEAD".equals(rec.state)) {
                    rec.state = "PENDING";
                    rec.attempts = 0;
                    rec.nextRetryAtMs = nowMs;
                    rec.lastError = "RECOVERED_FROM_DEAD:" + (rec.lastError != null ? rec.lastError : "");
                    rec.updatedAtMs = nowMs;
                    return true;
                }
            }
            return false;
        }

        @Override
        public synchronized List<GatewayLocalDb.OutboxRecord> findDeadReports(int limit) {
            List<GatewayLocalDb.OutboxRecord> dead = new ArrayList<>();
            for (GatewayLocalDb.OutboxRecord rec : outbox) {
                if ("DEAD".equals(rec.state)) dead.add(rec);
                if (dead.size() >= limit) break;
            }
            return dead;
        }

        @Override
        public synchronized List<GatewayLocalDb.OutboxRecord> findOutboxRecordsForMessage(String mensajeUuid) {
            List<GatewayLocalDb.OutboxRecord> out = new ArrayList<>();
            for (GatewayLocalDb.OutboxRecord rec : outbox) {
                if (mensajeUuid != null && mensajeUuid.equals(rec.mensajeUuid)) out.add(rec);
            }
            return out;
        }

        @Override
        public synchronized boolean hasOutboxEvent(String eventKey) {
            for (GatewayLocalDb.OutboxRecord rec : outbox) {
                if (eventKey.equals(rec.eventKey)) return true;
            }
            return false;
        }

        GatewayLocalDb.OutboxRecord byEstado(String uuid, String estado) {
            for (GatewayLocalDb.OutboxRecord rec : outbox) {
                if (uuid.equals(rec.mensajeUuid) && estado.equals(rec.estadoResultado)) return rec;
            }
            return null;
        }
    }

    private static class FakeHttp implements GatewayApiClient.HttpTransport {
        final List<String> resultadoBodies = new ArrayList<>();
        GatewayApiClient.HttpResponse nextResultadoResponse =
                new GatewayApiClient.HttpResponse(200, "{\"success\":true}");

        @Override
        public GatewayApiClient.HttpResponse post(String url, Map<String, String> headers, String jsonBody, int ct, int rt) {
            if (url.endsWith("/resultado")) {
                resultadoBodies.add(jsonBody);
                return nextResultadoResponse;
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true,\"mensajes\":[]}");
        }

        @Override
        public GatewayApiClient.HttpResponse get(String url, Map<String, String> headers, int ct, int rt) {
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        }
    }

    private static class CountingTransport implements SequentialDispatchEngine.SmsTransport {
        int invocations = 0;

        @Override
        public void send(int subId, String destinationE164, String body) {
            invocations++;
        }
    }

    private static JSONObject payload(String estado) throws Exception {
        JSONObject p = new JSONObject();
        p.put("lease_token", "lease-f101");
        p.put("estado", estado);
        p.put("pre_send_failure", false);
        p.put("retryable", false);
        return p;
    }

    private static SequentialDispatchEngine newEngine(FakeConfigStore store, FakeStore db, FakeHttp http, CountingTransport transport) {
        SimValidator.SimTelemetry sim = new SimValidator.SimTelemetry();
        sim.subId = 1;
        sim.cardId = 100;
        sim.isEmbedded = false;
        sim.loaded = true;
        return new SequentialDispatchEngine(
                store,
                new GatewayApiClient(store, http, 5000, 5000),
                db,
                () -> Collections.singletonList(sim),
                transport);
    }

    @Test
    public void classifyOutboxErrorTaxonomy() {
        assertEquals("ORDER_DEPENDENT", SequentialDispatchEngine.classifyOutboxError("INVALID_RESULT_TRANSITION", 409));
        assertEquals("MESSAGE_MISSING", SequentialDispatchEngine.classifyOutboxError("SMS_MESSAGE_NOT_FOUND", 404));
        assertEquals("MESSAGE_MISSING", SequentialDispatchEngine.classifyOutboxError("ANYTHING", 404));
        assertEquals("IDENTITY", SequentialDispatchEngine.classifyOutboxError("GATEWAY_REVOKED", 403));
        assertEquals("IDENTITY", SequentialDispatchEngine.classifyOutboxError("GATEWAY_INVALID_CREDENTIALS", 401));
        assertEquals("TERMINAL", SequentialDispatchEngine.classifyOutboxError("INVALID_RESULT_STATE", 400));
        assertEquals("TERMINAL", SequentialDispatchEngine.classifyOutboxError("LEASE_TOKEN_MISMATCH", 409));
        assertEquals("TRANSIENT", SequentialDispatchEngine.classifyOutboxError("HTTP_503", 503));
        assertEquals("TRANSIENT", SequentialDispatchEngine.classifyOutboxError("network down", 0));
    }

    @Test
    public void h05_entregadoEsperaEnviadoEnBackoffYAmbosQuedanSent() throws Exception {
        FakeStore db = new FakeStore();
        FakeHttp http = new FakeHttp();
        CountingTransport transport = new CountingTransport();
        SequentialDispatchEngine engine = newEngine(new FakeConfigStore(), db, http, transport);

        // ENVIADO en backoff (nextRetry futuro); ENTREGADO vencido ahora.
        assertTrue(db.enqueueReport("msg-h05", "lease-f101", payload("ENVIADO"), "ENVIADO", 100L, 100000L));
        assertTrue(db.enqueueReport("msg-h05", "lease-f101", payload("ENTREGADO"), "ENTREGADO", 100L, 100L));

        int flushed = engine.flushOutbox(1000L);
        assertEquals(0, flushed);
        assertEquals("ENTREGADO no debe intentarse antes que ENVIADO", 0, http.resultadoBodies.size());
        GatewayLocalDb.OutboxRecord entregado = db.byEstado("msg-h05", "ENTREGADO");
        assertEquals("PENDING", entregado.state);
        assertEquals("la espera por orden no consume intentos", 0, entregado.attempts);
        assertEquals("WAITING_FOR_ENVIADO", entregado.lastError);

        // ENVIADO vence su backoff: en el siguiente flush vencido (6000, el
        // diferimiento por orden fijó next_retry=6000) ambos se reportan en
        // orden ENVIADO -> ENTREGADO.
        db.byEstado("msg-h05", "ENVIADO").nextRetryAtMs = 1000L;
        flushed = engine.flushOutbox(6000L);
        assertEquals(2, flushed);
        assertEquals(2, http.resultadoBodies.size());
        assertTrue("primero ENVIADO", http.resultadoBodies.get(0).contains("\"ENVIADO\""));
        assertTrue("después ENTREGADO", http.resultadoBodies.get(1).contains("\"ENTREGADO\""));
        assertEquals("SENT", db.byEstado("msg-h05", "ENVIADO").state);
        assertEquals("SENT", db.byEstado("msg-h05", "ENTREGADO").state);
        assertEquals("sin reenvío de SMS", 0, transport.invocations);
    }

    @Test
    public void h05_invalidResultTransitionEsReintentableAcotadoNoDead() throws Exception {
        FakeStore db = new FakeStore();
        FakeHttp http = new FakeHttp();
        http.nextResultadoResponse = new GatewayApiClient.HttpResponse(409,
                "{\"success\":false,\"code\":\"INVALID_RESULT_TRANSITION\",\"message\":\"orden inválido\"}");
        CountingTransport transport = new CountingTransport();
        SequentialDispatchEngine engine = newEngine(new FakeConfigStore(), db, http, transport);

        assertTrue(db.enqueueReport("msg-ord", "lease-f101", payload("ENTREGADO"), "ENTREGADO", 100L, 100L));
        assertEquals(0, engine.flushOutbox(1000L));

        GatewayLocalDb.OutboxRecord rec = db.byEstado("msg-ord", "ENTREGADO");
        assertEquals("PENDING (no DEAD)", "PENDING", rec.state);
        assertEquals(1, rec.attempts);
        assertTrue(rec.lastError.startsWith("ORDER_DEPENDENT:INVALID_RESULT_TRANSITION"));

        http.nextResultadoResponse = new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        assertEquals(1, engine.flushOutbox(rec.nextRetryAtMs));
        assertEquals("SENT", rec.state);
        assertEquals(0, transport.invocations);
    }

    @Test
    public void h04_transient503ReintentaYNoMuere() throws Exception {
        FakeStore db = new FakeStore();
        FakeHttp http = new FakeHttp();
        http.nextResultadoResponse = new GatewayApiClient.HttpResponse(503,
                "{\"success\":false,\"code\":\"HTTP_503\"}");
        SequentialDispatchEngine engine = newEngine(new FakeConfigStore(), db, http, new CountingTransport());

        assertTrue(db.enqueueReport("msg-t", "lease-f101", payload("ENVIADO"), "ENVIADO", 100L, 100L));
        assertEquals(0, engine.flushOutbox(1000L));
        GatewayLocalDb.OutboxRecord rec = db.byEstado("msg-t", "ENVIADO");
        assertEquals("PENDING", rec.state);
        assertEquals(1, rec.attempts);
        assertTrue(rec.lastError.startsWith("TRANSIENT:"));

        http.nextResultadoResponse = new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        assertEquals(1, engine.flushOutbox(rec.nextRetryAtMs));
        assertEquals("SENT", rec.state);
    }

    @Test
    public void h04_messageMissingDeadConDiagnosticoYRecuperacionExplicitaIdempotente() throws Exception {
        FakeStore db = new FakeStore();
        FakeHttp http = new FakeHttp();
        http.nextResultadoResponse = new GatewayApiClient.HttpResponse(404,
                "{\"success\":false,\"code\":\"SMS_MESSAGE_NOT_FOUND\"}");
        CountingTransport transport = new CountingTransport();
        SequentialDispatchEngine engine = newEngine(new FakeConfigStore(), db, http, transport);

        assertTrue(db.enqueueReport("msg-404", "lease-f101", payload("ENVIADO"), "ENVIADO", 100L, 100L));
        assertEquals(0, engine.flushOutbox(1000L));

        GatewayLocalDb.OutboxRecord rec = db.byEstado("msg-404", "ENVIADO");
        assertEquals("DEAD", rec.state);
        assertEquals("intentos persistidos al morir", 1, rec.attempts);
        assertEquals("MESSAGE_MISSING:SMS_MESSAGE_NOT_FOUND", rec.lastError);
        assertEquals("un DEAD recuperado", 1, engine.recoverAllDeadReports(2000L));
        // recoverAllDeadReports ya lo recuperó: PENDING, attempts=0, traza conservada.
        assertEquals("PENDING", rec.state);
        assertEquals(0, rec.attempts);
        assertTrue(rec.lastError.startsWith("RECOVERED_FROM_DEAD:MESSAGE_MISSING:"));

        // Idempotencia: segunda recuperación explícita es no-op.
        assertFalse(engine.recoverDeadReport(rec.id, 3000L));

        http.nextResultadoResponse = new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        assertEquals(1, engine.flushOutbox(4000L));
        assertEquals("SENT", rec.state);
        assertEquals("el Outbox nunca reenvía el SMS", 0, transport.invocations);
        assertTrue("sin registros de despacho", db.records.isEmpty());
    }

    @Test
    public void h04_identity403MuereComoIdentitySinReintentoInfinito() throws Exception {
        FakeStore db = new FakeStore();
        FakeHttp http = new FakeHttp();
        http.nextResultadoResponse = new GatewayApiClient.HttpResponse(403,
                "{\"success\":false,\"code\":\"GATEWAY_REVOKED\"}");
        SequentialDispatchEngine engine = newEngine(new FakeConfigStore(), db, http, new CountingTransport());

        assertTrue(db.enqueueReport("msg-id", "lease-f101", payload("ENVIADO"), "ENVIADO", 100L, 100L));
        assertEquals(0, engine.flushOutbox(1000L));

        GatewayLocalDb.OutboxRecord rec = db.byEstado("msg-id", "ENVIADO");
        assertEquals("DEAD", rec.state);
        assertEquals(1, rec.attempts);
        assertEquals("IDENTITY:GATEWAY_REVOKED", rec.lastError);

        // Sin recuperación explícita, flush posteriores no lo reintentan.
        http.nextResultadoResponse = new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        assertEquals(0, engine.flushOutbox(rec.nextRetryAtMs + 100000L));
        assertEquals("DEAD", rec.state);
    }

    private static GatewayLocalDb.OutboxRecord outboxRecord(long id, String uuid, String estado) {
        GatewayLocalDb.OutboxRecord rec = new GatewayLocalDb.OutboxRecord();
        rec.id = id;
        rec.mensajeUuid = uuid;
        rec.eventKey = uuid + ":" + estado;
        rec.estadoResultado = estado;
        rec.leaseToken = "lease-f103";
        rec.payloadJson = "{\"estado\":\"" + estado + "\"}";
        rec.state = "PENDING";
        rec.attempts = 0;
        rec.nextRetryAtMs = 0L;
        rec.createdAtMs = id;
        rec.updatedAtMs = id;
        return rec;
    }

    @Test
    public void f103_orderTotalMasDe32EventosAgrupaPorMensajeEnviadoAntes() {
        List<GatewayLocalDb.OutboxRecord> due = new ArrayList<>();
        for (int i = 0; i < 40; i++) {
            String uuid = String.format("msg-f103-%02d", i);
            // ENTREGADO se inserta/numera antes que ENVIADO a propósito.
            due.add(outboxRecord(1000L + i * 2L, uuid, "ENTREGADO"));
            due.add(outboxRecord(1000L + i * 2L + 1L, uuid, "ENVIADO"));
        }
        Collections.shuffle(due, new Random(42L));

        SequentialDispatchEngine.sortDueReportsForOrdering(due);

        assertEquals(80, due.size());
        Map<String, Integer> posEnviado = new HashMap<>();
        Map<String, Integer> posEntregado = new HashMap<>();
        for (int i = 0; i < due.size(); i++) {
            GatewayLocalDb.OutboxRecord rec = due.get(i);
            if ("ENVIADO".equals(rec.estadoResultado)) posEnviado.put(rec.mensajeUuid, i);
            if ("ENTREGADO".equals(rec.estadoResultado)) posEntregado.put(rec.mensajeUuid, i);
        }
        for (int i = 0; i < 40; i++) {
            String uuid = String.format("msg-f103-%02d", i);
            assertTrue(uuid + ": ENVIADO antes que ENTREGADO",
                    posEnviado.get(uuid) < posEntregado.get(uuid));
            assertEquals(uuid + ": eventos contiguos",
                    (int) posEnviado.get(uuid) + 1, (int) posEntregado.get(uuid));
        }
        assertEquals("msg-f103-00", due.get(0).mensajeUuid);
        assertEquals("ENVIADO", due.get(0).estadoResultado);
        assertEquals("ENTREGADO", due.get(1).estadoResultado);
        assertEquals("msg-f103-01", due.get(2).mensajeUuid);
    }

    @Test
    public void f103_entregadoConEnviadoDeadEscalaADeadYRecuperaEnOrden() throws Exception {
        FakeStore db = new FakeStore();
        FakeHttp http = new FakeHttp();
        CountingTransport transport = new CountingTransport();
        SequentialDispatchEngine engine = newEngine(new FakeConfigStore(), db, http, transport);

        assertTrue(db.enqueueReport("msg-dead-sibling", "lease-f101", payload("ENVIADO"), "ENVIADO", 100L, 100L));
        assertTrue(db.enqueueReport("msg-dead-sibling", "lease-f101", payload("ENTREGADO"), "ENTREGADO", 100L, 100L));
        GatewayLocalDb.OutboxRecord enviado = db.byEstado("msg-dead-sibling", "ENVIADO");
        GatewayLocalDb.OutboxRecord entregado = db.byEstado("msg-dead-sibling", "ENTREGADO");
        assertTrue(db.markReportDead(enviado.id, 8, "TRANSIENT:HTTP_503", 500L));

        assertEquals(0, engine.flushOutbox(1000L));
        assertEquals("ENTREGADO no debe reportarse con ENVIADO DEAD", 0, http.resultadoBodies.size());
        assertEquals("DEAD", entregado.state);
        assertEquals("sin intentos de reporte consumidos al escalar", 0, entregado.attempts);
        assertEquals("ORDER_DEPENDENT:WAITING_FOR_ENVIADO_DEAD_SIBLING", entregado.lastError);
        assertEquals(0, transport.invocations);

        assertEquals("ambos DEAD recuperables explícitamente", 2, engine.recoverAllDeadReports(2000L));
        assertEquals(2, engine.flushOutbox(2000L));
        assertEquals(2, http.resultadoBodies.size());
        assertTrue("primero ENVIADO tras recuperar", http.resultadoBodies.get(0).contains("\"ENVIADO\""));
        assertTrue("después ENTREGADO tras recuperar", http.resultadoBodies.get(1).contains("\"ENTREGADO\""));
        assertEquals("SENT", enviado.state);
        assertEquals("SENT", entregado.state);
        assertEquals("el Outbox nunca reenvía el SMS", 0, transport.invocations);
    }

    @Test
    public void h04_transientAgotaIntentosYMuereConDiagnostico() throws Exception {
        FakeStore db = new FakeStore();
        FakeHttp http = new FakeHttp();
        http.nextResultadoResponse = new GatewayApiClient.HttpResponse(503,
                "{\"success\":false,\"code\":\"HTTP_503\"}");
        SequentialDispatchEngine engine = newEngine(new FakeConfigStore(), db, http, new CountingTransport());

        assertTrue(db.enqueueReport("msg-x", "lease-f101", payload("ENVIADO"), "ENVIADO", 100L, 100L));
        GatewayLocalDb.OutboxRecord rec = db.byEstado("msg-x", "ENVIADO");
        rec.attempts = 7;

        assertEquals(0, engine.flushOutbox(1000L));
        assertEquals("DEAD", rec.state);
        assertEquals("attempts=8 persistidos", 8, rec.attempts);
        assertTrue(rec.lastError.startsWith("TRANSIENT:"));
    }
}
