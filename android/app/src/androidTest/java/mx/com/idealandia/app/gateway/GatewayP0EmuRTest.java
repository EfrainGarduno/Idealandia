package mx.com.idealandia.app.gateway;

import android.app.Activity;
import android.content.Context;
import android.content.ContextWrapper;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.util.Log;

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
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

/**
 * P0-EMU-R: recorrido interno real SmsCallbackHandler.handle(...,GatewayLocalDb)
 * vs GatewayDispatchCoordinator.recoverStaleDispatchIfExpired sobre SQLite real
 * en emulador aislado. Sin produccion modificada, sin transporte, sin red.
 * E1/E3/E5: carreras libres (barrera solo alinea salida; ganador registrado).
 * E2/E4: secuenciales dirigidos por orden de llamada del test.
 */
@RunWith(AndroidJUnit4.class)
public class GatewayP0EmuRTest {

    private static final String TAG = "P0EMUR";

    private static class TempDbContext extends ContextWrapper {
        private final File dbFile;
        TempDbContext(Context base, File file) { super(base); this.dbFile = file; }
        @Override public Context getApplicationContext() { return this; }
        @Override public File getDatabasePath(String name) { return dbFile; }
    }

    private static class StubConfigStore extends GatewayConfigStore { }

    private static class TempReader implements GatewayDispatchCoordinator.DispatchStatusReader {
        private final GatewayLocalDb db;
        TempReader(GatewayLocalDb db) { this.db = db; }
        @Override public GatewayLocalDb.DispatchRecord findLatestDispatch() { return db.findLatestDispatchRecord(); }
        @Override public GatewayLocalDb.DispatchRecord findDispatchByUuid(String u) { return db.findDispatchByUuid(u); }
        @Override public List<GatewayLocalDb.OutboxRecord> findOutboxForMessage(String u) { return db.findOutboxRecordsForMessage(u); }
        @Override public int updateDispatchStateIfInStates(String u, String s, String ec, String ed, long nowMs, String... allowed) {
            return db.updateStateIfInStates(u, s, null, ec, ed, nowMs, allowed);
        }
        @Override public boolean enqueueDispatchReport(String u, String lease, JSONObject p, String estado, long nowMs) {
            return db.enqueueReport(u, lease, p, estado, nowMs, nowMs);
        }
    }

    /** Reader que descarta (no persiste) el primer enqueue de UNCERTAIN_DISPATCH tras CAS:
     *  simula interrupcion entre transicion y enqueue (E4). Solo test-side. */
    private static class DropFirstEnqueueReader implements GatewayDispatchCoordinator.DispatchStatusReader {
        private final GatewayLocalDb db;
        private boolean dropped;
        DropFirstEnqueueReader(GatewayLocalDb db) { this.db = db; }
        boolean wasDropped() { return dropped; }
        @Override public GatewayLocalDb.DispatchRecord findLatestDispatch() { return db.findLatestDispatchRecord(); }
        @Override public GatewayLocalDb.DispatchRecord findDispatchByUuid(String u) { return db.findDispatchByUuid(u); }
        @Override public List<GatewayLocalDb.OutboxRecord> findOutboxForMessage(String u) { return db.findOutboxRecordsForMessage(u); }
        @Override public int updateDispatchStateIfInStates(String u, String s, String ec, String ed, long nowMs, String... allowed) {
            return db.updateStateIfInStates(u, s, null, ec, ed, nowMs, allowed);
        }
        @Override public boolean enqueueDispatchReport(String u, String lease, JSONObject p, String estado, long nowMs) {
            if (!dropped && "UNCERTAIN_DISPATCH".equals(estado)) {
                dropped = true;
                Log.i(TAG, "E4 simulated-interruption: first UNCERTAIN enqueue discarded (not persisted)");
                return false;
            }
            return db.enqueueReport(u, lease, p, estado, nowMs, nowMs);
        }
    }

