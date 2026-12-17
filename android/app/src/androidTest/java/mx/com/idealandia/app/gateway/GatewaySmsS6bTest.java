package mx.com.idealandia.app.gateway;

import android.content.Context;
import android.content.ContextWrapper;
import android.database.Cursor;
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
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

@RunWith(AndroidJUnit4.class)
public class GatewaySmsS6bTest {

    private static final String TAG = "S6BTEST";

    private static class TempDbContext extends ContextWrapper {
        private final File dbFile;
        TempDbContext(Context base, File file) { super(base); this.dbFile = file; }
        @Override public Context getApplicationContext() { return this; }
        @Override public File getDatabasePath(String name) { return dbFile; }
    }

    private static class StubConfigStore extends GatewayConfigStore { }

    private static final class Recorder {
        private final long t0 = System.nanoTime();
        final List<String> events = Collections.synchronizedList(new ArrayList<String>());
        void log(String line) {
            long ms = (System.nanoTime() - t0) / 1000000L;
            String stamped = "[" + ms + "ms][" + Thread.currentThread().getName() + "] " + line;
            events.add(stamped);
            Log.i(TAG, stamped);
        }
        boolean has(String fragment) {
            synchronized (events) {
                for (String e : events) if (e.contains(fragment)) return true;
            }
            return false;
        }
        String joined() {
            synchronized (events) { return String.join(" ; ", events); }
        }
    }

    private static final class PauseGate {
        volatile String threadName;
        volatile String method;
        volatile String phase;
        final AtomicBoolean consumed = new AtomicBoolean(false);
        final CountDownLatch paused = new CountDownLatch(1);
        final CountDownLatch release = new CountDownLatch(1);
        volatile Recorder rec;

        void arm(String thread, String methodName, String phaseName, Recorder recorder) {
            this.threadName = thread;
            this.method = methodName;
            this.phase = phaseName;
            this.rec = recorder;
        }

        void maybePause(String methodName, String phaseName) {
            if (method == null || !method.equals(methodName) || !phaseName.equals(phase)
                    || !Thread.currentThread().getName().equals(threadName)) {
                return;
            }
            if (!consumed.compareAndSet(false, true)) return;
            if (rec != null) rec.log("HOOK-PAUSE-ENTER method=" + methodName + " phase=" + phaseName);
            paused.countDown();
            try {
                boolean ok = release.await(5, TimeUnit.SECONDS);
                if (rec != null) rec.log("HOOK-PAUSE-EXIT method=" + methodName + " phase=" + phaseName + " released=" + ok);
                if (!ok) throw new AssertionError("hook timeout esperando liberacion en " + methodName);
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
                if (rec != null) rec.log("HOOK-PAUSE-INTERRUPTED method=" + methodName + " phase=" + phaseName
                        + " interruptFlagRestored=" + Thread.currentThread().isInterrupted());
                throw new RuntimeException("interrupcion simulada en " + methodName, ie);
            }
        }

        void releaseAll() { release.countDown(); }
    }

    private static class HookedReader implements GatewayDispatchCoordinator.DispatchStatusReader {
        private final GatewayLocalDb db;
        final Recorder rec;
        final PauseGate gate;
        HookedReader(GatewayLocalDb db, Recorder r, PauseGate g) { this.db = db; this.rec = r; this.gate = g; }
        @Override public GatewayLocalDb.DispatchRecord findLatestDispatch() { return db.findLatestDispatchRecord(); }
        @Override public GatewayLocalDb.DispatchRecord findDispatchByUuid(String u) {
            gate.maybePause("findDispatchByUuid", "before");
            GatewayLocalDb.DispatchRecord out = db.findDispatchByUuid(u);
            rec.log("HOOK-REC findDispatchByUuid state=" + (out != null ? out.state : "<null>"));
            gate.maybePause("findDispatchByUuid", "after");
            return out;
        }
        @Override public List<GatewayLocalDb.OutboxRecord> findOutboxForMessage(String u) {
            List<GatewayLocalDb.OutboxRecord> out = db.findOutboxRecordsForMessage(u);
            rec.log("HOOK-REC findOutboxForMessage count=" + out.size());
            return out;
        }
        @Override public int updateDispatchStateIfInStates(String u, String s, String ec, String ed, long nowMs, String... allowed) {
            gate.maybePause("updateDispatchStateIfInStates", "before");
            long tIn = System.nanoTime();
            int rows = db.updateStateIfInStates(u, s, null, ec, ed, nowMs, allowed);
            long durMs = (System.nanoTime() - tIn) / 1000000L;
            rec.log("HOOK-REC updateDispatchStateIfInStates exit newState=" + s + " rows=" + rows + " durMs=" + durMs);
            gate.maybePause("updateDispatchStateIfInStates", "after");
            return rows;
        }
        @Override public boolean enqueueDispatchReport(String u, String lease, JSONObject p, String estado, long nowMs) {
            gate.maybePause("enqueueDispatchReport", "before");
            long tIn = System.nanoTime();
            boolean ok = db.enqueueReport(u, lease, p, estado, nowMs, nowMs);
            long durMs = (System.nanoTime() - tIn) / 1000000L;
            rec.log("HOOK-REC enqueueDispatchReport exit estado=" + estado + " ok=" + ok + " durMs=" + durMs);
            gate.maybePause("enqueueDispatchReport", "after");
            return ok;
        }
    }

