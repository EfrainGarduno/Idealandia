package mx.com.idealandia.app.gateway;

import org.json.JSONObject;
import org.junit.Test;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.Set;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/**
 * Fase 10.4 — Regresión C1 (ENTREGA_FALLIDA) sobre SequentialDispatchEngine real
 * en JVM: reconcileOutbox tras reinicio, orden total ENVIADO -> ENTREGA_FALLIDA,
 * espera sin consumir intentos tras ENVIADO en backoff y escalada a DEAD cuando
 * el hermano ENVIADO está DEAD. El transporte SMS cuenta invocaciones: el
 * Outbox jamás debe reenviar el SMS por esta vía.
 *
 * Alcance declarado: JVM con fakes. La rama de SmsCallbackHandler que encola
 * ENTREGA_FALLIDA requiere SQLite real (instrumentada/emulador) y se declara
 * pendiente de ese nivel; aquí se verifica el motor que la drena/reconcilia.
 */
public class SequentialDispatchEngineEntregaFallidaF104Test {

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

        synchronized void addDispatch(GatewayLocalDb.DispatchRecord rec) {
            records.put(rec.mensajeUuid, rec);
        }

        @Override
        public synchronized List<GatewayLocalDb.DispatchRecord> findDispatchesByStates(String... states) {
            Set<String> wanted = new HashSet<>(Arrays.asList(states));
            List<GatewayLocalDb.DispatchRecord> out = new ArrayList<>();
            for (GatewayLocalDb.DispatchRecord rec : records.values()) {
                if (wanted.contains(rec.state)) out.add(rec);
            }
            return out;
        }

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

