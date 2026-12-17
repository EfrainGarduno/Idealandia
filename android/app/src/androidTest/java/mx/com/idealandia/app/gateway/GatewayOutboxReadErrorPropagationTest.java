package mx.com.idealandia.app.gateway;

import android.content.Context;
import android.content.ContextWrapper;
import android.database.sqlite.SQLiteDatabaseLockedException;

import androidx.test.core.app.ApplicationProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;

import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

/**
 * Fase 4: propagacion segura de errores de lectura del Outbox.
 *
 * Nota de metodo (misma limitacion verificada en B-2): en WAL un holder externo
 * no bloquea lectores, asi que el error se inyecta en los bordes OutboxStore
 * (findDueReports) y DispatchStatusReader (findOutboxForMessage) con la excepcion
 * exacta de Android (SQLiteDatabaseLockedException, SQLITE_BUSY), delegando todo
 * lo demas en SQLite temporal real. No es un bloqueo SQLite real de lector.
 */
@RunWith(AndroidJUnit4.class)
public class GatewayOutboxReadErrorPropagationTest {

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

    private static final class CountingTransport implements SequentialDispatchEngine.SmsTransport {
        final AtomicInteger calls = new AtomicInteger(0);

        @Override
        public void send(int subId, String destinationE164, String body) {
            calls.incrementAndGet();
        }
    }

    /** API falsa en memoria: cuenta reportResult y responde OK sin HTTP. */
    private static final class FakeApiClient extends GatewayApiClient {
        final AtomicInteger reportCalls = new AtomicInteger(0);

        FakeApiClient() {
            super(null, null, 1000, 1000);
        }

        @Override
        public ApiResult reportResult(String mensajeUuid, JSONObject resultPayload) {
            reportCalls.incrementAndGet();
            return new ApiResult(true, 200, "OK", "OK", null);
        }
    }

    /** Delega en la base real; findDueReports puede armarse en busy. */
    private static final class BusyOutboxStore implements SequentialDispatchEngine.OutboxStore {
        private final GatewayLocalDb delegate;
        final AtomicBoolean busyArmed;

        BusyOutboxStore(GatewayLocalDb delegate, AtomicBoolean busyArmed) {
            this.delegate = delegate;
            this.busyArmed = busyArmed;
        }

        @Override
        public boolean enqueueReport(String mensajeUuid, String leaseToken, JSONObject payload,
                                     String estadoResultado, long nowMs, long nextRetryAtMs) {
            return delegate.enqueueReport(mensajeUuid, leaseToken, payload, estadoResultado, nowMs, nextRetryAtMs);
        }

        @Override
        public List<GatewayLocalDb.OutboxRecord> findDueReports(long nowMs, int limit) {
            if (busyArmed.get()) {
                throw new SQLiteDatabaseLockedException("database is locked (code 5 SQLITE_BUSY)");
            }
            return delegate.findDueReports(nowMs, limit);
        }

        @Override
        public boolean markReportSent(long id, long nowMs) {
            return delegate.markReportSent(id, nowMs);
        }

        @Override
        public boolean markReportRetry(long id, int attempts, long nextRetryAtMs, String lastError, long nowMs) {
            return delegate.markReportRetry(id, attempts, nextRetryAtMs, lastError, nowMs);
        }

        @Override
        public boolean markReportDead(long id, String lastError, long nowMs) {
            return delegate.markReportDead(id, lastError, nowMs);
        }

        @Override
        public boolean hasOutboxEvent(String eventKey) {
            return delegate.hasOutboxEvent(eventKey);
        }
    }

    /** Reader real sobre la DB temporal; findOutboxForMessage puede armarse en busy. */
    private static final class RealReader implements GatewayDispatchCoordinator.DispatchStatusReader {
        private final GatewayLocalDb db;
        final AtomicBoolean failingOutbox;