    private Context baseContext;
    private File tempDbFile;
    private TempDbContext tempContext;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-s6b-test.db");
        deleteDbFiles(tempDbFile);
        tempContext = new TempDbContext(baseContext, tempDbFile);
    }

    @After
    public void tearDown() { deleteDbFiles(tempDbFile); }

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

    private List<String> outboxKeys(GatewayLocalDb target, String uuid) {
        List<String> keys = new ArrayList<>();
        String sql = "SELECT event_key FROM " + GatewayLocalDb.TABLE_REPORT_OUTBOX
                + " WHERE mensaje_uuid = ? ORDER BY id ASC";
        try (Cursor c = target.getReadableDatabase().rawQuery(sql, new String[]{uuid})) {
            while (c.moveToNext()) keys.add(c.getString(0));
        }
        return keys;
    }

    private int outboxCountByKey(GatewayLocalDb target, String eventKey) {
        String sql = "SELECT COUNT(*) FROM " + GatewayLocalDb.TABLE_REPORT_OUTBOX + " WHERE event_key = ?";
        try (Cursor c = target.getReadableDatabase().rawQuery(sql, new String[]{eventKey})) {
            return c.moveToFirst() ? c.getInt(0) : -1;
        }
    }

    @Test
    public void s6b_uncertainSinOutboxReconstruidoIdempotente() throws Exception {
        final Recorder rec = new Recorder();
        final String uuid = "uuid-s6b-1";
        final String uncertainKey = uuid + ":UNCERTAIN_DISPATCH";
        final String enviadoKey = uuid + ":ENVIADO";

        {
            final PauseGate gateRec = new PauseGate();
            final GatewayLocalDb hRec = new GatewayLocalDb(tempContext);
            final GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
            Thread recThread = null;
            try {
                seed(hMain, uuid, "lease-" + uuid);
                rec.log("S6B init dispatch=" + hMain.findDispatchRecord(uuid).state
                        + " corr=" + hMain.findCallbacksForMessage(uuid).get(0).state
                        + " uncertainN=" + outboxCountByKey(hMain, uncertainKey)
                        + " enviadoN=" + outboxCountByKey(hMain, enviadoKey)
                        + " outbox=" + outboxKeys(hMain, uuid));
                assertEquals("SENT_INVOKED", hMain.findDispatchRecord(uuid).state);
                assertEquals("PENDING_SENT", hMain.findCallbacksForMessage(uuid).get(0).state);
                assertEquals(0, outboxCountByKey(hMain, uncertainKey));
                assertEquals(0, outboxCountByKey(hMain, enviadoKey));

                final HookedReader reader = new HookedReader(hRec, rec, gateRec);
                final GatewayDispatchCoordinator coordinator = new GatewayDispatchCoordinator(tempContext,
                        new StubConfigStore(), () -> null, reader, null, Collections::emptyList);
                gateRec.arm("S6B-REC", "enqueueDispatchReport", "before", rec);
                final AtomicReference<GatewayDispatchCoordinator.D1RecoveryResult> recRes = new AtomicReference<>();
                final AtomicReference<Throwable> recThrow = new AtomicReference<>();
                recThread = new Thread(() -> {
                    try {
                        recRes.set(coordinator.recoverStaleDispatchIfExpired(uuid, 112100L));
                    } catch (Throwable t) { recThrow.set(t); }
                }, "S6B-REC");
                recThread.start();

                boolean pausedOk = gateRec.paused.await(5, TimeUnit.SECONDS);
                rec.log("S6B REC pausedConfirmed=" + pausedOk
                        + " recAlive=" + recThread.isAlive()
                        + " dispatchSeenByMain=" + hMain.findDispatchRecord(uuid).state
                        + " corrSeenByMain=" + hMain.findCallbacksForMessage(uuid).get(0).state
                        + " outboxSeenByMain=" + outboxKeys(hMain, uuid));
                assertTrue("S6B REC no llego a la pausa en 5s", pausedOk);
                assertTrue(recThread.isAlive());
                assertTrue("S6B CAS REC debe afectar 1 fila antes de la pausa",
                        rec.has("HOOK-REC updateDispatchStateIfInStates exit newState=UNCERTAIN_DISPATCH rows=1"));
                assertFalse("S6B enqueue real no debe ejecutarse antes de la interrupcion",
                        rec.has("HOOK-REC enqueueDispatchReport exit estado=UNCERTAIN_DISPATCH"));
                assertEquals("UNCERTAIN_DISPATCH", hMain.findDispatchRecord(uuid).state);
                assertEquals("PENDING_SENT", hMain.findCallbacksForMessage(uuid).get(0).state);
                assertTrue(outboxKeys(hMain, uuid).isEmpty());

                recThread.interrupt();
                rec.log("S6B interruptRequested recAliveBeforeJoin=" + recThread.isAlive());
                recThread.join(10000);
                assertFalse("S6B REC timeout tras interrupcion", recThread.isAlive());
                rec.log("S6B interruptedThreadDone threadAliveAfterJoin=false err=" + recThrow.get()
                        + " outcome=" + (recRes.get() != null ? recRes.get().outcome : "<null>")
                        + " state=" + (recRes.get() != null ? recRes.get().state : "<null>")
                        + " transitioned=" + (recRes.get() != null ? recRes.get().transitioned : "<null>")
                        + " reportEnqueued=" + (recRes.get() != null ? recRes.get().reportEnqueued : "<null>")
                        + " hasLease=" + (recRes.get() != null ? recRes.get().hasLease : "<null>")
                        + " stale=" + (recRes.get() != null ? recRes.get().stale : "<null>"));
                assertNull(recThrow.get());
                assertNotNull(recRes.get());
                assertEquals("RECOVERED", recRes.get().outcome);
                assertEquals("UNCERTAIN_DISPATCH", recRes.get().state);
                assertTrue(recRes.get().transitioned);
                assertFalse(recRes.get().reportEnqueued);
                assertTrue(recRes.get().hasLease);
                assertTrue(recRes.get().stale);
                assertTrue("El hook debe registrar la interrupcion simulada",
                        rec.has("HOOK-PAUSE-INTERRUPTED method=enqueueDispatchReport phase=before"));
                assertTrue("El hook debe restaurar el flag de interrupcion",
                        rec.has("interruptFlagRestored=true"));
                assertFalse("enqueue real no debe ejecutarse en la recuperacion interrumpida",
                        rec.has("HOOK-REC enqueueDispatchReport exit estado=UNCERTAIN_DISPATCH"));

                rec.log("S6B afterInterrupt dispatchSeenByMain=" + hMain.findDispatchRecord(uuid).state
                        + " corrSeenByMain=" + hMain.findCallbacksForMessage(uuid).get(0).state
                        + " outboxSeenByMain=" + outboxKeys(hMain, uuid)
                        + " uncertainN=" + outboxCountByKey(hMain, uncertainKey)
                        + " enviadoN=" + outboxCountByKey(hMain, enviadoKey)
                        + " threadAliveAfterJoin=false");
                assertEquals("UNCERTAIN_DISPATCH", hMain.findDispatchRecord(uuid).state);
                assertEquals("PENDING_SENT", hMain.findCallbacksForMessage(uuid).get(0).state);
                assertTrue(outboxKeys(hMain, uuid).isEmpty());
                assertEquals(0, outboxCountByKey(hMain, uncertainKey));
                assertEquals(0, outboxCountByKey(hMain, enviadoKey));
            } finally {
                gateRec.releaseAll();
                if (recThread != null) recThread.join(10000);
                hMain.close();
                hRec.close();
            }
        }

        final GatewayLocalDb hRec2 = new GatewayLocalDb(tempContext);
        try {
            rec.log("S6B reopenPreRecovery dispatch=" + hRec2.findDispatchRecord(uuid).state
                    + " corr=" + hRec2.findCallbacksForMessage(uuid).get(0).state
                    + " uncertainN=" + outboxCountByKey(hRec2, uncertainKey)
                    + " enviadoN=" + outboxCountByKey(hRec2, enviadoKey)
                    + " outbox=" + outboxKeys(hRec2, uuid));
            assertEquals("UNCERTAIN_DISPATCH", hRec2.findDispatchRecord(uuid).state);
            assertEquals("PENDING_SENT", hRec2.findCallbacksForMessage(uuid).get(0).state);
            assertTrue(outboxKeys(hRec2, uuid).isEmpty());

            final HookedReader reader2 = new HookedReader(hRec2, rec, new PauseGate());
            final GatewayDispatchCoordinator coordinator2 = new GatewayDispatchCoordinator(tempContext,
                    new StubConfigStore(), () -> null, reader2, null, Collections::emptyList);

            GatewayDispatchCoordinator.D1RecoveryResult rec1 =
                    coordinator2.recoverStaleDispatchIfExpired(uuid, 213200L);
            rec.log("S6B recovery1 done outcome=" + rec1.outcome
                    + " state=" + rec1.state
                    + " transitioned=" + rec1.transitioned
                    + " reportEnqueued=" + rec1.reportEnqueued
                    + " hasLease=" + rec1.hasLease
                    + " stale=" + rec1.stale
                    + " dispatchSeenByHRec2=" + hRec2.findDispatchRecord(uuid).state
                    + " outboxSeenByHRec2=" + outboxKeys(hRec2, uuid));
            assertEquals("ALREADY_TERMINAL", rec1.outcome);
            assertEquals("UNCERTAIN_DISPATCH", rec1.state);
            assertFalse(rec1.transitioned);
            assertTrue(rec1.reportEnqueued);
            assertTrue(rec1.hasLease);
            assertFalse(rec1.stale);
            assertEquals("UNCERTAIN_DISPATCH", hRec2.findDispatchRecord(uuid).state);
            assertEquals("PENDING_SENT", hRec2.findCallbacksForMessage(uuid).get(0).state);
            assertEquals(Collections.singletonList(uncertainKey), outboxKeys(hRec2, uuid));
            assertEquals(1, outboxCountByKey(hRec2, uncertainKey));
            assertEquals(0, outboxCountByKey(hRec2, enviadoKey));
            List<GatewayLocalDb.OutboxRecord> outbox1 = hRec2.findOutboxRecordsForMessage(uuid);
            assertEquals(1, outbox1.size());
            assertEquals(uuid, outbox1.get(0).mensajeUuid);
            assertEquals(uncertainKey, outbox1.get(0).eventKey);
            assertEquals("UNCERTAIN_DISPATCH", outbox1.get(0).estadoResultado);
            assertEquals("PENDING", outbox1.get(0).state);

            GatewayDispatchCoordinator.D1RecoveryResult rec2 =
                    coordinator2.recoverStaleDispatchIfExpired(uuid, 214200L);
            rec.log("S6B recovery2 done outcome=" + rec2.outcome
                    + " state=" + rec2.state
                    + " transitioned=" + rec2.transitioned
                    + " reportEnqueued=" + rec2.reportEnqueued
                    + " outboxSeenByHRec2=" + outboxKeys(hRec2, uuid));
            assertEquals("ALREADY_TERMINAL", rec2.outcome);
            assertEquals("UNCERTAIN_DISPATCH", rec2.state);
            assertFalse(rec2.transitioned);
            assertEquals("UNCERTAIN_DISPATCH", hRec2.findDispatchRecord(uuid).state);
            assertEquals(Collections.singletonList(uncertainKey), outboxKeys(hRec2, uuid));
            assertEquals(1, outboxCountByKey(hRec2, uncertainKey));
            assertEquals(0, outboxCountByKey(hRec2, enviadoKey));
            rec.log("S6B EVENTS " + rec.joined());
        } finally {
            hRec2.close();
        }

        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            assertEquals("UNCERTAIN_DISPATCH tras reapertura", "UNCERTAIN_DISPATCH",
                    hAfter.findDispatchRecord(uuid).state);
            assertEquals("PENDING_SENT", hAfter.findCallbacksForMessage(uuid).get(0).state);
            assertEquals(Collections.singletonList(uncertainKey), outboxKeys(hAfter, uuid));
            assertEquals(1, outboxCountByKey(hAfter, uncertainKey));
            assertEquals(0, outboxCountByKey(hAfter, enviadoKey));
            List<GatewayLocalDb.OutboxRecord> outbox = hAfter.findOutboxRecordsForMessage(uuid);
            assertEquals(1, outbox.size());
            assertEquals("UNCERTAIN_DISPATCH", outbox.get(0).estadoResultado);
            assertEquals("PENDING", outbox.get(0).state);
            rec.log("S6B REOPEN ok state=UNCERTAIN_DISPATCH corr=PENDING_SENT outboxN=1 key=" + uncertainKey);
        } finally {
            hAfter.close();
        }
    }
}
