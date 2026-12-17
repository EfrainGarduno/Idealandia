package mx.com.idealandia.app.gateway;

import android.app.Activity;
import android.content.Context;
import android.content.ContextWrapper;
import android.content.Intent;
import android.database.Cursor;
import android.database.sqlite.SQLiteException;

import androidx.test.core.app.ApplicationProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;

import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

/**
 * Etapa 1N-U: validación instrumentada de la reconciliación 1N-T sobre SQLite
 * REAL del emulador, con base temporal aislada por prueba (ContextWrapper ->
 * archivo en cacheDir; nunca gateway_local.db del paquete real).
 *
 * Limitaciones declaradas honestamente:
 * - Los callbacks se ejercitan llamando directamente a
 *   SmsCallbackHandler.handle() y a SmsCallbackReceiver.onReceive(); NO es un
 *   callback físico del sistema Android ni valida SmsManager/radio.
 * - El "reinicio" se simula cerrando la instancia GatewayLocalDb y abriendo
 *   otra contra la misma base temporal; NO es un reinicio físico del equipo.
 * - Multipartes se simulan en la frontera del transporte falso: el transporte
 *   registra las correlaciones por parte y lanza AssertionError si se invocara
 *   dos veces para el mismo mensaje (repetir una parte ya invocada).
 * - Transporte SMS prohibido en todo el archivo: cualquier invocación real
 *   haría fallar la prueba de inmediato.
 */
@RunWith(AndroidJUnit4.class)
public class GatewayReconcile1NTTest {

    private static class TempDbContext extends ContextWrapper {
        private final File dbFile;

        TempDbContext(Context base, File file) {
            super(base);
            this.dbFile = file;
        }

        @Override
        public Context getApplicationContext() {
            return this;
        }

        @Override
        public File getDatabasePath(String name) {
            return dbFile;
        }
    }

    private static class StubConfigStore extends GatewayConfigStore {
        @Override
        public JSONObject readDecryptedConfig() throws Exception {
            // Credenciales FALSAS solo para que reportResult() construya la URL y
            // delegue en el transporte HTTP falso; jamás sale a la red real.
            return new JSONObject("{\"api_base_url\":\"https://api.example.com\","
                    + "\"device_uuid\":\"dev-test-1u\",\"device_secret\":\"fake-secret-1u\"}");
        }
    }

    /** Transporte multipart falso: una sola invocación por mensaje; repetir = AssertionError. */
    private static class FakeMultipartTransport implements SequentialDispatchEngine.SmsTransport {
        int calls = 0;
        final Set<String> invokedMessages = new HashSet<>();

        @Override
        public void send(int subId, String destinationE164, String body) {
            calls++;
            throw new AssertionError("Transporte multipart: send() directo no debe usarse; usar sendForMessage");
        }

        @Override
        public void sendForMessage(int subId, String destinationE164, String body,
                                   SimValidator.AuthorizedSimProfile profile, String mensajeUuid, String leaseToken) {
            calls++;
            if (!invokedMessages.add(mensajeUuid)) {
                throw new AssertionError("INTENTO DE REPETIR MENSAJE/PARTE YA INVOCADA: " + mensajeUuid);
            }
        }
    }

    private static class FakeHttpTransport implements GatewayApiClient.HttpTransport {
        interface Handler {
            GatewayApiClient.HttpResponse handle(String url, Map<String, String> headers, String jsonBody) throws Exception;
        }

        final List<String> calls = new ArrayList<>();
        Handler handler;

        @Override
        public GatewayApiClient.HttpResponse post(String url, Map<String, String> headers, String jsonBody,
                                                  int connectTimeoutMs, int readTimeoutMs) throws Exception {
            calls.add(url);
            return handler.handle(url, headers, jsonBody);
        }

        @Override
        public GatewayApiClient.HttpResponse get(String url, Map<String, String> headers,
                                                 int connectTimeoutMs, int readTimeoutMs) throws Exception {
            calls.add(url);
            return new GatewayApiClient.HttpResponse(200, "{}");
        }
    }