        RealReader(GatewayLocalDb db, AtomicBoolean failingOutbox) {
            this.db = db;
            this.failingOutbox = failingOutbox;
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
            if (failingOutbox.get()) {
                throw new SQLiteDatabaseLockedException("database is locked (code 5 SQLITE_BUSY)");
            }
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

    private static class CredConfigStore extends GatewayConfigStore {
        @Override
        public synchronized JSONObject readDecryptedConfig() {
            try {
                JSONObject cfg = new JSONObject();
                cfg.put("device_uuid", "dev-fase4-test");
                cfg.put("device_secret", "test-secret-fase4");
                return cfg;
            } catch (Exception e) {
                return null;
            }
        }

        @Override
        public synchronized JSONObject getGatewayServiceDiagnostics() {
            return new JSONObject();
        }

        @Override
        public synchronized void recordGatewayServiceDiagnostic(JSONObject diagnostic) {
            // no-op en test
        }
    }

    private Context baseContext;
    private File tempDbFile;
    private TempDbContext tempContext;
    private GatewayLocalDb db;
    private AtomicBoolean armed;
    private BusyOutboxStore outboxStore;
    private CountingTransport transport;
    private FakeApiClient apiClient;
    private SequentialDispatchEngine engine;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-fase4-test.db");
        deleteDbFiles(tempDbFile);
        tempContext = new TempDbContext(baseContext, tempDbFile);
        db = new GatewayLocalDb(tempContext);
        armed = new AtomicBoolean(false);
        outboxStore = new BusyOutboxStore(db, armed);
        transport = new CountingTransport();
        apiClient = new FakeApiClient();
        engine = new SequentialDispatchEngine(null, apiClient, db, outboxStore, null, transport);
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

    private long seedSentOkWithPending(String uuid) throws Exception {
        JSONObject payload = new JSONObject();
        payload.put("lease_token", "lease-fase4-test");
        payload.put("estado", "ENVIADO");
        payload.put("pre_send_failure", false);
        payload.put("retryable", false);
        assertTrue(db.markPreparingSend(uuid, 7, 13, "lease-fase4-test", 1000L));
        assertEquals(1, db.updateState(uuid, "SENT_OK", null, null, null, 1100L));
        assertTrue(db.enqueueReport(uuid, "lease-fase4-test", payload, "ENVIADO", 1200L, 1200L));
        List<GatewayLocalDb.OutboxRecord> due = db.findDueReports(5000L, 20);
        assertEquals(1, due.size());
        return due.get(0).id;
    }

    private void assertPendingRowIntact(String uuid, long rowId) {
        List<GatewayLocalDb.OutboxRecord> due = db.findDueReports(5000L, 20);
        assertEquals(1, due.size());
        GatewayLocalDb.OutboxRecord rec = due.get(0);
        assertEquals(rowId, rec.id);
        assertEquals("PENDING", rec.state);
        assertEquals(0, rec.attempts);
        assertEquals(uuid + ":ENVIADO", rec.eventKey);
        assertEquals("SENT_OK", db.findDispatchRecord(uuid).state);
    }

    private GatewayDispatchCoordinator newCoordinator(GatewayDispatchCoordinator.DispatchStatusReader reader,
                                                      SequentialDispatchEngine engineToUse) {
        return new GatewayDispatchCoordinator(tempContext, new CredConfigStore(),
                () -> engineToUse, reader, null, java.util.Collections::emptyList);
    }

    /** P1: error de lectura en flush inicial aborta el ciclo secuencial sin despachar. */
    @Test
    public void p1_readErrorAbortsSequentialCycleWithoutDispatch() throws Exception {
        String uuid = "uuid-f4-p1";
        long rowId = seedSentOkWithPending(uuid);

        armed.set(true);
        SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(5000L);
        armed.set(false);

        assertFalse(out.ok);
        assertEquals("OUTBOX_READ_ERROR", out.code);
        assertEquals(0, out.processedCount);
        assertEquals(0, transport.calls.get());
        assertEquals(0, apiClient.reportCalls.get());
        assertEquals("SQLITE_BUSY", engine.getLastOutboxReadErrorCode());
        assertPendingRowIntact(uuid, rowId);
    }

    /** P2: lectura exitosa vacia devuelve 0 y no se confunde con el error -1. */
    @Test
    public void p2_emptyReadReturnsZeroNotSentinel() {
        int result = engine.flushOutbox(5000L);
        assertEquals(0, result);
        assertNotEquals(SequentialDispatchEngine.FLUSH_OUTBOX_READ_ERROR, result);
        assertEquals("", engine.getLastOutboxReadErrorCode());
        assertEquals(0, apiClient.reportCalls.get());
    }

    /** P2b: D2 con Outbox vacio exitoso no bloquea (el ciclo no retorna OUTBOX_BLOCKED). */
    @Test
    public void p2b_emptyOutboxDoesNotBlockD2() throws Exception {
        String uuid = "uuid-f4-p2";
        assertTrue(db.markPreparingSend(uuid, 7, 13, "lease-fase4-test", 1000L));
        assertEquals(1, db.updateState(uuid, "SENT_OK", null, null, null, 1100L));
        // Sin filas de Outbox para el mensaje: lectura exitosa vacia.
        GatewayDispatchCoordinator coordinator = newCoordinator(new RealReader(db, armed), null);
        GatewayDispatchCoordinator.IterationResult res = coordinator.runManualCycle();
        assertNotEquals("OUTBOX_BLOCKED", res.code);
        assertEquals("", res.blockedReason);
    }

    /** P3: error de lectura durante D2 conserva el bloqueo, sin codigo resolutivo. */
    @Test
    public void p3_d2ReadErrorKeepsBlockWithoutResolutiveCode() throws Exception {
        String uuid = "uuid-f4-p3";
        long rowId = seedSentOkWithPending(uuid);

        GatewayDispatchCoordinator coordinator = newCoordinator(new RealReader(db, armed), engine);
        armed.set(true);
        GatewayDispatchCoordinator.IterationResult res = coordinator.runManualCycle();
        armed.set(false);

        assertFalse(res.ok);
        assertEquals("OUTBOX_BLOCKED", res.code);
        assertTrue("blockedReason=" + res.blockedReason,
                res.blockedReason.startsWith("D2_OUTBOX_READ_ERROR"));
        GatewayDispatchCoordinator.Snapshot snap = coordinator.getSnapshot();
        assertEquals(res.blockedReason, snap.blockedReason);
        assertFalse(GatewayDispatchCoordinator.isResolutiveD2Code(snap.lastErrorCode));
        assertFalse(GatewayDispatchCoordinator.isResolutiveD2Code(res.code));
        assertEquals(0, transport.calls.get());
        assertEquals(0, apiClient.reportCalls.get());
        assertPendingRowIntact(uuid, rowId);
    }

    /** P4: con reporte pendiente, el error de lectura no lo envia ni lo elimina. */
    @Test
    public void p4_pendingReportPreservedUnderReadError() throws Exception {
        String uuid = "uuid-f4-p4";
        long rowId = seedSentOkWithPending(uuid);

        armed.set(true);
        int flushed = engine.flushOutbox(5000L);
        GatewayDispatchCoordinator coordinator = newCoordinator(new RealReader(db, armed), engine);
        GatewayDispatchCoordinator.IterationResult res = coordinator.runManualCycle();
        armed.set(false);

        assertEquals(SequentialDispatchEngine.FLUSH_OUTBOX_READ_ERROR, flushed);
        assertEquals("OUTBOX_BLOCKED", res.code);
        assertEquals(0, transport.calls.get());
        assertEquals(0, apiClient.reportCalls.get());
        assertPendingRowIntact(uuid, rowId);

        // Persistencia tras reapertura: sigue existiendo 1 fila PENDING.
        db.close();
        GatewayLocalDb reopened = new GatewayLocalDb(tempContext);
        try {
            List<GatewayLocalDb.OutboxRecord> all = reopened.findOutboxRecordsForMessage(uuid);
            assertEquals(1, all.size());
            assertEquals("PENDING", all.get(0).state);
            assertEquals(0, all.get(0).attempts);
        } finally {
            reopened.close();
        }
    }

    /** P5: retirada la condicion de error, la lectura y el drenado vuelven a la normalidad sin duplicar. */
    @Test
    public void p5_recoveryAfterReadErrorWithoutDuplication() throws Exception {
        String uuid = "uuid-f4-p5";
        long rowId = seedSentOkWithPending(uuid);

        armed.set(true);
        assertEquals(SequentialDispatchEngine.FLUSH_OUTBOX_READ_ERROR, engine.flushOutbox(5000L));
        armed.set(false);

        int flushed = engine.flushOutbox(5000L);
        assertEquals(1, flushed);
        assertEquals(1, apiClient.reportCalls.get());
        assertEquals("", engine.getLastOutboxReadErrorCode());

        int second = engine.flushOutbox(6000L);
        assertEquals(0, second);
        assertEquals(1, apiClient.reportCalls.get());
        assertEquals(0, transport.calls.get());

        db.close();
        GatewayLocalDb reopened = new GatewayLocalDb(tempContext);
        try {
            List<GatewayLocalDb.OutboxRecord> all = reopened.findOutboxRecordsForMessage(uuid);
            assertEquals(1, all.size());
            assertEquals(rowId, all.get(0).id);
            assertEquals("SENT", all.get(0).state);
            assertEquals("SENT_OK", reopened.findDispatchRecord(uuid).state);
        } finally {
            reopened.close();
        }
    }

    /** P6a: los seis codigos resolutivos y los umbrales D1/D2 permanecen intactos. */
    @Test
    public void p6a_resolutiveCodesAndThresholdsIntact() {
        assertTrue(GatewayDispatchCoordinator.isResolutiveD2Code("INVALID_RESULT_TRANSITION"));
        assertTrue(GatewayDispatchCoordinator.isResolutiveD2Code("DISPATCH_AUTH_ALREADY_COMPLETED"));
        assertTrue(GatewayDispatchCoordinator.isResolutiveD2Code("SMS_NOT_ASSIGNED_TO_DEVICE"));
        assertTrue(GatewayDispatchCoordinator.isResolutiveD2Code("SMS_MESSAGE_NOT_FOUND"));
        assertTrue(GatewayDispatchCoordinator.isResolutiveD2Code("DEVICE_NOT_FOUND"));
        assertTrue(GatewayDispatchCoordinator.isResolutiveD2Code("GATEWAY_REVOKED"));
        assertFalse(GatewayDispatchCoordinator.isResolutiveD2Code("OUTBOX_READ_ERROR"));
        assertFalse(GatewayDispatchCoordinator.isResolutiveD2Code("SQLITE_BUSY"));
        assertFalse(GatewayDispatchCoordinator.isResolutiveD2Code("OUTBOX_PENDING"));
        assertFalse(GatewayDispatchCoordinator.isResolutiveD2Code("RETRY_EXHAUSTED"));
        assertFalse(GatewayDispatchCoordinator.isResolutiveD2Code(""));
        assertFalse(GatewayDispatchCoordinator.isResolutiveD2Code(null));

        assertEquals(110000L, GatewayDispatchCoordinator.D1_TIMEOUT_MS);
        assertEquals(15000L, GatewayDispatchCoordinator.D1_PREPARING_TIMEOUT_MS);
        assertEquals(150000L, GatewayDispatchCoordinator.D2_NON_RESOLUTIVE_DEAD_MS);
    }

    /** P6b: DEAD no resolutivo joven sigue bloqueando D2 con su razon especifica. */
    @Test
    public void p6b_youngNonResolutiveDeadStillBlocks() throws Exception {
        String uuid = "uuid-f4-p6b";
        seedDeadRow(uuid, System.currentTimeMillis());

        GatewayDispatchCoordinator coordinator = newCoordinator(new RealReader(db, armed), null);
        GatewayDispatchCoordinator.IterationResult res = coordinator.runManualCycle();

        assertFalse(res.ok);
        assertEquals("OUTBOX_BLOCKED", res.code);
        assertTrue("blockedReason=" + res.blockedReason,
                res.blockedReason.startsWith("D2_DEAD_NON_RESOLUTIVE"));
    }

    /** P6c: DEAD no resolutivo de >=150s deja de bloquear D2 (umbral intacto). */
    @Test
    public void p6c_oldNonResolutiveDeadNoLongerBlocks() throws Exception {
        String uuid = "uuid-f4-p6c";
        seedDeadRow(uuid, System.currentTimeMillis() - 200000L);

        GatewayDispatchCoordinator coordinator = newCoordinator(new RealReader(db, armed), null);
        GatewayDispatchCoordinator.IterationResult res = coordinator.runManualCycle();

        assertNotEquals("OUTBOX_BLOCKED", res.code);
        assertEquals("", res.blockedReason);
    }

    private void seedDeadRow(String uuid, long deadAtMs) throws Exception {
        JSONObject payload = new JSONObject();
        payload.put("lease_token", "lease-fase4-test");
        payload.put("estado", "ENVIADO");
        payload.put("pre_send_failure", false);
        payload.put("retryable", false);
        assertTrue(db.markPreparingSend(uuid, 7, 13, "lease-fase4-test", deadAtMs - 100L));
        assertEquals(1, db.updateState(uuid, "SENT_OK", null, null, null, deadAtMs - 50L));
        assertTrue(db.enqueueReport(uuid, "lease-fase4-test", payload, "ENVIADO", deadAtMs - 10L, deadAtMs - 10L));
        List<GatewayLocalDb.OutboxRecord> all = db.findOutboxRecordsForMessage(uuid);
        assertEquals(1, all.size());
        assertTrue(db.markReportDead(all.get(0).id, "RETRY_EXHAUSTED", deadAtMs));
    }
}
