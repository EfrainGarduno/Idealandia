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
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

@RunWith(AndroidJUnit4.class)
public class GatewaySmsS5Test {

    private static final String TAG = "S5TEST";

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
                if (rec != null) rec.log("HOOK-PAUSE-INTERRUPTED method=" + methodName + " phase=" + phaseName);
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
            long tIn = System.nanoTime();
            CallbackRecord out = super.recordCallback(cid, partIndex, kind, resultCode, nowMs);
            long durMs = (System.nanoTime() - tIn) / 1000000L;
            rec.log("HOOK recordCallback exit corrState=" + (out != null ? out.state : "<null>")
                    + " corrUpdatedAtMs=" + (out != null ? out.updatedAtMs : -1) + " durMs=" + durMs);
            gate.maybePause("recordCallback", "after");
            return out;
        }

        @Override
        public int updateStateIfInStates(String uuid, String newState, Integer carrier,
                                         String ec, String ed, long nowMs, String... allowed) {
            gate.maybePause("updateStateIfInStates", "before");
            long tIn = System.nanoTime();
            int rows = super.updateStateIfInStates(uuid, newState, carrier, ec, ed, nowMs, allowed);
            long durMs = (System.nanoTime() - tIn) / 1000000L;
            rec.log("HOOK updateStateIfInStates exit newState=" + newState + " rows=" + rows + " durMs=" + durMs);
            gate.maybePause("updateStateIfInStates", "after");
            return rows;
        }

        @Override
        public boolean enqueueReport(String uuid, String lease, JSONObject payload, String estado,
                                     long nowMs, long nextRetry) {
            gate.maybePause("enqueueReport", "before");
            long tIn = System.nanoTime();
            boolean ok = super.enqueueReport(uuid, lease, payload, estado, nowMs, nextRetry);
            long durMs = (System.nanoTime() - tIn) / 1000000L;
            rec.log("HOOK enqueueReport exit estado=" + estado + " ok=" + ok + " durMs=" + durMs);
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
            List<GatewayLocalDb.OutboxRecord> out = db.findOutboxRecordsForMessage(u);
            rec.log("HOOK-REC findOutboxForMessage count=" + out.size());
            return out;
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
        tempDbFile = new File(baseContext.getCacheDir(), "gw-s5-test.db");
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
    public void s5_transicionCompletaAntesDelEnqueue() throws Exception {
        final Recorder rec = new Recorder();
        final String uuid = "uuid-s5-1";
        final String eventKey = uuid + ":ENVIADO";
        final String uncertainKey = uuid + ":UNCERTAIN_DISPATCH";
        final PauseGate gateCb = new PauseGate();
        final HookedDb hCb = new HookedDb(tempContext, rec, gateCb);
        final GatewayLocalDb hRec = new GatewayLocalDb(tempContext);
        final GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        Thread cbThread = null;
        Thread recThread = null;
        try {
            seed(hMain, uuid, "lease-" + uuid);
            rec.log("S5 init dispatch=" + hMain.findDispatchRecord(uuid).state
                    + " corr=" + hMain.findCallbacksForMessage(uuid).get(0).state
                    + " outboxN=" + outboxCountByKey(hMain, eventKey)
                    + " uncertainN=" + outboxCountByKey(hMain, uncertainKey)
                    + " outbox=" + outboxKeys(hMain, uuid));
            assertEquals("SENT_INVOKED", hMain.findDispatchRecord(uuid).state);
            assertEquals("PENDING_SENT", hMain.findCallbacksForMessage(uuid).get(0).state);
            assertEquals(0, outboxCountByKey(hMain, eventKey));
            assertEquals(0, outboxCountByKey(hMain, uncertainKey));
            assertTrue(outboxKeys(hMain, uuid).isEmpty());

            gateCb.arm("S5-CB", "enqueueReport", "before", rec);
            final AtomicReference<SmsCallbackHandler.HandlerResult> cbRes = new AtomicReference<>();
            final AtomicReference<Throwable> cbErr = new AtomicReference<>();
            cbThread = new Thread(() -> {
                try {
                    cbRes.set(SmsCallbackHandler.handle(tempContext, "SENT", "corr-" + uuid, 0,
                            Activity.RESULT_OK, 112200L, hCb));
                } catch (Throwable t) { cbErr.set(t); }
            }, "S5-CB");
            cbThread.start();

            boolean pausedOk = gateCb.paused.await(5, TimeUnit.SECONDS);
            String dispatchMid = hMain.findDispatchRecord(uuid).state;
            String corrMid = hMain.findCallbacksForMessage(uuid).get(0).state;
            List<String> outboxMid = outboxKeys(hMain, uuid);
            int enviadoMidN = outboxCountByKey(hMain, eventKey);
            int uncertainMidN = outboxCountByKey(hMain, uncertainKey);
            rec.log("S5 CB pausedConfirmed=" + pausedOk
                    + " cbAlive=" + cbThread.isAlive()
                    + " dispatchSeenByMain=" + dispatchMid
                    + " corrSeenByMain=" + corrMid
                    + " outboxSeenByMain=" + outboxMid
                    + " enviadoN=" + enviadoMidN
                    + " uncertainN=" + uncertainMidN);
            assertTrue("S5 CB no llego a la pausa en 5s", pausedOk);
            assertTrue("S5 CB debe seguir vivo en la pausa", cbThread.isAlive());
            assertTrue("S5 CAS CB debe afectar 1 fila antes de la pausa",
                    rec.has("HOOK updateStateIfInStates exit newState=SENT_OK rows=1"));
            assertFalse("S5 enqueueReport todavia no debe haber ejecutado super",
                    rec.has("HOOK enqueueReport exit estado=ENVIADO"));
            assertEquals("SENT_OK", dispatchMid);
            assertEquals("SENT_OK", corrMid);
            assertTrue("MAIN Outbox ENVIADO debe estar vacio durante la ventana", outboxMid.isEmpty());
            assertEquals(0, enviadoMidN);
            assertEquals(0, uncertainMidN);

            final HookedReader reader = new HookedReader(hRec, rec, new PauseGate());
            final GatewayDispatchCoordinator coordinator = new GatewayDispatchCoordinator(tempContext,
                    new StubConfigStore(), () -> null, reader, null, Collections::emptyList);
            final AtomicReference<GatewayDispatchCoordinator.D1RecoveryResult> recRes = new AtomicReference<>();
            final AtomicReference<Throwable> recErr = new AtomicReference<>();
            recThread = new Thread(() -> {
                try {
                    recRes.set(coordinator.recoverStaleDispatchIfExpired(uuid, 113200L));
                } catch (Throwable t) { recErr.set(t); }
            }, "S5-REC");
            recThread.start();
            recThread.join(10000);
            assertFalse("S5 REC timeout", recThread.isAlive());
            rec.log("S5 REC done err=" + recErr.get()
                    + " outcome=" + (recRes.get() != null ? recRes.get().outcome : "<null>")
                    + " state=" + (recRes.get() != null ? recRes.get().state : "<null>")
                    + " transitioned=" + (recRes.get() != null ? recRes.get().transitioned : "<null>")
                    + " reportEnqueued=" + (recRes.get() != null ? recRes.get().reportEnqueued : "<null>")
                    + " hasLease=" + (recRes.get() != null ? recRes.get().hasLease : "<null>")
                    + " stale=" + (recRes.get() != null ? recRes.get().stale : "<null>")
                    + " cbAliveWhileRecRan=" + cbThread.isAlive());
            assertNull(recErr.get());
            assertNotNull(recRes.get());
            assertEquals("ALREADY_TERMINAL", recRes.get().outcome);
            assertEquals("SENT_OK", recRes.get().state);
            assertFalse(recRes.get().transitioned);
            assertFalse(recRes.get().reportEnqueued);
            assertTrue(recRes.get().hasLease);
            assertFalse(recRes.get().stale);
            assertTrue("REC debe leer SENT_OK terminal",
                    rec.has("HOOK-REC findDispatchByUuid state=SENT_OK"));
            assertFalse("REC terminal no debe ejecutar CAS",
                    rec.has("HOOK-REC updateDispatchStateIfInStates"));
            assertFalse("REC terminal no debe ejecutar enqueue",
                    rec.has("HOOK-REC enqueueDispatchReport"));
            assertTrue("CB debe seguir pausado tras REC", cbThread.isAlive());

            String dispatchAfterRec = hMain.findDispatchRecord(uuid).state;
            String corrAfterRec = hMain.findCallbacksForMessage(uuid).get(0).state;
            List<String> outboxAfterRec = outboxKeys(hMain, uuid);
            rec.log("S5 afterREC dispatchSeenByMain=" + dispatchAfterRec
                    + " corrSeenByMain=" + corrAfterRec
                    + " outboxSeenByMain=" + outboxAfterRec
                    + " enviadoN=" + outboxCountByKey(hMain, eventKey)
                    + " uncertainN=" + outboxCountByKey(hMain, uncertainKey)
                    + " cbAlive=" + cbThread.isAlive());
            assertEquals("SENT_OK", dispatchAfterRec);
            assertEquals("SENT_OK", corrAfterRec);
            assertTrue("REC no debe crear ENVIADO ni UNCERTAIN durante la ventana", outboxAfterRec.isEmpty());
            assertEquals(0, outboxCountByKey(hMain, eventKey));
            assertEquals(0, outboxCountByKey(hMain, uncertainKey));

            gateCb.releaseAll();
            cbThread.join(10000);
            assertFalse("S5 CB timeout", cbThread.isAlive());
            rec.log("S5 CB done err=" + cbErr.get()
                    + " code=" + (cbRes.get() != null ? cbRes.get().code : "<null>")
                    + " state=" + (cbRes.get() != null ? cbRes.get().dispatchState : "<null>")
                    + " errorKind=" + (cbRes.get() != null ? cbRes.get().errorKind : "<null>")
                    + " reportEnqueued=" + (cbRes.get() != null ? cbRes.get().reportEnqueued : "<null>"));
            assertNull(cbErr.get());
            assertNotNull(cbRes.get());
            assertEquals("SENT_OK", cbRes.get().code);
            assertEquals("SENT_OK", cbRes.get().dispatchState);
            assertEquals("NONE", cbRes.get().errorKind);
            assertTrue(cbRes.get().reportEnqueued);
            assertTrue("CB enqueue debe completar tras liberacion",
                    rec.has("HOOK enqueueReport exit estado=ENVIADO ok=true"));

            assertEquals("SENT_OK", hMain.findDispatchRecord(uuid).state);
            List<GatewayLocalDb.CallbackRecord> corrs = hMain.findCallbacksForMessage(uuid);
            assertEquals(1, corrs.size());
            assertEquals("SENT_OK", corrs.get(0).state);
            assertEquals(Collections.singletonList(eventKey), outboxKeys(hMain, uuid));
            assertEquals(1, outboxCountByKey(hMain, eventKey));
            assertEquals(0, outboxCountByKey(hMain, uncertainKey));
            List<GatewayLocalDb.OutboxRecord> outbox = hMain.findOutboxRecordsForMessage(uuid);
            assertEquals(1, outbox.size());
            assertEquals(uuid, outbox.get(0).mensajeUuid);
            assertEquals(eventKey, outbox.get(0).eventKey);
            assertEquals("ENVIADO", outbox.get(0).estadoResultado);
            assertEquals("PENDING", outbox.get(0).state);
            rec.log("S5 EVENTS " + rec.joined());
        } finally {
            gateCb.releaseAll();
            if (recThread != null) recThread.join(10000);
            if (cbThread != null) cbThread.join(10000);
            hMain.close();
            hRec.close();
            hCb.close();
        }
        GatewayLocalDb h4 = new GatewayLocalDb(tempContext);
        try {
            assertEquals("SENT_OK tras reapertura", "SENT_OK", h4.findDispatchRecord(uuid).state);
            assertEquals("SENT_OK", h4.findCallbacksForMessage(uuid).get(0).state);
            assertEquals(Collections.singletonList(eventKey), outboxKeys(h4, uuid));
            assertEquals(1, outboxCountByKey(h4, eventKey));
            assertEquals(0, outboxCountByKey(h4, uncertainKey));
            List<GatewayLocalDb.OutboxRecord> outbox = h4.findOutboxRecordsForMessage(uuid);
            assertEquals(1, outbox.size());
            assertEquals("ENVIADO", outbox.get(0).estadoResultado);
            assertEquals("PENDING", outbox.get(0).state);
            rec.log("S5 REOPEN ok state=SENT_OK corr=SENT_OK outboxN=1 key=" + eventKey);
        } finally {
            h4.close();
        }
    }
}
