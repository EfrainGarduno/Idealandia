package mx.com.idealandia.app.gateway;

import android.app.Activity;
import android.content.Context;
import android.content.ContextWrapper;
import android.database.Cursor;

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
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

/**
 * Etapa 1N: pruebas instrumentadas AISLADAS sobre SQLite temporal por prueba.
 * Nunca toca la BD real de la app: la ruta se fuerza con un ContextWrapper cuya
 * getDatabasePath() apunta a un archivo temporal unico y getApplicationContext()
 * devuelve al propio wrapper (SmsCallbackHandler abre GatewayLocalDb con el
 * applicationContext). Transporte SMS prohibido: si el motor lo invocara, falla.
 */
@RunWith(AndroidJUnit4.class)
public class GatewayLocalDbIsolatedTest {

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
    }

    private static class TempReader implements GatewayDispatchCoordinator.DispatchStatusReader {
        GatewayLocalDb db;

        TempReader(GatewayLocalDb db) {
            this.db = db;
        }

        @Override
        public GatewayLocalDb.DispatchRecord findLatestDispatch() {
            return db.findLatestDispatchRecord();
        }

        @Override
        public GatewayLocalDb.DispatchRecord findDispatchByUuid(String mensajeUuid) {
            return db.findDispatchByUuid(mensajeUuid);
        }

        @Override
        public List<GatewayLocalDb.OutboxRecord> findOutboxForMessage(String mensajeUuid) {
            return db.findOutboxRecordsForMessage(mensajeUuid);
        }

        @Override
        public int updateDispatchStateIfInStates(String mensajeUuid, String newState, String errorCodigo,
                                                 String errorDetalle, long nowMs, String... allowedStates) {
            return db.updateStateIfInStates(mensajeUuid, newState, null, errorCodigo, errorDetalle, nowMs, allowedStates);
        }

        @Override
        public boolean enqueueDispatchReport(String mensajeUuid, String leaseToken, JSONObject payload,
                                             String estadoResultado, long nowMs) {
            return db.enqueueReport(mensajeUuid, leaseToken, payload, estadoResultado, nowMs, nowMs);
        }
    }

    private GatewayDispatchCoordinator newCoordinatorForTempDb(GatewayLocalDb tempDb) {
        return new GatewayDispatchCoordinator(
                tempContext,
                new StubConfigStore(),
                () -> null,
                new TempReader(tempDb),
                null,
                Collections::emptyList);
    }

    private Context baseContext;
    private File tempDbFile;
    private TempDbContext tempContext;
    private GatewayLocalDb db;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw1n-isolated-test.db");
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

    private SequentialDispatchEngine newEngine() {
        StubConfigStore config = new StubConfigStore();
        GatewayApiClient api = new GatewayApiClient(config);
        SequentialDispatchEngine.SmsTransport forbidden = (subId, phone, msg) -> {
            throw new AssertionError("Transporte SMS prohibido en etapa 1N");
        };
        return new SequentialDispatchEngine(config, api, db, Collections::emptyList, forbidden);
    }

    private void seedDispatchWithCallback(String uuid, String lease) {
        assertTrue(db.markPreparingSend(uuid, 7, 13, lease, 1000L));
        assertEquals(1, db.updateState(uuid, "SENT_INVOKED", null, null, null, 1100L));
        assertTrue(db.createCorrelation("corr-" + uuid, uuid, 0, 1, lease, 13, 1200L));
    }

    @Test
    public void a_tempPathIsolationAndPersistenceAcrossInstances() {
        String path = db.getReadableDatabase().getPath();
        assertEquals(tempDbFile.getAbsolutePath(), path);
        assertFalse(path.equals(baseContext.getDatabasePath(GatewayLocalDb.DB_NAME).getAbsolutePath()));
        assertTrue(db.markPreparingSend("uuid-iso-1", 7, 13, "lease-iso-1", 1000L));
        db.close();
        GatewayLocalDb reopened = new GatewayLocalDb(tempContext);
        try {
            GatewayLocalDb.DispatchRecord rec = reopened.findDispatchRecord("uuid-iso-1");
            assertNotNull(rec);
            assertEquals("PREPARING_SEND", rec.state);
            assertEquals("lease-iso-1", rec.leaseToken);
        } finally {
            reopened.close();
        }
        db = new GatewayLocalDb(tempContext);
    }

    @Test
    public void b_markPreparingSendDuplicateRejected() {
        assertTrue(db.markPreparingSend("uuid-dup", 1, 13, "lease-dup", 1000L));
        assertFalse(db.markPreparingSend("uuid-dup", 1, 13, "lease-dup", 2000L));
        assertTrue(db.markPreparingSend("uuid-dup-2", 1, 13, "lease-dup-2", 2000L));
    }

    @Test
    public void c_createCorrelationIdempotencyRules() {
        assertTrue(db.createCorrelation("corr-1", "uuid-c1", 0, 1, "lease-c1", 13, 1000L));
        assertTrue(db.createCorrelation("corr-1", "uuid-c1", 0, 1, "lease-c1", 13, 2000L));
        assertFalse(db.createCorrelation("corr-1", "uuid-otro", 0, 1, "lease-otro", 13, 2000L));
        assertFalse(db.createCorrelation("", "uuid-c1", 0, 1, "lease-c1", 13, 2000L));
        assertFalse(db.createCorrelation("corr-2", "", 0, 1, "lease-c1", 13, 2000L));
    }

    @Test
    public void d_recordCallbackTransitionsAndUnknownCorrelation() {
        assertTrue(db.createCorrelation("corr-d", "uuid-d", 0, 1, "lease-d", 13, 1000L));
        GatewayLocalDb.CallbackRecord afterDeliveredEarly = db.recordCallback("corr-d", 0, "DELIVERED", Activity.RESULT_OK, 1100L);
        assertEquals("PENDING_SENT", afterDeliveredEarly.state);
        GatewayLocalDb.CallbackRecord afterSent = db.recordCallback("corr-d", 0, "SENT", Activity.RESULT_OK, 1200L);
        assertEquals("SENT_OK", afterSent.state);
        assertEquals(Integer.valueOf(Activity.RESULT_OK), afterSent.sentResultCode);
        GatewayLocalDb.CallbackRecord afterDelivered = db.recordCallback("corr-d", 0, "DELIVERED", Activity.RESULT_OK, 1300L);
        assertEquals("DELIVERED_OK", afterDelivered.state);
        assertNull(db.recordCallback("corr-inexistente", 0, "SENT", Activity.RESULT_OK, 1400L));
    }

    @Test
    public void e_handlerSentOkAllEnqueuesSingleEnviadoReport() throws Exception {
        seedDispatchWithCallback("uuid-e", "lease-e");
        SmsCallbackHandler.HandlerResult r1 = SmsCallbackHandler.handle(tempContext, "SENT", "corr-uuid-e", 0, Activity.RESULT_OK, 2000L);
        assertTrue(r1.handled);
        assertEquals("SENT_OK", r1.code);
        assertTrue(r1.reportEnqueued);
        assertEquals("SENT_OK", db.findDispatchRecord("uuid-e").state);
        List<GatewayLocalDb.OutboxRecord> outbox = allOutboxFor("uuid-e");
        assertEquals(1, outbox.size());
        assertEquals("uuid-e:ENVIADO", outbox.get(0).eventKey);
        assertEquals("PENDING", outbox.get(0).state);
        JSONObject p = new JSONObject(outbox.get(0).payloadJson);
        assertEquals("ENVIADO", p.getString("estado"));
        assertEquals("lease-e", p.getString("lease_token"));

        SmsCallbackHandler.HandlerResult r2 = SmsCallbackHandler.handle(tempContext, "SENT", "corr-uuid-e", 0, Activity.RESULT_OK, 2100L);
        assertEquals("SENT_OK_DUPLICATE", r2.code);
        assertEquals(1, allOutboxFor("uuid-e").size());
    }

    @Test
    public void f_handlerDeliveredOkAllEnqueuesEntregadoReport() {
        seedDispatchWithCallback("uuid-f", "lease-f");
        SmsCallbackHandler.handle(tempContext, "SENT", "corr-uuid-f", 0, Activity.RESULT_OK, 2000L);
        SmsCallbackHandler.HandlerResult r = SmsCallbackHandler.handle(tempContext, "DELIVERED", "corr-uuid-f", 0, Activity.RESULT_OK, 3000L);
        assertEquals("DELIVERED_OK", r.code);
        assertTrue(r.reportEnqueued);
        assertEquals("DELIVERED_OK", db.findDispatchRecord("uuid-f").state);
        List<GatewayLocalDb.OutboxRecord> outbox = allOutboxFor("uuid-f");
        assertEquals(2, outbox.size());
        assertEquals("uuid-f:ENVIADO", outbox.get(0).eventKey);
        assertEquals("uuid-f:ENTREGADO", outbox.get(1).eventKey);
    }

    @Test
    public void g_handlerSentFailedBecomesUncertainDispatch() {
        seedDispatchWithCallback("uuid-g", "lease-g");
        SmsCallbackHandler.HandlerResult r = SmsCallbackHandler.handle(tempContext, "SENT", "corr-uuid-g", 0, 1, 2000L);
        assertEquals("SENT_FAILED", r.code);
        assertEquals("UNCERTAIN_DISPATCH", db.findDispatchRecord("uuid-g").state);
        List<GatewayLocalDb.OutboxRecord> outbox = allOutboxFor("uuid-g");
        assertEquals(1, outbox.size());
        assertEquals("uuid-g:UNCERTAIN_DISPATCH", outbox.get(0).eventKey);
    }

    @Test
    public void h_handlerUnknownCorrelationNotHandled() {
        SmsCallbackHandler.HandlerResult r = SmsCallbackHandler.handle(tempContext, "SENT", "corr-fantasma", 0, Activity.RESULT_OK, 2000L);
        assertFalse(r.handled);
        assertEquals("UNKNOWN_CORRELATION", r.code);
        assertTrue(r.correlationPresent);
        assertFalse(r.correlationRecovered);
        assertFalse(r.reportEnqueued);
    }

    @Test
    public void i_enqueueReportDedupAcrossPendingSentDead() throws Exception {
        assertTrue(db.enqueueReport("uuid-i", "lease-i", payload("ENVIADO"), "ENVIADO", 1000L, 1000L));
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-i");
        assertEquals(1, rows.size());
        assertTrue(db.markReportSent(rows.get(0).id, 1100L));
        assertTrue(db.enqueueReport("uuid-i", "lease-i", payload("ENVIADO"), "ENVIADO", 1200L, 1200L));
        rows = allOutboxFor("uuid-i");
        assertEquals(1, rows.size());
        assertEquals("SENT", rows.get(0).state);

        assertTrue(db.enqueueReport("uuid-i2", "lease-i2", payload("ENTREGADO"), "ENTREGADO", 1000L, 1000L));
        rows = allOutboxFor("uuid-i2");
        assertTrue(db.markReportDead(rows.get(0).id, "HTTP_409", 1100L));
        assertTrue(db.enqueueReport("uuid-i2", "lease-i2", payload("ENTREGADO"), "ENTREGADO", 1200L, 1200L));
        rows = allOutboxFor("uuid-i2");
        assertEquals(1, rows.size());
        assertEquals("DEAD", rows.get(0).state);
    }

    @Test
    public void j_findDueReportsOnlyPendingAndDue() throws Exception {
        db.enqueueReport("uuid-j1", "lease-j1", payload("ENVIADO"), "ENVIADO", 1000L, 1000L);
        db.enqueueReport("uuid-j2", "lease-j2", payload("ENVIADO"), "ENVIADO", 1000L, 9000L);
        db.enqueueReport("uuid-j3", "lease-j3", payload("ENVIADO"), "ENVIADO", 1000L, 1000L);
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-j3");
        db.markReportSent(rows.get(0).id, 1100L);
        List<GatewayLocalDb.OutboxRecord> due = db.findDueReports(5000L, 20);
        assertEquals(1, due.size());
        assertEquals("uuid-j1", due.get(0).mensajeUuid);
    }

    @Test
    public void k_outboxMarkCasFromPendingOnly() throws Exception {
        db.enqueueReport("uuid-k", "lease-k", payload("ENVIADO"), "ENVIADO", 1000L, 1000L);
        long id = allOutboxFor("uuid-k").get(0).id;
        assertTrue(db.markReportRetry(id, 1, 5000L, "HTTP_500", 1100L));
        assertTrue(db.markReportSent(id, 1200L));
        assertFalse(db.markReportSent(id, 1300L));
        assertFalse(db.markReportRetry(id, 2, 9000L, "HTTP_500", 1300L));
        assertFalse(db.markReportDead(id, "HTTP_409", 1300L));
        assertEquals("SENT", allOutboxFor("uuid-k").get(0).state);
    }

    @Test
    public void l_updateStateIfInStatesCas() {
        assertTrue(db.markPreparingSend("uuid-l", 1, 13, "lease-l", 1000L));
        assertEquals(1, db.updateStateIfInStates("uuid-l", "SENT_INVOKED", null, null, null, 1100L, "PREPARING_SEND"));
        assertEquals(0, db.updateStateIfInStates("uuid-l", "SENT_OK", Activity.RESULT_OK, null, null, 1200L, "PREPARING_SEND"));
        assertEquals("SENT_INVOKED", db.findDispatchRecord("uuid-l").state);
        assertEquals(1, db.updateStateIfInStates("uuid-l", "SENT_OK", Activity.RESULT_OK, null, null, 1300L, "SENT_INVOKED"));
        assertEquals("SENT_OK", db.findDispatchRecord("uuid-l").state);
    }

    @Test
    public void m_reconcileSentOkWithoutOutboxEnqueuesEnviadoIdempotently() {
        assertTrue(db.markPreparingSend("uuid-m", 7, 13, "lease-m", 1000L));
        db.updateState("uuid-m", "SENT_INVOKED", null, null, null, 1100L);
        db.updateState("uuid-m", "SENT_OK", Activity.RESULT_OK, null, null, 1200L);
        SequentialDispatchEngine engine = newEngine();
        assertEquals(1, engine.reconcileOutbox(5000L));
        assertEquals(0, engine.reconcileOutbox(6000L));
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-m");
        assertEquals(1, rows.size());
        assertEquals("uuid-m:ENVIADO", rows.get(0).eventKey);
        assertEquals("PENDING", rows.get(0).state);
        assertEquals("lease-m", rows.get(0).leaseToken);
    }

    @Test
    public void n_reconcileDeliveredOkEnqueuesEnviadoThenEntregado() throws Exception {
        assertTrue(db.markPreparingSend("uuid-n", 7, 13, "lease-n", 1000L));
        db.updateState("uuid-n", "DELIVERED_OK", Activity.RESULT_OK, null, null, 1200L);
        SequentialDispatchEngine engine = newEngine();
        assertEquals(2, engine.reconcileOutbox(5000L));
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-n");
        assertEquals(2, rows.size());
        assertEquals("uuid-n:ENVIADO", rows.get(0).eventKey);
        assertEquals("uuid-n:ENTREGADO", rows.get(1).eventKey);
        assertEquals(0, engine.reconcileOutbox(6000L));

        assertTrue(db.markPreparingSend("uuid-n2", 7, 13, "lease-n2", 1000L));
        db.updateState("uuid-n2", "DELIVERED_OK", Activity.RESULT_OK, null, null, 1200L);
        db.enqueueReport("uuid-n2", "lease-n2", payload("ENVIADO"), "ENVIADO", 1300L, 1300L);
        List<GatewayLocalDb.OutboxRecord> n2 = allOutboxFor("uuid-n2");
        db.markReportSent(n2.get(0).id, 1400L);
        assertEquals(1, engine.reconcileOutbox(7000L));
        n2 = allOutboxFor("uuid-n2");
        assertEquals(2, n2.size());
        assertEquals("SENT", n2.get(0).state);
        assertEquals("uuid-n2:ENTREGADO", n2.get(1).eventKey);
    }

    @Test
    public void o_staleRecoveryEnqueuesUncertainWithStoredLease() {
        assertTrue(db.markPreparingSend("uuid-o", 7, 13, "lease-o", 1000L));
        SequentialDispatchEngine engine = newEngine();
        int recovered = engine.recoverStaleInFlight(100000L);
        assertEquals(1, recovered);
        assertEquals("UNCERTAIN_DISPATCH", db.findDispatchRecord("uuid-o").state);
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-o");
        assertEquals(1, rows.size());
        assertEquals("uuid-o:UNCERTAIN_DISPATCH", rows.get(0).eventKey);
        assertEquals("lease-o", rows.get(0).leaseToken);
        try {
            JSONObject p = new JSONObject(rows.get(0).payloadJson);
            assertEquals("lease-o", p.getString("lease_token"));
            assertEquals("UNCERTAIN_DISPATCH_RECOVERY", p.getString("error_codigo"));
        } catch (Exception e) {
            fail(e.toString());
        }
    }

    @Test
    public void ag1f_staleSentInvokedConditionalRecoveryPersistsAfterReopen() {
        assertTrue(db.markPreparingSend("uuid-ag1f-1", 7, 13, "lease-ag1f-1", 1000L));
        assertEquals(1, db.updateState("uuid-ag1f-1", "SENT_INVOKED", null, null, null, 1000L));
        GatewayDispatchCoordinator coordinator = newCoordinatorForTempDb(db);

        GatewayDispatchCoordinator.D1RecoveryResult result =
                coordinator.recoverStaleDispatchIfExpired("uuid-ag1f-1", 1000L + 111000L);

        assertEquals("RECOVERED", result.outcome);
        assertTrue(result.transitioned);
        assertTrue(result.reportEnqueued);
        assertEquals("UNCERTAIN_DISPATCH", db.findDispatchRecord("uuid-ag1f-1").state);
        assertEquals(1, allOutboxFor("uuid-ag1f-1").size());
        assertEquals("uuid-ag1f-1:UNCERTAIN_DISPATCH", allOutboxFor("uuid-ag1f-1").get(0).eventKey);

        db.close();
        db = new GatewayLocalDb(tempContext);
        GatewayDispatchCoordinator restarted = newCoordinatorForTempDb(db);
        GatewayDispatchCoordinator.D1RecoveryResult again =
                restarted.recoverStaleDispatchIfExpired("uuid-ag1f-1", 1000L + 112000L);
        assertEquals("ALREADY_TERMINAL", again.outcome);
        assertFalse(again.transitioned);
        assertEquals("UNCERTAIN_DISPATCH", db.findDispatchRecord("uuid-ag1f-1").state);
        assertEquals(1, allOutboxFor("uuid-ag1f-1").size());
    }

    @Test
    public void ag1f_callbackTransitionWinsOverRecovery() {
        assertTrue(db.markPreparingSend("uuid-ag1f-2", 7, 13, "lease-ag1f-2", 1000L));
        assertEquals(1, db.updateState("uuid-ag1f-2", "SENT_INVOKED", null, null, null, 1000L));
        assertEquals(1, db.updateStateIfInStates("uuid-ag1f-2", "SENT_OK", Activity.RESULT_OK,
                null, null, 112000L, "SENT_INVOKED", "PREPARING_SEND"));
        GatewayDispatchCoordinator coordinator = newCoordinatorForTempDb(db);

        GatewayDispatchCoordinator.D1RecoveryResult result =
                coordinator.recoverStaleDispatchIfExpired("uuid-ag1f-2", 112000L);

        assertEquals("ALREADY_TERMINAL", result.outcome);
        assertFalse(result.transitioned);
        assertEquals("SENT_OK", db.findDispatchRecord("uuid-ag1f-2").state);
        assertEquals(0, allOutboxFor("uuid-ag1f-2").size());
    }

    @Test
    public void ag1f_callbackAfterRecoveryIsAlreadyResolved() {
        seedDispatchWithCallback("uuid-ag1f-3", "lease-ag1f-3");
        GatewayDispatchCoordinator coordinator = newCoordinatorForTempDb(db);
        GatewayDispatchCoordinator.D1RecoveryResult recovered =
                coordinator.recoverStaleDispatchIfExpired("uuid-ag1f-3", 2000L + 111000L);
        assertEquals("RECOVERED", recovered.outcome);

        SmsCallbackHandler.HandlerResult handler = SmsCallbackHandler.handle(
                tempContext, "SENT", "corr-uuid-ag1f-3", 0, Activity.RESULT_OK, 114000L);

        assertEquals("ALREADY_RESOLVED", handler.code);
        assertEquals("UNCERTAIN_DISPATCH", db.findDispatchRecord("uuid-ag1f-3").state);
        List<GatewayLocalDb.OutboxRecord> rows = allOutboxFor("uuid-ag1f-3");
        assertEquals(1, rows.size());
        assertEquals("uuid-ag1f-3:UNCERTAIN_DISPATCH", rows.get(0).eventKey);
    }

    @Test
    public void ag1f_preparingSendThreshold15000() {
        assertTrue(db.markPreparingSend("uuid-ag1f-4", 7, 13, "lease-ag1f-4", 1000L));
        GatewayDispatchCoordinator coordinator = newCoordinatorForTempDb(db);

        assertEquals("NOT_STALE",
                coordinator.recoverStaleDispatchIfExpired("uuid-ag1f-4", 1000L + 14999L).outcome);
        assertEquals("PREPARING_SEND", db.findDispatchRecord("uuid-ag1f-4").state);
        GatewayDispatchCoordinator.D1RecoveryResult recovered =
                coordinator.recoverStaleDispatchIfExpired("uuid-ag1f-4", 1000L + 15000L);
        assertEquals("RECOVERED", recovered.outcome);
        assertEquals("UNCERTAIN_DISPATCH", db.findDispatchRecord("uuid-ag1f-4").state);
        assertEquals(1, allOutboxFor("uuid-ag1f-4").size());
    }

    @Test
    public void ag1f_noLeaseRecoveryCreatesNoOutbox() {
        assertTrue(db.markPreparingSend("uuid-ag1f-5", 7, 13, null, 1000L));
        assertEquals(1, db.updateState("uuid-ag1f-5", "SENT_INVOKED", null, null, null, 1000L));
        GatewayDispatchCoordinator coordinator = newCoordinatorForTempDb(db);

        GatewayDispatchCoordinator.D1RecoveryResult result =
                coordinator.recoverStaleDispatchIfExpired("uuid-ag1f-5", 1000L + 111000L);

        assertEquals("RECOVERED", result.outcome);
        assertTrue(result.transitioned);
        assertFalse(result.hasLease);
        assertFalse(result.reportEnqueued);
        assertEquals("UNCERTAIN_DISPATCH", db.findDispatchRecord("uuid-ag1f-5").state);
        assertEquals(0, allOutboxFor("uuid-ag1f-5").size());
    }
}
