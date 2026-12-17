package mx.com.idealandia.app.gateway;

import android.app.Activity;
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
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

/**
 * S1/S2 dirigidos (diseno Gateway_SMS_P0-B-D_revision1_diseno.md):
 * intercalaciones forzadas entre transacciones callback vs recuperacion,
 * con hooks test-side selectivos (hilo+metodo+fase+primer encuentro).
 * Sin produccion modificada, sin transporte, sin red.
 */
@RunWith(AndroidJUnit4.class)
public class GatewayP0S1S2Test {

    private static final String TAG = "P0S1S2";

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

    /** Pausa selectiva compartida: hilo + metodo + fase(before/after) + primer encuentro. */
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
                if (rec != null) rec.log("HOOK-PAUSE-EXIT method=" + methodName + " released=" + ok);
                if (!ok) throw new AssertionError("hook timeout esperando liberacion en " + methodName);
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
                throw new RuntimeException("hook interrumpido en " + methodName, ie);
            }
        }

        void releaseAll() { release.countDown(); }
    }

    private static class HookedDb extends GatewayLocalDb {
        final Recorder rec;
        final PauseGate gate;
        HookedDb(Context ctx, Recorder r, PauseGate g) { super(ctx); this.rec = r; this.gate = g; }

        @Override
        public CallbackRecord recordCallback(String cid, int partIndex, String kind, int resultCode, long nowMs) {
            gate.maybePause("recordCallback", "before");
            CallbackRecord out = super.recordCallback(cid, partIndex, kind, resultCode, nowMs);
            rec.log("HOOK recordCallback exit corrState=" + (out != null ? out.state : "<null>"));
            gate.maybePause("recordCallback", "after");
            return out;
        }

        @Override
        public int updateStateIfInStates(String uuid, String newState, Integer carrier,
                                         String ec, String ed, long nowMs, String... allowed) {
            gate.maybePause("updateStateIfInStates", "before");
            int rows = super.updateStateIfInStates(uuid, newState, carrier, ec, ed, nowMs, allowed);
            rec.log("HOOK updateStateIfInStates exit newState=" + newState + " rows=" + rows);
            gate.maybePause("updateStateIfInStates", "after");
            return rows;
        }

        @Override
        public boolean enqueueReport(String uuid, String lease, JSONObject payload, String estado,
                                     long nowMs, long nextRetry) {
            gate.maybePause("enqueueReport", "before");
            boolean ok = super.enqueueReport(uuid, lease, payload, estado, nowMs, nextRetry);
            rec.log("HOOK enqueueReport exit estado=" + estado + " ok=" + ok);
            gate.maybePause("enqueueReport", "after");
            return ok;
        }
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
            return db.findOutboxRecordsForMessage(u);
        }
        @Override public int updateDispatchStateIfInStates(String u, String s, String ec, String ed, long nowMs, String... allowed) {
            gate.maybePause("updateDispatchStateIfInStates", "before");
            int rows = db.updateStateIfInStates(u, s, null, ec, ed, nowMs, allowed);
            rec.log("HOOK-REC updateDispatchStateIfInStates exit newState=" + s + " rows=" + rows);
            gate.maybePause("updateDispatchStateIfInStates", "after");
            return rows;
        }
        @Override public boolean enqueueDispatchReport(String u, String lease, JSONObject p, String estado, long nowMs) {
            gate.maybePause("enqueueDispatchReport", "before");
            boolean ok = db.enqueueReport(u, lease, p, estado, nowMs, nowMs);
            rec.log("HOOK-REC enqueueDispatchReport exit estado=" + estado + " ok=" + ok);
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
        tempDbFile = new File(baseContext.getCacheDir(), "gw-p0s1s2-test.db");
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

    @Test
    public void s1_callbackGana() throws Exception {
        final Recorder rec = new Recorder();
        final String uuid = "uuid-p0s1s2-s1";
        final PauseGate gateCb = new PauseGate();
        final PauseGate gateRec = new PauseGate();
        final HookedDb h1 = new HookedDb(tempContext, rec, gateCb);
        final GatewayLocalDb h2 = new GatewayLocalDb(tempContext);
        final GatewayLocalDb h3 = new GatewayLocalDb(tempContext);
        Thread cbThread = null;
        Thread recThread = null;
        try {
            seed(h1, uuid, "lease-" + uuid);
            rec.log("S1 init dispatch=" + h3.findDispatchRecord(uuid).state
                    + " corr=" + h3.findCallbacksForMessage(uuid).get(0).state);

            final HookedReader reader = new HookedReader(h2, rec, gateRec);
            gateRec.arm("S1-REC", "updateDispatchStateIfInStates", "before", rec);
            final GatewayDispatchCoordinator coordinator = new GatewayDispatchCoordinator(tempContext,
                    new StubConfigStore(), () -> null, reader, null, Collections::emptyList);
            final AtomicReference<GatewayDispatchCoordinator.D1RecoveryResult> recRes = new AtomicReference<>();
            final AtomicReference<Throwable> recErr = new AtomicReference<>();
            recThread = new Thread(() -> {
                try {
                    recRes.set(coordinator.recoverStaleDispatchIfExpired(uuid, 1100L + 111000L));
                } catch (Throwable t) { recErr.set(t); }
            }, "S1-REC");
            recThread.start();

            boolean pausedOk = gateRec.paused.await(5, TimeUnit.SECONDS);
            rec.log("S1 REC pausedConfirmed=" + pausedOk
                    + " stateSeenByH3=" + h3.findDispatchRecord(uuid).state);
            assertTrue("S1 REC no llego a la pausa en 5s", pausedOk);
            assertEquals("SENT_INVOKED", h3.findDispatchRecord(uuid).state);

            final AtomicReference<SmsCallbackHandler.HandlerResult> cbRes = new AtomicReference<>();
            final AtomicReference<Throwable> cbErr = new AtomicReference<>();
            cbThread = new Thread(() -> {
                try {
                    cbRes.set(SmsCallbackHandler.handle(tempContext, "SENT", "corr-" + uuid, 0,
                            Activity.RESULT_OK, 112200L, h1));
                } catch (Throwable t) { cbErr.set(t); }
            }, "S1-CB");
            cbThread.start();
            cbThread.join(10000);
            assertFalse("S1 CB timeout", cbThread.isAlive());
            rec.log("S1 CB done err=" + cbErr.get() + " code=" + (cbRes.get() != null ? cbRes.get().code : "<null>")
                    + " stateSeenByH3=" + h3.findDispatchRecord(uuid).state
                    + " outbox=" + outboxKeys(h3, uuid));
            assertEquals(null, cbErr.get());
            assertNotNull(cbRes.get());
            assertEquals("SENT_OK", cbRes.get().code);
            assertTrue(cbRes.get().reportEnqueued);
            assertTrue("S1 CAS CB debe afectar 1 fila", rec.has("HOOK updateStateIfInStates exit newState=SENT_OK rows=1"));
            assertEquals("SENT_OK", h3.findDispatchRecord(uuid).state);
            assertEquals(Collections.singletonList(uuid + ":ENVIADO"), outboxKeys(h3, uuid));

            gateRec.releaseAll();
            recThread.join(10000);
            assertFalse("S1 REC timeout", recThread.isAlive());
            rec.log("S1 REC done err=" + recErr.get()
                    + " outcome=" + (recRes.get() != null ? recRes.get().outcome : "<null>"));
            assertEquals(null, recErr.get());
            assertNotNull(recRes.get());
            assertEquals("ALREADY_TERMINAL", recRes.get().outcome);
            assertFalse(recRes.get().transitioned);
            assertTrue("S1 CAS REC debe afectar 0 filas",
                    rec.has("HOOK-REC updateDispatchStateIfInStates exit newState=UNCERTAIN_DISPATCH rows=0"));
            assertEquals("SENT_OK", h3.findDispatchRecord(uuid).state);
            assertEquals("SENT_OK", h3.findCallbacksForMessage(uuid).get(0).state);
            assertEquals(Collections.singletonList(uuid + ":ENVIADO"), outboxKeys(h3, uuid));
            rec.log("S1 EVENTS " + rec.joined());
        } finally {
            gateRec.releaseAll();
            gateCb.releaseAll();
            if (cbThread != null) cbThread.join(10000);
            if (recThread != null) recThread.join(10000);
            h3.close();
            h2.close();
            h1.close();
        }
        GatewayLocalDb h4 = new GatewayLocalDb(tempContext);
        try {
            assertEquals("SENT_OK tras reapertura", "SENT_OK", h4.findDispatchRecord(uuid).state);
            assertEquals(Collections.singletonList(uuid + ":ENVIADO"), outboxKeys(h4, uuid));
            rec.log("S1 REOPEN ok state=SENT_OK outbox=[uuid:ENVIADO]");
        } finally {
            h4.close();
        }
    }

    @Test
    public void s2_recuperacionGana() throws Exception {
        final Recorder rec = new Recorder();
        final String uuid = "uuid-p0s1s2-s2";
        final PauseGate gateCb = new PauseGate();
        final PauseGate gateRec = new PauseGate();
        final HookedDb h1 = new HookedDb(tempContext, rec, gateCb);
        final GatewayLocalDb h2 = new GatewayLocalDb(tempContext);
        final GatewayLocalDb h3 = new GatewayLocalDb(tempContext);
        Thread cbThread = null;
        try {
            seed(h1, uuid, "lease-" + uuid);
            rec.log("S2 init dispatch=" + h3.findDispatchRecord(uuid).state
                    + " corr=" + h3.findCallbacksForMessage(uuid).get(0).state);

            gateCb.arm("S2-CB", "updateStateIfInStates", "before", rec);
            final AtomicReference<SmsCallbackHandler.HandlerResult> cbRes = new AtomicReference<>();
            final AtomicReference<Throwable> cbErr = new AtomicReference<>();
            cbThread = new Thread(() -> {
                try {
                    cbRes.set(SmsCallbackHandler.handle(tempContext, "SENT", "corr-" + uuid, 0,
                            Activity.RESULT_OK, 112200L, h1));
                } catch (Throwable t) { cbErr.set(t); }
            }, "S2-CB");
            cbThread.start();

            boolean pausedOk = gateCb.paused.await(5, TimeUnit.SECONDS);
            rec.log("S2 CB pausedConfirmed=" + pausedOk);
            assertTrue("S2 CB no llego a la pausa en 5s", pausedOk);
            GatewayLocalDb.CallbackRecord corrMid = h3.findCallbacksForMessage(uuid).get(0);
            String dispatchMid = h3.findDispatchRecord(uuid).state;
            rec.log("S2 ventana E9c corrSeenByH3=" + corrMid.state + " dispatchSeenByH3=" + dispatchMid);
            assertEquals("SENT_OK", corrMid.state);
            assertEquals("SENT_INVOKED", dispatchMid);

            final HookedReader reader = new HookedReader(h2, rec, gateRec);
            final GatewayDispatchCoordinator coordinator = new GatewayDispatchCoordinator(tempContext,
                    new StubConfigStore(), () -> null, reader, null, Collections::emptyList);
            GatewayDispatchCoordinator.D1RecoveryResult recResult =
                    coordinator.recoverStaleDispatchIfExpired(uuid, 1100L + 111000L);
            rec.log("S2 REC outcome=" + recResult.outcome + " transitioned=" + recResult.transitioned
                    + " enqueued=" + recResult.reportEnqueued
                    + " stateSeenByH3=" + h3.findDispatchRecord(uuid).state
                    + " outbox=" + outboxKeys(h3, uuid));
            assertEquals("RECOVERED", recResult.outcome);
            assertTrue(recResult.transitioned);
            assertTrue("S2 CAS REC debe afectar 1 fila",
                    rec.has("HOOK-REC updateDispatchStateIfInStates exit newState=UNCERTAIN_DISPATCH rows=1"));
            assertEquals("UNCERTAIN_DISPATCH", h3.findDispatchRecord(uuid).state);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"), outboxKeys(h3, uuid));

            gateCb.releaseAll();
            cbThread.join(10000);
            assertFalse("S2 CB timeout", cbThread.isAlive());
            rec.log("S2 CB done err=" + cbErr.get() + " code=" + (cbRes.get() != null ? cbRes.get().code : "<null>"));
            assertEquals(null, cbErr.get());
            assertNotNull(cbRes.get());
            assertEquals("ALREADY_RESOLVED", cbRes.get().code);
            assertFalse(cbRes.get().reportEnqueued);
            assertTrue("S2 CAS CB debe afectar 0 filas",
                    rec.has("HOOK updateStateIfInStates exit newState=SENT_OK rows=0"));
            assertEquals("UNCERTAIN_DISPATCH", h3.findDispatchRecord(uuid).state);
            assertEquals("SENT_OK", h3.findCallbacksForMessage(uuid).get(0).state);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"), outboxKeys(h3, uuid));
            rec.log("S2 EVENTS " + rec.joined());
        } finally {
            gateCb.releaseAll();
            gateRec.releaseAll();
            if (cbThread != null) cbThread.join(10000);
            h3.close();
            h2.close();
            h1.close();
        }
        GatewayLocalDb h4 = new GatewayLocalDb(tempContext);
        try {
            assertEquals("UNCERTAIN_DISPATCH tras reapertura", "UNCERTAIN_DISPATCH", h4.findDispatchRecord(uuid).state);
            assertEquals("SENT_OK", h4.findCallbacksForMessage(uuid).get(0).state);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"), outboxKeys(h4, uuid));
            rec.log("S2 REOPEN ok state=UNCERTAIN_DISPATCH corr=SENT_OK outbox=[uuid:UNCERTAIN_DISPATCH]");
        } finally {
            h4.close();
        }
    }
}