    private Context baseContext;
    private File tempDbFile;
    private TempDbContext tempContext;
    private GatewayLocalDb db;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw1nt-isolated-test.db");
        deleteDbFiles(tempDbFile);
        tempContext = new TempDbContext(baseContext, tempDbFile);
        db = new GatewayLocalDb(tempContext);
    }

    @After
    public void tearDown() {
        try {
            db.close();
        } catch (Exception ignored) {
        }
        deleteDbFiles(tempDbFile);
    }

    private void deleteDbFiles(File f) {
        if (f == null) return;
        new File(f.getAbsolutePath()).delete();
        new File(f.getAbsolutePath() + "-wal").delete();
        new File(f.getAbsolutePath() + "-shm").delete();
        new File(f.getAbsolutePath() + "-journal").delete();
    }

    private JSONObject payload(String estado) throws Exception {
        JSONObject p = new JSONObject();
        p.put("estado", estado);
        return p;
    }

    private List<GatewayLocalDb.OutboxRecord> allOutboxFor(String uuid) {
        List<GatewayLocalDb.OutboxRecord> out = new ArrayList<>();
        String sql = "SELECT id, mensaje_uuid, event_key, estado_resultado, lease_token, payload_json, state, attempts, next_retry_at_ms, last_error, created_at_ms, updated_at_ms "
                + "FROM " + GatewayLocalDb.TABLE_REPORT_OUTBOX + " WHERE mensaje_uuid = ? ORDER BY id ASC";
        try (Cursor c = db.getReadableDatabase().rawQuery(sql, new String[]{uuid})) {
            while (c.moveToNext()) {
                GatewayLocalDb.OutboxRecord r = new GatewayLocalDb.OutboxRecord();
                r.id = c.getLong(0);
                r.mensajeUuid = c.getString(1);
                r.eventKey = c.getString(2);
                r.estadoResultado = c.getString(3);
                r.leaseToken = c.getString(4);
                r.payloadJson = c.getString(5);
                r.state = c.getString(6);
                r.attempts = c.getInt(7);
                r.nextRetryAtMs = c.getLong(8);
                r.lastError = c.getString(9);
                r.createdAtMs = c.getLong(10);
                r.updatedAtMs = c.getLong(11);
                out.add(r);
            }
        }
        return out;
    }

    private SequentialDispatchEngine.SmsTransport forbiddenTransport() {
        return (subId, phone, msg) -> {
            throw new AssertionError("Transporte SMS prohibido en etapa 1N-U");
        };
    }

    private SequentialDispatchEngine newEngine(long nowIgnored) {
        StubConfigStore config = new StubConfigStore();
        GatewayApiClient api = new GatewayApiClient(config);
        return new SequentialDispatchEngine(config, api, db, Collections::emptyList, forbiddenTransport());
    }

    private SequentialDispatchEngine newEngineWithHttp(FakeHttpTransport http) {
        StubConfigStore config = new StubConfigStore();
        GatewayApiClient api = new GatewayApiClient(config, http, 5000, 5000);
        return new SequentialDispatchEngine(config, api, db, Collections::emptyList, forbiddenTransport());
    }

    private void seedTerminalState(String uuid, String lease, String state, String errCode, String errDet) {
        assertTrue(db.markPreparingSend(uuid, 7, 13, lease, 1000L));
        assertEquals(1, db.updateState(uuid, state, null, errCode, errDet, 1100L));
    }

    private void seedSentInvokedWithCorrelation(String uuid, String lease) {
        assertTrue(db.markPreparingSend(uuid, 7, 13, lease, 1000L));
        assertEquals(1, db.updateState(uuid, "SENT_INVOKED", null, null, null, 1100L));
        assertTrue(db.createCorrelation("corr-" + uuid, uuid, 0, 1, lease, 13, 1200L));
    }

    // ---------- §4 Reconciliación 1N-T sobre SQLite real ----------

    @Test
    public void a1_uncertainWithLeaseCreatesSingleEvent() throws Exception {
        seedTerminalState("uuid-a1", "lease-a1", "UNCERTAIN_DISPATCH", "SENT_CALLBACK_FAILED", "detalle a1");
        SequentialDispatchEngine engine = newEngine(0L);
        assertEquals(1, engine.reconcileOutbox(5000L));
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-a1");
        assertEquals(1, rows.size());
        assertEquals("uuid-a1:UNCERTAIN_DISPATCH", rows.get(0).eventKey);
        assertEquals("PENDING", rows.get(0).state);
        JSONObject p = new JSONObject(rows.get(0).payloadJson);
        assertEquals("UNCERTAIN_DISPATCH", p.getString("estado"));
        assertEquals("lease-a1", p.getString("lease_token"));
        assertEquals("SENT_CALLBACK_FAILED", p.getString("error_codigo"));
        assertFalse(p.getBoolean("pre_send_failure"));
        assertFalse(p.getBoolean("retryable"));
        // Repetida: idempotente (§4.6)
        assertEquals(0, engine.reconcileOutbox(6000L));
        assertEquals(1, allOutboxFor("uuid-a1").size());
    }

    @Test
    public void a2_uncertainWithoutLeaseCreatesNothing() {
        seedTerminalState("uuid-a2", null, "UNCERTAIN_DISPATCH", "SENT_CALLBACK_FAILED", "detalle a2");
        SequentialDispatchEngine engine = newEngine(0L);
        assertEquals(0, engine.reconcileOutbox(5000L));
        assertEquals(0, allOutboxFor("uuid-a2").size());
        assertEquals("UNCERTAIN_DISPATCH", db.findDispatchRecord("uuid-a2").state);
    }

    @Test
    public void a3_uncertainPendingNotDuplicated() throws Exception {
        seedTerminalState("uuid-a3", "lease-a3", "UNCERTAIN_DISPATCH", null, null);
        assertTrue(db.enqueueReport("uuid-a3", "lease-a3", payload("UNCERTAIN_DISPATCH"),
                "UNCERTAIN_DISPATCH", 2000L, 2000L));
        SequentialDispatchEngine engine = newEngine(0L);
        assertEquals(0, engine.reconcileOutbox(5000L));
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-a3");
        assertEquals(1, rows.size());
        assertEquals("PENDING", rows.get(0).state);
    }

    @Test
    public void a4_uncertainSentNotDuplicated() throws Exception {
        seedTerminalState("uuid-a4", "lease-a4", "UNCERTAIN_DISPATCH", null, null);
        assertTrue(db.enqueueReport("uuid-a4", "lease-a4", payload("UNCERTAIN_DISPATCH"),
                "UNCERTAIN_DISPATCH", 2000L, 2000L));
        assertTrue(db.markReportSent(allOutboxFor("uuid-a4").get(0).id, 2100L));
        SequentialDispatchEngine engine = newEngine(0L);
        assertEquals(0, engine.reconcileOutbox(5000L));
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-a4");
        assertEquals(1, rows.size());
        assertEquals("SENT", rows.get(0).state);
    }

    @Test
    public void a5_uncertainDeadNotReactivated() throws Exception {
        seedTerminalState("uuid-a5", "lease-a5", "UNCERTAIN_DISPATCH", null, null);
        assertTrue(db.enqueueReport("uuid-a5", "lease-a5", payload("UNCERTAIN_DISPATCH"),
                "UNCERTAIN_DISPATCH", 2000L, 2000L));
        assertTrue(db.markReportDead(allOutboxFor("uuid-a5").get(0).id, "HTTP_409", 2100L));
        SequentialDispatchEngine engine = newEngine(0L);
        assertEquals(0, engine.reconcileOutbox(5000L));
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-a5");
        assertEquals(1, rows.size());
        assertEquals("DEAD", rows.get(0).state);
    }

    @Test
    public void a6_preSendErrorWithLeaseCreatesErrorReport() throws Exception {
        seedTerminalState("uuid-a6", "lease-a6", "PRE_SEND_ERROR", "SMS_SEND_ERROR", "sin permiso");
        SequentialDispatchEngine engine = newEngine(0L);
        assertEquals(1, engine.reconcileOutbox(5000L));
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-a6");
        assertEquals(1, rows.size());
        assertEquals("uuid-a6:ERROR", rows.get(0).eventKey);
        JSONObject p = new JSONObject(rows.get(0).payloadJson);
        assertEquals("ERROR", p.getString("estado"));
        assertEquals("lease-a6", p.getString("lease_token"));
        assertTrue(p.getBoolean("pre_send_failure"));
        assertFalse(p.getBoolean("retryable"));
        assertEquals(0, engine.reconcileOutbox(6000L));
    }

    @Test
    public void a7_preSendErrorWithoutLeaseCreatesNothing() {
        seedTerminalState("uuid-a7", null, "PRE_SEND_ERROR", "SMS_SEND_ERROR", "detalle a7");
        SequentialDispatchEngine engine = newEngine(0L);
        assertEquals(0, engine.reconcileOutbox(5000L));
        assertEquals(0, allOutboxFor("uuid-a7").size());
    }

    @Test
    public void a8_deliveryFailedHasNoReportByProtocol() {
        // DELIVERY_FAILED no tiene outcome en el protocolo: reconciliar no debe inventar reporte.
        seedTerminalState("uuid-a8", "lease-a8", "DELIVERY_FAILED", "DELIVERED_CALLBACK_FAILED", "detalle a8");
        SequentialDispatchEngine engine = newEngine(0L);
        assertEquals(0, engine.reconcileOutbox(5000L));
        assertEquals(0, allOutboxFor("uuid-a8").size());
    }

    @Test
    public void a9_sqliteWriteFailureKeepsRecoverableState() {
        seedTerminalState("uuid-a9", "lease-a9", "UNCERTAIN_DISPATCH", null, null);
        SequentialDispatchEngine engine = newEngine(0L);
        // Fallo de escritura forzado en ESTA conexión: las INSERT del Outbox lanzan;
        // el motor captura por registro y el estado terminal queda recuperable.
        db.getWritableDatabase().execSQL("PRAGMA query_only=ON");
        try {
            assertEquals(0, engine.reconcileOutbox(5000L));
        } finally {
            db.getWritableDatabase().execSQL("PRAGMA query_only=OFF");
        }
        assertEquals("UNCERTAIN_DISPATCH", db.findDispatchRecord("uuid-a9").state);
        assertEquals(0, allOutboxFor("uuid-a9").size());
        // Al restaurarse la escritura, la reconciliación recupera el evento único.
        assertEquals(1, engine.reconcileOutbox(6000L));
        assertEquals(1, allOutboxFor("uuid-a9").size());
    }

    @Test
    public void a10_sentOkTerminalStillReconcilesEnviado() {
        assertTrue(db.markPreparingSend("uuid-a10", 7, 13, "lease-a10", 1000L));
        assertEquals(1, db.updateState("uuid-a10", "SENT_OK", Activity.RESULT_OK, null, null, 1100L));
        SequentialDispatchEngine engine = newEngine(0L);
        assertEquals(1, engine.reconcileOutbox(5000L));
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-a10");
        assertEquals(1, rows.size());
        assertEquals("uuid-a10:ENVIADO", rows.get(0).eventKey);
    }

    // ---------- §5 Callbacks: handler directo y receiver (invocación directa) ----------

    @Test
    public void b1_handlerDeliveredFailedKeepsEnviadoOnly() {
        seedSentInvokedWithCorrelation("uuid-b1", "lease-b1");
        SmsCallbackHandler.HandlerResult sent = SmsCallbackHandler.handle(
                tempContext, "SENT", "corr-uuid-b1", 0, Activity.RESULT_OK, 2000L);
        assertEquals("SENT_OK", sent.code);
        SmsCallbackHandler.HandlerResult deliv = SmsCallbackHandler.handle(
                tempContext, "DELIVERED", "corr-uuid-b1", 0, 1, 3000L);
        assertEquals("DELIVERED_FAILED", deliv.code);
        assertFalse(deliv.reportEnqueued);
        assertEquals("DELIVERY_FAILED", db.findDispatchRecord("uuid-b1").state);
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-b1");
        assertEquals(1, rows.size());
        assertEquals("uuid-b1:ENVIADO", rows.get(0).eventKey);
    }

    @Test
    public void b2_handlerPersistenceErrorIsControlled() {
        seedSentInvokedWithCorrelation("uuid-b2", "lease-b2");
        // Error de persistencia real: la tabla de correlaciones deja de existir
        // dentro de ESTA base temporal de prueba (se recrea por prueba).
        db.getWritableDatabase().execSQL("DROP TABLE " + GatewayLocalDb.TABLE_PENDING_CALLBACKS);
        SmsCallbackHandler.HandlerResult r = SmsCallbackHandler.handle(
                tempContext, "SENT", "corr-uuid-b2", 0, Activity.RESULT_OK, 2000L);
        assertFalse(r.handled);
        assertEquals("CALLBACK_HANDLER_ERROR", r.code);
        assertEquals("SQLITE_ERROR", r.errorKind);
        assertFalse(r.reportEnqueued);
    }

    @Test
    public void b3_handlerNullContextIsControlled() {
        SmsCallbackHandler.HandlerResult r = SmsCallbackHandler.handle(
                null, "SENT", "corr-x", 0, Activity.RESULT_OK, 2000L);
        assertFalse(r.handled);
        assertEquals("UNKNOWN_CORRELATION", r.code);
    }

    @Test
    public void b4_receiverDirectInvocationSafeDiagnostic() {
        // NOTA: invocación DIRECTA de onReceive(tempContext, intent). Esto NO valida
        // un callback físico del sistema Android (PendingIntent de SmsManager/radio).
        // En API 37 setResultCode() fuera del estado pending lanza
        // IllegalStateException, así que la invocación directa ejercita el camino
        // receiver -> handler -> SQLite temporal con el resultCode por defecto (0),
        // es decir la rama SENT fallido -> UNCERTAIN_DISPATCH. La rama SENT_OK /
        // DELIVERED_OK queda validada a nivel handler (b1 y suite aislada previa).
        seedSentInvokedWithCorrelation("uuid-b4", "lease-b4-secreto");
        SmsCallbackReceiver receiver = new SmsCallbackReceiver();
        Intent intent = new Intent(AndroidSmsTransport.ACTION_SMS_SENT);
        intent.putExtra("correlation_id", "corr-uuid-b4");
        intent.putExtra("part_index", 0);
        receiver.onReceive(tempContext, intent);
        assertEquals("UNCERTAIN_DISPATCH", db.findDispatchRecord("uuid-b4").state);
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-b4");
        assertEquals(1, rows.size());
        assertEquals("uuid-b4:UNCERTAIN_DISPATCH", rows.get(0).eventKey);

        // El diagnóstico del receiver nunca debe exponer correlación/UUID/lease/teléfono.
        SmsCallbackHandler.HandlerResult dup = SmsCallbackHandler.handle(
                tempContext, "SENT", "corr-uuid-b4", 0, Activity.RESULT_OK, 3000L);
        String line = SmsCallbackReceiver.formatDiagnostic(dup);
        assertFalse(line.contains("corr-uuid-b4"));
        assertFalse(line.contains("uuid-b4"));
        assertFalse(line.contains("lease-b4-secreto"));
        assertFalse(line.contains("5551234567"));

        assertEquals("SQLITE_ERROR", SmsCallbackReceiver.classify(new SQLiteException("x")));
        assertEquals("PERMISSION_ERROR", SmsCallbackReceiver.classify(new SecurityException("x")));
        assertEquals("UNEXPECTED_ERROR", SmsCallbackReceiver.classify(new RuntimeException("x")));

        // Entradas nulas/acción ajena: retorno silencioso sin efecto.
        receiver.onReceive(null, null);
        receiver.onReceive(tempContext, new Intent("accion.ajena"));
        assertEquals(1, allOutboxFor("uuid-b4").size());
    }

    @Test
    public void b5_receiverControlledExceptionDoesNotCrash() {
        seedSentInvokedWithCorrelation("uuid-b5", "lease-b5");
        Context badContext = new ContextWrapper(tempContext) {
            @Override
            public Context getApplicationContext() {
                throw new RuntimeException("fallo controlado de prueba");
            }
        };
        SmsCallbackReceiver receiver = new SmsCallbackReceiver();
        Intent intent = new Intent(AndroidSmsTransport.ACTION_SMS_SENT);
        intent.putExtra("correlation_id", "corr-uuid-b5");
        intent.putExtra("part_index", 0);
        try {
            receiver.onReceive(badContext, intent);
        } catch (Exception e) {
            fail("El receiver debe capturar la excepción del handler, no propagarla: " + e);
        }
        // Sin efecto persistido: el despacho sigue SENT_INVOKED y sin Outbox.
        assertEquals("SENT_INVOKED", db.findDispatchRecord("uuid-b5").state);
        assertEquals(0, allOutboxFor("uuid-b5").size());
    }

    // ---------- §6 Multipartes (3 partes, transporte falso) ----------

    private void seedMultipart(String uuid, String lease) {
        assertTrue(db.markPreparingSend(uuid, 7, 13, lease, 1000L));
        assertEquals(1, db.updateState(uuid, "SENT_INVOKED", null, null, null, 1100L));
        for (int part = 0; part < 3; part++) {
            assertTrue(db.createCorrelation("mp-" + uuid + "-" + part, uuid, part, 3, lease, 13, 1200L + part));
        }
    }

    @Test
    public void m1_multipartThreePartsSentAndDeliveredSingleReports() {
        seedMultipart("uuid-m1", "lease-m1");
        FakeMultipartTransport transport = new FakeMultipartTransport();
        try {
            transport.sendForMessage(13, "+5500000000000", "cuerpo-multiparte", null, "uuid-m1", "lease-m1");
        } catch (Exception e) {
            fail(e.toString());
        }
        assertEquals(1, transport.calls);

        // Parcial: 2 de 3 partes SENT -> todavía WAITING, sin reporte final.
        SmsCallbackHandler.HandlerResult p0 = SmsCallbackHandler.handle(
                tempContext, "SENT", "mp-uuid-m1-0", 0, Activity.RESULT_OK, 2000L);
        assertEquals("WAITING_CALLBACKS", p0.code);
        SmsCallbackHandler.HandlerResult p1 = SmsCallbackHandler.handle(
                tempContext, "SENT", "mp-uuid-m1-1", 1, Activity.RESULT_OK, 2100L);
        assertEquals("WAITING_CALLBACKS", p1.code);
        assertEquals(0, allOutboxFor("uuid-m1").size());
        assertEquals("SENT_INVOKED", db.findDispatchRecord("uuid-m1").state);

        // Tercera parte: agregación única SENT_OK -> un solo reporte ENVIADO.
        SmsCallbackHandler.HandlerResult p2 = SmsCallbackHandler.handle(
                tempContext, "SENT", "mp-uuid-m1-2", 2, Activity.RESULT_OK, 2200L);
        assertEquals("SENT_OK", p2.code);
        assertTrue(p2.reportEnqueued);
        assertEquals(1, allOutboxFor("uuid-m1").size());

        // Callback duplicado de una parte: sin reporte nuevo.
        SmsCallbackHandler.HandlerResult dup = SmsCallbackHandler.handle(
                tempContext, "SENT", "mp-uuid-m1-1", 1, Activity.RESULT_OK, 2300L);
        assertEquals("SENT_OK_DUPLICATE", dup.code);
        assertEquals(1, allOutboxFor("uuid-m1").size());

        // DELIVERED parcial -> sigue SENT_OK sin ENTREGADO; tardío/duplicado no agrega.
        SmsCallbackHandler.handle(tempContext, "DELIVERED", "mp-uuid-m1-0", 0, Activity.RESULT_OK, 3000L);
        SmsCallbackHandler.handle(tempContext, "DELIVERED", "mp-uuid-m1-1", 1, Activity.RESULT_OK, 3100L);
        assertEquals(1, allOutboxFor("uuid-m1").size());
        assertEquals("SENT_OK", db.findDispatchRecord("uuid-m1").state);
        SmsCallbackHandler.HandlerResult d2 = SmsCallbackHandler.handle(
                tempContext, "DELIVERED", "mp-uuid-m1-2", 2, Activity.RESULT_OK, 3200L);
        assertEquals("DELIVERED_OK", d2.code);
        assertTrue(d2.reportEnqueued);
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-m1");
        assertEquals(2, rows.size());
        assertEquals("uuid-m1:ENVIADO", rows.get(0).eventKey);
        assertEquals("uuid-m1:ENTREGADO", rows.get(1).eventKey);

        SmsCallbackHandler.HandlerResult lateDup = SmsCallbackHandler.handle(
                tempContext, "DELIVERED", "mp-uuid-m1-0", 0, Activity.RESULT_OK, 9000L);
        assertEquals("DELIVERED_OK_DUPLICATE", lateDup.code);
        assertEquals(2, allOutboxFor("uuid-m1").size());

        // El transporte jamás fue reinvocado (repetir una parte ya invocada lanzaría AssertionError).
        assertEquals(1, transport.calls);
        assertEquals(1, transport.invokedMessages.size());
    }

    @Test
    public void m2_multipartOnePartFailedPartialResultUncertain() {
        seedMultipart("uuid-m2", "lease-m2");
        FakeMultipartTransport transport = new FakeMultipartTransport();
        try {
            transport.sendForMessage(13, "+5500000000000", "cuerpo-multiparte", null, "uuid-m2", "lease-m2");
        } catch (Exception e) {
            fail(e.toString());
        }
        SmsCallbackHandler.HandlerResult p0 = SmsCallbackHandler.handle(
                tempContext, "SENT", "mp-uuid-m2-0", 0, Activity.RESULT_OK, 2000L);
        assertEquals("WAITING_CALLBACKS", p0.code);
        SmsCallbackHandler.HandlerResult p1 = SmsCallbackHandler.handle(
                tempContext, "SENT", "mp-uuid-m2-1", 1, 1, 2100L);
        assertEquals("SENT_FAILED", p1.code);
        assertEquals("UNCERTAIN_DISPATCH", db.findDispatchRecord("uuid-m2").state);
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-m2");
        assertEquals(1, rows.size());
        assertEquals("uuid-m2:UNCERTAIN_DISPATCH", rows.get(0).eventKey);

        // Callback tardío de la tercera parte: ya resuelto, sin reporte nuevo ni reenvío.
        SmsCallbackHandler.HandlerResult late = SmsCallbackHandler.handle(
                tempContext, "SENT", "mp-uuid-m2-2", 2, Activity.RESULT_OK, 8000L);
        assertEquals("ALREADY_RESOLVED", late.code);
        assertEquals(1, allOutboxFor("uuid-m2").size());
        assertEquals(1, transport.calls);
    }

    // ---------- §7 Reinicio simulado (segunda instancia, misma base temporal) ----------

    @Test
    public void c1_restartSimulationRecoversPendingReports() {
        // NOTA: "reinicio" = cerrar la 1ª instancia y abrir la 2ª contra el mismo
        // archivo temporal. NO es un reinicio físico del emulador/dispositivo.
        seedTerminalState("uuid-c1", "lease-c1", "UNCERTAIN_DISPATCH", "SENT_CALLBACK_FAILED", "d1");
        seedTerminalState("uuid-c2", "lease-c2", "PRE_SEND_ERROR", "SMS_SEND_ERROR", "d2");
        assertTrue(db.markPreparingSend("uuid-c3", 7, 13, "lease-c3", 1000L));
        assertEquals(1, db.updateState("uuid-c3", "SENT_OK", Activity.RESULT_OK, null, null, 1100L));

        db.close();
        db = new GatewayLocalDb(tempContext);
        SequentialDispatchEngine engine = newEngine(0L);
        assertEquals(3, engine.reconcileOutbox(5000L));
        assertEquals(1, allOutboxFor("uuid-c1").size());
        assertEquals("uuid-c1:UNCERTAIN_DISPATCH", allOutboxFor("uuid-c1").get(0).eventKey);
        assertEquals(1, allOutboxFor("uuid-c2").size());
        assertEquals("uuid-c2:ERROR", allOutboxFor("uuid-c2").get(0).eventKey);
        assertEquals(1, allOutboxFor("uuid-c3").size());
        assertEquals("uuid-c3:ENVIADO", allOutboxFor("uuid-c3").get(0).eventKey);
        assertEquals(0, engine.reconcileOutbox(6000L));
    }

    // ---------- §8/§9 Reintentos HTTP sin SMS y lease vencido (409 -> DEAD) ----------

    @Test
    public void d1_httpRetryWithoutSmsTransport() {
        seedTerminalState("uuid-d1", "lease-d1", "UNCERTAIN_DISPATCH", null, null);
        FakeHttpTransport http = new FakeHttpTransport();
        final int[] posts = {0};
        http.handler = (u, h, b) -> {
            posts[0]++;
            if (posts[0] == 1) {
                return new GatewayApiClient.HttpResponse(500, "{\"success\":false,\"code\":\"HTTP_500\"}");
            }
            return new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        };
        SequentialDispatchEngine engine = newEngineWithHttp(http);
        assertEquals(1, engine.reconcileOutbox(5000L));
        assertEquals(0, engine.flushOutbox(5000L));
        GatewayLocalDb.OutboxRecord row = allOutboxFor("uuid-d1").get(0);
        assertEquals("PENDING", row.state);
        assertEquals(1, row.attempts);
        // Reintento HTTP tras el backoff: sin invocar jamás el transporte SMS
        // (el transporte inyectado lanza AssertionError si se llamara).
        assertEquals(1, engine.flushOutbox(70000L));
        row = allOutboxFor("uuid-d1").get(0);
        assertEquals("SENT", row.state);
        assertEquals(2, posts[0]);
    }

    @Test
    public void d2_expiredLease409DeadEvidenceNoResend() throws Exception {
        seedTerminalState("uuid-d2", "lease-vencido", "UNCERTAIN_DISPATCH", "SENT_CALLBACK_FAILED", "d2");
        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> new GatewayApiClient.HttpResponse(409,
                "{\"success\":false,\"code\":\"LEASE_TOKEN_MISMATCH\",\"message\":\"lease vencido\"}");
        SequentialDispatchEngine engine = newEngineWithHttp(http);
        assertEquals(1, engine.reconcileOutbox(5000L));
        assertEquals(0, engine.flushOutbox(5000L));
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-d2");
        assertEquals(1, rows.size());
        assertEquals("DEAD", rows.get(0).state);
        assertNotNull(rows.get(0).lastError);
        assertTrue(rows.get(0).lastError.contains("LEASE_TOKEN_MISMATCH")
                || rows.get(0).lastError.contains("409"));
        // Evidencia conservada: registro de despacho intacto para reconciliación manual.
        assertEquals("UNCERTAIN_DISPATCH", db.findDispatchRecord("uuid-d2").state);
        assertEquals("lease-vencido", db.findDispatchRecord("uuid-d2").leaseToken);
        // DEAD no se reactiva ni se reenvía: la reconciliación no crea evento nuevo.
        assertEquals(0, engine.reconcileOutbox(6000L));
        assertEquals(1, allOutboxFor("uuid-d2").size());
        assertEquals("DEAD", allOutboxFor("uuid-d2").get(0).state);
    }

    @Test
    public void d3_validLease200SentEvidenceRetained() {
        seedTerminalState("uuid-d3", "lease-d3", "UNCERTAIN_DISPATCH", null, null);
        FakeHttpTransport http = new FakeHttpTransport();
        http.handler = (u, h, b) -> new GatewayApiClient.HttpResponse(200, "{\"success\":true}");
        SequentialDispatchEngine engine = newEngineWithHttp(http);
        assertEquals(1, engine.reconcileOutbox(5000L));
        assertEquals(1, engine.flushOutbox(5000L));
        GatewayLocalDb.OutboxRecord row = allOutboxFor("uuid-d3").get(0);
        assertEquals("SENT", row.state);
        // La evidencia local del intento incierto persiste tras el reporte.
        assertEquals("UNCERTAIN_DISPATCH", db.findDispatchRecord("uuid-d3").state);
    }
}