        @Override
        public GatewayApiClient.HttpResponse post(String url, Map<String, String> headers, String jsonBody, int ct, int rt) {
            if (url.endsWith("/resultado")) {
                resultadoBodies.add(jsonBody);
                return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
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

    private static JSONObject payloadEntregaFallida() throws Exception {
        JSONObject p = new JSONObject();
        p.put("lease_token", "lease-f104");
        p.put("estado", "ENTREGA_FALLIDA");
        p.put("error_codigo", "DELIVERED_CALLBACK_FAILED");
        p.put("error_detalle", "Callback DELIVERED fallido; SMS enviado, no entregado.");
        p.put("pre_send_failure", false);
        p.put("retryable", false);
        p.put("carrier_result_code", 4);
        return p;
    }

    private static JSONObject payload(String estado) throws Exception {
        JSONObject p = new JSONObject();
        p.put("lease_token", "lease-f104");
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

    private static GatewayLocalDb.DispatchRecord deliveryFailedDispatch(String uuid, String lease, int carrier) {
        GatewayLocalDb.DispatchRecord rec = new GatewayLocalDb.DispatchRecord();
        rec.mensajeUuid = uuid;
        rec.state = "DELIVERY_FAILED";
        rec.leaseToken = lease;
        rec.subIdUsado = 1;
        rec.carrierResultCode = carrier;
        rec.errorCodigo = "DELIVERED_CALLBACK_FAILED";
        rec.errorDetalle = "Callback DELIVERED fallido; SMS enviado, no entregado.";
        return rec;
    }

    @Test
    public void c1_reconcileTrasReinicioEncolaEnviadoYEntregaFallidaIdempotente() throws Exception {
        FakeStore db = new FakeStore();
        FakeHttp http = new FakeHttp();
        CountingTransport transport = new CountingTransport();
        SequentialDispatchEngine engine = newEngine(new FakeConfigStore(), db, http, transport);
        db.addDispatch(deliveryFailedDispatch("msg-c1-rec", "lease-f104", 4));

        assertEquals("reconcile encola ENVIADO + ENTREGA_FALLIDA", 2, engine.reconcileOutbox(1000L));
        GatewayLocalDb.OutboxRecord ef = db.byEstado("msg-c1-rec", "ENTREGA_FALLIDA");
        assertTrue(ef != null);
        assertEquals("msg-c1-rec:ENTREGA_FALLIDA", ef.eventKey);
        JSONObject efPayload = new JSONObject(ef.payloadJson);
        assertEquals("ENTREGA_FALLIDA", efPayload.getString("estado"));
        assertEquals("DELIVERED_CALLBACK_FAILED", efPayload.getString("error_codigo"));
        assertFalse(efPayload.getBoolean("pre_send_failure"));
        assertFalse(efPayload.getBoolean("retryable"));
        assertEquals(4, efPayload.getInt("carrier_result_code"));
        assertTrue(db.byEstado("msg-c1-rec", "ENVIADO") != null);

        assertEquals("segundo reconcile idempotente", 0, engine.reconcileOutbox(2000L));
        assertEquals(2, db.outbox.size());

        assertEquals(2, engine.flushOutbox(3000L));
        assertTrue("primero ENVIADO", http.resultadoBodies.get(0).contains("\"ENVIADO\""));
        assertTrue("después ENTREGA_FALLIDA", http.resultadoBodies.get(1).contains("\"ENTREGA_FALLIDA\""));
        assertEquals("sin reenvío de SMS", 0, transport.invocations);
    }

    @Test
    public void c1_reconcileSinLeaseNoEncola() throws Exception {
        FakeStore db = new FakeStore();
        SequentialDispatchEngine engine = newEngine(new FakeConfigStore(), db, new FakeHttp(), new CountingTransport());
        db.addDispatch(deliveryFailedDispatch("msg-c1-nolease", null, 4));

        assertEquals(0, engine.reconcileOutbox(1000L));
        assertTrue("sin lease no hay eventos fabricados", db.outbox.isEmpty());
    }

    @Test
    public void c1_entregaFallidaEsperaEnviadoEnBackoffSinConsumirIntentos() throws Exception {
        FakeStore db = new FakeStore();
        FakeHttp http = new FakeHttp();
        CountingTransport transport = new CountingTransport();
        SequentialDispatchEngine engine = newEngine(new FakeConfigStore(), db, http, transport);

        assertTrue(db.enqueueReport("msg-c1-wait", "lease-f104", payload("ENVIADO"), "ENVIADO", 100L, 100000L));
        assertTrue(db.enqueueReport("msg-c1-wait", "lease-f104", payloadEntregaFallida(), "ENTREGA_FALLIDA", 100L, 100L));

        assertEquals(0, engine.flushOutbox(1000L));
        assertEquals("ENTREGA_FALLIDA no debe intentarse antes que ENVIADO", 0, http.resultadoBodies.size());
        GatewayLocalDb.OutboxRecord ef = db.byEstado("msg-c1-wait", "ENTREGA_FALLIDA");
        assertEquals("PENDING", ef.state);
        assertEquals("la espera por orden no consume intentos", 0, ef.attempts);
        assertEquals("WAITING_FOR_ENVIADO", ef.lastError);

        db.byEstado("msg-c1-wait", "ENVIADO").nextRetryAtMs = 1000L;
        assertEquals(2, engine.flushOutbox(Math.max(1000L, ef.nextRetryAtMs)));
        assertTrue("primero ENVIADO", http.resultadoBodies.get(0).contains("\"ENVIADO\""));
        assertTrue("después ENTREGA_FALLIDA", http.resultadoBodies.get(1).contains("\"ENTREGA_FALLIDA\""));
        assertEquals("SENT", ef.state);
        assertEquals(0, transport.invocations);
    }

    @Test
    public void c1_entregaFallidaConEnviadoDeadEscalaADeadYReconcileNoReencolaCiego() throws Exception {
        FakeStore db = new FakeStore();
        FakeHttp http = new FakeHttp();
        CountingTransport transport = new CountingTransport();
        SequentialDispatchEngine engine = newEngine(new FakeConfigStore(), db, http, transport);
        db.addDispatch(deliveryFailedDispatch("msg-c1-dead", "lease-f104", 4));

        assertTrue(db.enqueueReport("msg-c1-dead", "lease-f104", payload("ENVIADO"), "ENVIADO", 100L, 100L));
        assertTrue(db.enqueueReport("msg-c1-dead", "lease-f104", payloadEntregaFallida(), "ENTREGA_FALLIDA", 100L, 100L));
        GatewayLocalDb.OutboxRecord enviado = db.byEstado("msg-c1-dead", "ENVIADO");
        GatewayLocalDb.OutboxRecord ef = db.byEstado("msg-c1-dead", "ENTREGA_FALLIDA");
        assertTrue(db.markReportDead(enviado.id, 8, "TRANSIENT:HTTP_503", 500L));

        // Reconcile no re-encola eventos existentes (DEAD incluido) ciegamente.
        assertEquals(0, engine.reconcileOutbox(1000L));
        assertEquals(2, db.outbox.size());

        assertEquals(0, engine.flushOutbox(1000L));
        assertEquals("ENTREGA_FALLIDA no debe reportarse con ENVIADO DEAD", 0, http.resultadoBodies.size());
        assertEquals("DEAD", ef.state);
        assertEquals("sin intentos consumidos al escalar", 0, ef.attempts);
        assertEquals("ORDER_DEPENDENT:WAITING_FOR_ENVIADO_DEAD_SIBLING", ef.lastError);
        assertEquals(0, transport.invocations);

        assertEquals("ambos DEAD recuperables explícitamente", 2, engine.recoverAllDeadReports(2000L));
        assertEquals(2, engine.flushOutbox(2000L));
        assertTrue("primero ENVIADO tras recuperar", http.resultadoBodies.get(0).contains("\"ENVIADO\""));
        assertTrue("después ENTREGA_FALLIDA tras recuperar", http.resultadoBodies.get(1).contains("\"ENTREGA_FALLIDA\""));
        assertEquals("SENT", enviado.state);
        assertEquals("SENT", ef.state);
        assertEquals(0, transport.invocations);
    }

    @Test
    public void c1_flushEntregaFallidaConEnviadoYaSentReportaSinReenvio() throws Exception {
        FakeStore db = new FakeStore();
        FakeHttp http = new FakeHttp();
        CountingTransport transport = new CountingTransport();
        SequentialDispatchEngine engine = newEngine(new FakeConfigStore(), db, http, transport);

        assertTrue(db.enqueueReport("msg-c1-only", "lease-f104", payload("ENVIADO"), "ENVIADO", 100L, 100L));
        assertTrue(db.enqueueReport("msg-c1-only", "lease-f104", payloadEntregaFallida(), "ENTREGA_FALLIDA", 100L, 100L));
        assertTrue(db.markReportSent(db.byEstado("msg-c1-only", "ENVIADO").id, 500L));

        assertEquals(1, engine.flushOutbox(1000L));
        assertEquals("SENT", db.byEstado("msg-c1-only", "ENTREGA_FALLIDA").state);
        assertTrue(http.resultadoBodies.get(0).contains("\"ENTREGA_FALLIDA\""));
        assertEquals("el Outbox nunca reenvía el SMS", 0, transport.invocations);
    }

    private static GatewayLocalDb.OutboxRecord outboxRecord(long id, String uuid, String estado) {
        GatewayLocalDb.OutboxRecord rec = new GatewayLocalDb.OutboxRecord();
        rec.id = id;
        rec.mensajeUuid = uuid;
        rec.eventKey = uuid + ":" + estado;
        rec.estadoResultado = estado;
        rec.leaseToken = "lease-f104";
        rec.payloadJson = "{\"estado\":\"" + estado + "\"}";
        rec.state = "PENDING";
        rec.attempts = 0;
        rec.nextRetryAtMs = 0L;
        rec.createdAtMs = id;
        rec.updatedAtMs = id;
        return rec;
    }

    @Test
    public void c1_ordenTotalMasDe32AgrupaEnviadoEntregaFallidaEntregado() {
        List<GatewayLocalDb.OutboxRecord> due = new ArrayList<>();
        for (int i = 0; i < 40; i++) {
            String uuid = String.format("msg-c1-%02d", i);
            // Inserción invertida a propósito: ENTREGADO, ENTREGA_FALLIDA, ENVIADO.
            due.add(outboxRecord(3000L + i * 3L, uuid, "ENTREGADO"));
            due.add(outboxRecord(3000L + i * 3L + 1L, uuid, "ENTREGA_FALLIDA"));
            due.add(outboxRecord(3000L + i * 3L + 2L, uuid, "ENVIADO"));
        }
        Collections.shuffle(due, new Random(104L));

        SequentialDispatchEngine.sortDueReportsForOrdering(due);

        assertEquals(120, due.size());
        Map<String, Integer> posEnviado = new HashMap<>();
        Map<String, Integer> posEf = new HashMap<>();
        Map<String, Integer> posEntregado = new HashMap<>();
        for (int i = 0; i < due.size(); i++) {
            GatewayLocalDb.OutboxRecord rec = due.get(i);
            if ("ENVIADO".equals(rec.estadoResultado)) posEnviado.put(rec.mensajeUuid, i);
            if ("ENTREGA_FALLIDA".equals(rec.estadoResultado)) posEf.put(rec.mensajeUuid, i);
            if ("ENTREGADO".equals(rec.estadoResultado)) posEntregado.put(rec.mensajeUuid, i);
        }
        for (int i = 0; i < 40; i++) {
            String uuid = String.format("msg-c1-%02d", i);
            assertTrue(uuid + ": ENVIADO antes que ENTREGA_FALLIDA",
                    posEnviado.get(uuid) < posEf.get(uuid));
            assertTrue(uuid + ": ENTREGA_FALLIDA antes que ENTREGADO",
                    posEf.get(uuid) < posEntregado.get(uuid));
            assertEquals(uuid + ": eventos contiguos",
                    (int) posEnviado.get(uuid) + 1, (int) posEf.get(uuid));
            assertEquals(uuid + ": eventos contiguos",
                    (int) posEf.get(uuid) + 1, (int) posEntregado.get(uuid));
        }
        assertEquals("msg-c1-00", due.get(0).mensajeUuid);
        assertEquals("ENVIADO", due.get(0).estadoResultado);
        assertEquals("ENTREGA_FALLIDA", due.get(1).estadoResultado);
        assertEquals("ENTREGADO", due.get(2).estadoResultado);
    }
}