    private Context baseContext;
    private File tempDbFile;
    private TempDbContext tempContext;
    private GatewayLocalDb db;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-p0emur-test.db");
        deleteDbFiles(tempDbFile);
        tempContext = new TempDbContext(baseContext, tempDbFile);
        db = new GatewayLocalDb(tempContext);
    }

    @After
    public void tearDown() {
        try { if (db != null) db.close(); } catch (Exception ignored) { }
        deleteDbFiles(tempDbFile);
    }

    private void deleteDbFiles(File f) {
        if (f == null) return;
        new File(f.getAbsolutePath()).delete();
        new File(f.getAbsolutePath() + "-wal").delete();
        new File(f.getAbsolutePath() + "-shm").delete();
        new File(f.getAbsolutePath() + "-journal").delete();
    }

    private void seed(GatewayLocalDb target, String uuid, String lease) {
        assertTrue(target.markPreparingSend(uuid, 7, 13, lease, 1000L));
        assertEquals(1, target.updateState(uuid, "SENT_INVOKED", null, null, null, 1100L));
        assertTrue(target.createCorrelation("corr-" + uuid, uuid, 0, 1, lease, 13, 1200L));
    }

    private GatewayDispatchCoordinator coordinatorFor(GatewayLocalDb readerDb) {
        return new GatewayDispatchCoordinator(tempContext, new StubConfigStore(), () -> null,
                new TempReader(readerDb), null, Collections::emptyList);
    }

    private List<String> outboxKeys(GatewayLocalDb target, String uuid) {
        List<String> keys = new ArrayList<>();
        String sql = "SELECT event_key FROM " + GatewayLocalDb.TABLE_REPORT_OUTBOX
                + " WHERE mensaje_uuid = ? ORDER BY id ASC";
        try (Cursor c = target.getReadableDatabase().rawQuery(sql, new String[]{uuid})) {
            while (c.moveToNext()) keys.add(c.getString(0));
        }
        return keys;
    }

    private void assertAtMostOnePerKey(List<String> keys) {
        for (int i = 0; i < keys.size(); i++) {
            for (int j = i + 1; j < keys.size(); j++) {
                assertFalse("duplicate event_key " + keys.get(i), keys.get(i).equals(keys.get(j)));
            }
        }
    }

    private static boolean isBusy(Throwable t) {
        if (t == null) return false;
        String s = t.toString();
        return s.contains("SQLITE_BUSY") || s.contains("database is locked") || s.contains("SQLiteDatabaseLockedException");
    }

    /** P0-A interno: handles que usa el recorrido (handlerDb vs coordinatorDb) por referencia. */
    @Test
    public void p0a_internalHandlesDistinct() {
        GatewayLocalDb handlerDb = new GatewayLocalDb(tempContext);
        GatewayLocalDb coordinatorDb = new GatewayLocalDb(tempContext);
        try {
            SQLiteDatabase h = handlerDb.getWritableDatabase();
            SQLiteDatabase c = coordinatorDb.getWritableDatabase();
            boolean same = (h == c);
            Log.i(TAG, "P0A handlerDb==coordinatorDb=" + same + " path=" + h.getPath());
            assertNotNull(h);
            assertNotNull(c);
            assertEquals(tempDbFile.getAbsolutePath(), h.getPath());
            // Evidencia, no asercion de independencia: solo se registra == / !=.
            Log.i(TAG, "P0A-RESULT " + (same ? "C1-suspect-same-ref" : "distinct-refs-needs-P0B"));
        } finally {
            coordinatorDb.close();
            handlerDb.close();
        }
    }

    /** E1: carrera libre SENT vs recuperacion D1 obsoleta. Ganador registrado, no dirigido. */
    @Test
    public void e1_freeRaceCallbackVsRecovery() throws Exception {
        final String uuid = "uuid-p0emur-e1";
        final String lease = "lease-p0emur-e1";
        seed(db, uuid, lease);
        final GatewayLocalDb handlerDb = new GatewayLocalDb(tempContext);
        final GatewayLocalDb coordinatorDb = new GatewayLocalDb(tempContext);
        try {
            final GatewayDispatchCoordinator coordinator = coordinatorFor(coordinatorDb);
            boolean distinct = handlerDb.getWritableDatabase() != coordinatorDb.getWritableDatabase();
            Log.i(TAG, "E1 handlerDb!=coordinatorDb=" + distinct);
            final CyclicBarrier barrier = new CyclicBarrier(2);
            final AtomicReference<SmsCallbackHandler.HandlerResult> cbRes = new AtomicReference<>();
            final AtomicReference<GatewayDispatchCoordinator.D1RecoveryResult> recRes = new AtomicReference<>();
            final AtomicReference<Throwable> cbErr = new AtomicReference<>();
            final AtomicReference<Throwable> recErr = new AtomicReference<>();
            Thread tCb = new Thread(() -> {
                try {
                    barrier.await(5, TimeUnit.SECONDS);
                    cbRes.set(SmsCallbackHandler.handle(tempContext, "SENT", "corr-" + uuid, 0,
                            Activity.RESULT_OK, 112200L, handlerDb));
                } catch (Throwable t) { cbErr.set(t); }
            }, "P0EMUR-E1-CB");
            Thread tRec = new Thread(() -> {
                try {
                    barrier.await(5, TimeUnit.SECONDS);
                    recRes.set(coordinator.recoverStaleDispatchIfExpired(uuid, 1100L + 111000L));
                } catch (Throwable t) { recErr.set(t); }
            }, "P0EMUR-E1-REC");
            tCb.start(); tRec.start();
            tCb.join(10000); tRec.join(10000);
            assertFalse("E1 callback thread timeout", tCb.isAlive());
            assertFalse("E1 recovery thread timeout", tRec.isAlive());
            Log.i(TAG, "E1 cbErr=" + cbErr.get() + " recErr=" + recErr.get()
                    + " cbCode=" + (cbRes.get() != null ? cbRes.get().code : "<null>")
                    + " recOutcome=" + (recRes.get() != null ? recRes.get().outcome : "<null>"));
            // Busy observable solo admisible si el estado final sigue siendo una rama valida unica.
            if (cbErr.get() != null) {
                assertTrue("E1 callback error not busy: " + cbErr.get(), isBusy(cbErr.get()));
                Log.i(TAG, "E1 note=callback-busy-observed");
            }
            if (recErr.get() != null) {
                assertTrue("E1 recovery error not busy: " + recErr.get(), isBusy(recErr.get()));
                Log.i(TAG, "E1 note=recovery-busy-observed");
            }
            GatewayLocalDb.DispatchRecord fin = handlerDb.findDispatchRecord(uuid);
            assertNotNull(fin);
            List<String> keys = outboxKeys(handlerDb, uuid);
            assertAtMostOnePerKey(keys);
            Log.i(TAG, "E1 winnerState=" + fin.state + " outbox=" + keys
                    + " corr=" + handlerDb.findCallbacksForMessage(uuid).get(0).state);
            boolean callbackWon = "SENT_OK".equals(fin.state)
                    && keys.equals(Collections.singletonList(uuid + ":ENVIADO"));
            boolean recoveryWon = "UNCERTAIN_DISPATCH".equals(fin.state)
                    && keys.equals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"));
            assertTrue("E1 invalid final tuple state=" + fin.state + " keys=" + keys,
                    callbackWon || recoveryWon);
            if (recoveryWon) {
                assertEquals("SENT_OK", handlerDb.findCallbacksForMessage(uuid).get(0).state);
            }
        } finally {
            coordinatorDb.close();
            handlerDb.close();
        }
    }

    /** E2: recuperacion gana (secuencial dirigido); callback tardio no crea ENVIADO contradictorio. */
    @Test
    public void e2_recoveryWinsLateCallback() {
        String uuid = "uuid-p0emur-e2";
        seed(db, uuid, "lease-p0emur-e2");
        GatewayLocalDb handlerDb = new GatewayLocalDb(tempContext);
        GatewayLocalDb coordinatorDb = new GatewayLocalDb(tempContext);
        try {
            GatewayDispatchCoordinator coordinator = coordinatorFor(coordinatorDb);
            GatewayDispatchCoordinator.D1RecoveryResult rec =
                    coordinator.recoverStaleDispatchIfExpired(uuid, 1100L + 111000L);
            assertEquals("RECOVERED", rec.outcome);
            assertTrue(rec.transitioned);
            assertTrue(rec.reportEnqueued);
            assertEquals("UNCERTAIN_DISPATCH", coordinatorDb.findDispatchRecord(uuid).state);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"), outboxKeys(coordinatorDb, uuid));

            SmsCallbackHandler.HandlerResult late = SmsCallbackHandler.handle(tempContext, "SENT",
                    "corr-" + uuid, 0, Activity.RESULT_OK, 114000L, handlerDb);
            assertEquals("ALREADY_RESOLVED", late.code);
            assertFalse(late.reportEnqueued);
            assertEquals("UNCERTAIN_DISPATCH", handlerDb.findDispatchRecord(uuid).state);
            assertEquals("SENT_OK", handlerDb.findCallbacksForMessage(uuid).get(0).state);
            List<String> keys = outboxKeys(handlerDb, uuid);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"), keys);
            assertAtMostOnePerKey(keys);
            Log.i(TAG, "E2 ok state=UNCERTAIN_DISPATCH outbox=" + keys);
        } finally {
            coordinatorDb.close();
            handlerDb.close();
        }
    }

    /** E3: doble SENT duplicado concurrente (carrera libre); sin duplicados ni transicion invalida. */
    @Test
    public void e3_duplicateConcurrentSent() throws Exception {
        final String uuid = "uuid-p0emur-e3";
        seed(db, uuid, "lease-p0emur-e3");
        final GatewayLocalDb db1 = new GatewayLocalDb(tempContext);
        final GatewayLocalDb db2 = new GatewayLocalDb(tempContext);
        try {
            final CyclicBarrier barrier = new CyclicBarrier(2);
            final AtomicReference<SmsCallbackHandler.HandlerResult> r1 = new AtomicReference<>();
            final AtomicReference<SmsCallbackHandler.HandlerResult> r2 = new AtomicReference<>();
            final AtomicReference<Throwable> e1 = new AtomicReference<>();
            final AtomicReference<Throwable> e2 = new AtomicReference<>();
            Thread t1 = new Thread(() -> {
                try {
                    barrier.await(5, TimeUnit.SECONDS);
                    r1.set(SmsCallbackHandler.handle(tempContext, "SENT", "corr-" + uuid, 0,
                            Activity.RESULT_OK, 2000L, db1));
                } catch (Throwable t) { e1.set(t); }
            }, "P0EMUR-E3-A");
            Thread t2 = new Thread(() -> {
                try {
                    barrier.await(5, TimeUnit.SECONDS);
                    r2.set(SmsCallbackHandler.handle(tempContext, "SENT", "corr-" + uuid, 0,
                            Activity.RESULT_OK, 2100L, db2));
                } catch (Throwable t) { e2.set(t); }
            }, "P0EMUR-E3-B");
            t1.start(); t2.start();
            t1.join(10000); t2.join(10000);
            assertFalse("E3 t1 timeout", t1.isAlive());
            assertFalse("E3 t2 timeout", t2.isAlive());
            Log.i(TAG, "E3 err1=" + e1.get() + " err2=" + e2.get()
                    + " code1=" + (r1.get() != null ? r1.get().code : "<null>")
                    + " code2=" + (r2.get() != null ? r2.get().code : "<null>"));
            if (e1.get() != null) assertTrue("E3 err1 not busy: " + e1.get(), isBusy(e1.get()));
            if (e2.get() != null) assertTrue("E3 err2 not busy: " + e2.get(), isBusy(e2.get()));
            // Si un hilo fallo por busy sin resultado, reintento secuencial del callback (idempotente)
            // para verificar la rama duplicado; se registra como observacion, no como exito de carrera.
            if (r1.get() == null || r2.get() == null) {
                Log.i(TAG, "E3 note=one-side-busy-null-result; sequential-duplicate-check");
                SmsCallbackHandler.HandlerResult dup = SmsCallbackHandler.handle(tempContext, "SENT",
                        "corr-" + uuid, 0, Activity.RESULT_OK, 2200L, db1);
                Log.i(TAG, "E3 sequentialRetryCode=" + dup.code);
            }
            assertEquals("SENT_OK", db1.findDispatchRecord(uuid).state);
            assertEquals("SENT_OK", db1.findCallbacksForMessage(uuid).get(0).state);
            List<String> keys = outboxKeys(db1, uuid);
            assertEquals(Collections.singletonList(uuid + ":ENVIADO"), keys);
            assertAtMostOnePerKey(keys);
        } finally {
            db2.close();
            db1.close();
        }
    }

    /** E4: interrupcion simulada entre CAS a UNCERTAIN y enqueue (reader descarta 1er enqueue);
     *  cierre/reapertura; recuperacion en rama terminal recrea exactamente 1 Outbox idempotente. */
    @Test
    public void e4_interruptionBetweenTransitionAndEnqueue() {
        String uuid = "uuid-p0emur-e4";
        seed(db, uuid, "lease-p0emur-e4");
        GatewayLocalDb coordDb1 = new GatewayLocalDb(tempContext);
        DropFirstEnqueueReader dropReader = new DropFirstEnqueueReader(coordDb1);
        GatewayDispatchCoordinator coord1 = new GatewayDispatchCoordinator(tempContext,
                new StubConfigStore(), () -> null, dropReader, null, Collections::emptyList);
        GatewayDispatchCoordinator.D1RecoveryResult first =
                coord1.recoverStaleDispatchIfExpired(uuid, 1100L + 111000L);
        assertEquals("RECOVERED", first.outcome);
        assertTrue(first.transitioned);
        assertFalse("first enqueue must be dropped by simulation", first.reportEnqueued);
        assertTrue("simulation must have dropped exactly the first enqueue", dropReader.wasDropped());
        assertEquals("UNCERTAIN_DISPATCH", coordDb1.findDispatchRecord(uuid).state);
        assertTrue("no Outbox expected after simulated interruption",
                outboxKeys(coordDb1, uuid).isEmpty());
        coordDb1.close();
        // Reinicio simulado: instancias nuevas sobre el mismo archivo.
        GatewayLocalDb checkDb = new GatewayLocalDb(tempContext);
        try {
            assertEquals("UNCERTAIN_DISPATCH", checkDb.findDispatchRecord(uuid).state);
            assertTrue(outboxKeys(checkDb, uuid).isEmpty());
        } finally {
            checkDb.close();
        }
        GatewayLocalDb coordDb2 = new GatewayLocalDb(tempContext);
        try {
            GatewayDispatchCoordinator coord2 = coordinatorFor(coordDb2);
            GatewayDispatchCoordinator.D1RecoveryResult second =
                    coord2.recoverStaleDispatchIfExpired(uuid, 113000L);
            assertEquals("ALREADY_TERMINAL", second.outcome);
            assertFalse(second.transitioned);
            assertTrue(second.reportEnqueued);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"),
                    outboxKeys(coordDb2, uuid));
            // Idempotencia: segunda recuperacion no duplica.
            GatewayDispatchCoordinator.D1RecoveryResult third =
                    coord2.recoverStaleDispatchIfExpired(uuid, 114000L);
            assertEquals("ALREADY_TERMINAL", third.outcome);
            List<String> keys = outboxKeys(coordDb2, uuid);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"), keys);
            assertAtMostOnePerKey(keys);
            Log.i(TAG, "E4 ok second=" + second.outcome + " enqueued=" + second.reportEnqueued
                    + " outbox=" + keys);
        } finally {
            coordDb2.close();
        }
    }

    /** E5: doble recuperacion concurrente tras reapertura (carrera libre); sin duplicados ni perdida. */
    @Test
    public void e5_doubleRecoveryAfterReopen() throws Exception {
        final String uuid = "uuid-p0emur-e5";
        seed(db, uuid, "lease-p0emur-e5");
        // Llevar a UNCERTAIN_DISPATCH con Outbox por recuperacion secuencial real.
        GatewayDispatchCoordinator setupCoord = coordinatorFor(db);
        GatewayDispatchCoordinator.D1RecoveryResult setup =
                setupCoord.recoverStaleDispatchIfExpired(uuid, 1100L + 111000L);
        assertEquals("RECOVERED", setup.outcome);
        db.close();
        db = new GatewayLocalDb(tempContext);
        assertEquals("UNCERTAIN_DISPATCH", db.findDispatchRecord(uuid).state);
        assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"), outboxKeys(db, uuid));

        final GatewayLocalDb dbA = new GatewayLocalDb(tempContext);
        final GatewayLocalDb dbB = new GatewayLocalDb(tempContext);
        try {
            final GatewayDispatchCoordinator coordA = coordinatorFor(dbA);
            final GatewayDispatchCoordinator coordB = coordinatorFor(dbB);
            final CyclicBarrier barrier = new CyclicBarrier(2);
            final AtomicReference<GatewayDispatchCoordinator.D1RecoveryResult> ra = new AtomicReference<>();
            final AtomicReference<GatewayDispatchCoordinator.D1RecoveryResult> rb = new AtomicReference<>();
            final AtomicReference<Throwable> ea = new AtomicReference<>();
            final AtomicReference<Throwable> eb = new AtomicReference<>();
            Thread ta = new Thread(() -> {
                try {
                    barrier.await(5, TimeUnit.SECONDS);
                    ra.set(coordA.recoverStaleDispatchIfExpired(uuid, 120000L));
                } catch (Throwable t) { ea.set(t); }
            }, "P0EMUR-E5-A");
            Thread tb = new Thread(() -> {
                try {
                    barrier.await(5, TimeUnit.SECONDS);
                    rb.set(coordB.recoverStaleDispatchIfExpired(uuid, 121000L));
                } catch (Throwable t) { eb.set(t); }
            }, "P0EMUR-E5-B");
            ta.start(); tb.start();
            ta.join(10000); tb.join(10000);
            assertFalse("E5 ta timeout", ta.isAlive());
            assertFalse("E5 tb timeout", tb.isAlive());
            Log.i(TAG, "E5 errA=" + ea.get() + " errB=" + eb.get()
                    + " outA=" + (ra.get() != null ? ra.get().outcome : "<null>")
                    + " outB=" + (rb.get() != null ? rb.get().outcome : "<null>"));
            if (ea.get() != null) assertTrue("E5 errA not busy: " + ea.get(), isBusy(ea.get()));
            if (eb.get() != null) assertTrue("E5 errB not busy: " + eb.get(), isBusy(eb.get()));
            if (ra.get() != null) assertEquals("ALREADY_TERMINAL", ra.get().outcome);
            if (rb.get() != null) assertEquals("ALREADY_TERMINAL", rb.get().outcome);
            assertEquals("UNCERTAIN_DISPATCH", dbA.findDispatchRecord(uuid).state);
            List<String> keys = outboxKeys(dbA, uuid);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"), keys);
            assertAtMostOnePerKey(keys);
        } finally {
            dbB.close();
            dbA.close();
        }
        // Persistencia tras cierre/reapertura.
        db.close();
        db = new GatewayLocalDb(tempContext);
        assertEquals("UNCERTAIN_DISPATCH", db.findDispatchRecord(uuid).state);
        assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"), outboxKeys(db, uuid));
        Log.i(TAG, "E5 ok persisted-after-reopen");
    }
}
