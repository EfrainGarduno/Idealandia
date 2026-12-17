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
public class GatewaySmsS6aReplayTest {

    private static final String TAG = "S6AREPLAY";

    private static class TempDbContext extends ContextWrapper {
        private final File dbFile;
        TempDbContext(Context base, File file) { super(base); this.dbFile = file; }
        @Override public Context getApplicationContext() { return this; }
        @Override public File getDatabasePath(String name) { return dbFile; }
    }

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

    private Context baseContext;
    private File tempDbFile;
    private TempDbContext tempContext;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-s6a-replay-test.db");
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
    public void s6aVia1_replayReconstruyeEnviado() throws Exception {
        final Recorder rec = new Recorder();
        final String uuid = "uuid-s6a-replay-1";
        final String eventKey = uuid + ":ENVIADO";
        final String uncertainKey = uuid + ":UNCERTAIN_DISPATCH";

        {
            final PauseGate gateCb = new PauseGate();
            final HookedDb hCb = new HookedDb(tempContext, rec, gateCb);
            final GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
            Thread cbThread = null;
            try {
                seed(hMain, uuid, "lease-" + uuid);
                rec.log("S6A1 init dispatch=" + hMain.findDispatchRecord(uuid).state
                        + " corr=" + hMain.findCallbacksForMessage(uuid).get(0).state
                        + " outboxN=" + outboxCountByKey(hMain, eventKey)
                        + " uncertainN=" + outboxCountByKey(hMain, uncertainKey)
                        + " outbox=" + outboxKeys(hMain, uuid));
                assertEquals("SENT_INVOKED", hMain.findDispatchRecord(uuid).state);
                assertEquals("PENDING_SENT", hMain.findCallbacksForMessage(uuid).get(0).state);
                assertEquals(0, outboxCountByKey(hMain, eventKey));
                assertEquals(0, outboxCountByKey(hMain, uncertainKey));

                gateCb.arm("S6A1-CB", "enqueueReport", "before", rec);
                final AtomicReference<SmsCallbackHandler.HandlerResult> cbRes = new AtomicReference<>();
                final AtomicReference<Throwable> cbThrow = new AtomicReference<>();
                cbThread = new Thread(() -> {
                    try {
                        cbRes.set(SmsCallbackHandler.handle(tempContext, "SENT", "corr-" + uuid, 0,
                                Activity.RESULT_OK, 212200L, hCb));
                    } catch (Throwable t) { cbThrow.set(t); }
                }, "S6A1-CB");
                cbThread.start();

                boolean pausedOk = gateCb.paused.await(5, TimeUnit.SECONDS);
                rec.log("S6A1 CB pausedConfirmed=" + pausedOk
                        + " cbAlive=" + cbThread.isAlive()
                        + " dispatchSeenByMain=" + hMain.findDispatchRecord(uuid).state
                        + " corrSeenByMain=" + hMain.findCallbacksForMessage(uuid).get(0).state
                        + " outboxSeenByMain=" + outboxKeys(hMain, uuid));
                assertTrue("S6A1 CB no llego a la pausa en 5s", pausedOk);
                assertTrue(cbThread.isAlive());
                assertTrue("S6A1 CAS CB debe afectar 1 fila antes de la pausa",
                        rec.has("HOOK updateStateIfInStates exit newState=SENT_OK rows=1"));
                assertFalse("S6A1 enqueueReport super no debe haber ejecutado antes de la interrupcion",
                        rec.has("HOOK enqueueReport exit estado=ENVIADO"));
                assertEquals("SENT_OK", hMain.findDispatchRecord(uuid).state);
                assertEquals("SENT_OK", hMain.findCallbacksForMessage(uuid).get(0).state);
                assertTrue(outboxKeys(hMain, uuid).isEmpty());

                cbThread.interrupt();
                rec.log("S6A1 interruptRequested cbAliveBeforeJoin=" + cbThread.isAlive());
                cbThread.join(10000);
                assertFalse("S6A1 CB timeout tras interrupcion", cbThread.isAlive());
                rec.log("S6A1 interruptedThreadDone threadAliveAfterJoin=false err=" + cbThrow.get()
                        + " code=" + (cbRes.get() != null ? cbRes.get().code : "<null>")
                        + " handled=" + (cbRes.get() != null ? cbRes.get().handled : "<null>")
                        + " dispatchState=" + (cbRes.get() != null ? cbRes.get().dispatchState : "<null>")
                        + " callbackPersisted=" + (cbRes.get() != null ? cbRes.get().callbackPersisted : "<null>")
                        + " reportEnqueued=" + (cbRes.get() != null ? cbRes.get().reportEnqueued : "<null>")
                        + " errorKind=" + (cbRes.get() != null ? cbRes.get().errorKind : "<null>"));
                assertNull(cbThrow.get());
                assertNotNull(cbRes.get());
                assertEquals("CALLBACK_HANDLER_ERROR", cbRes.get().code);
                assertFalse(cbRes.get().handled);
                assertTrue(cbRes.get().callbackPersisted);
                assertFalse(cbRes.get().reportEnqueued);
                assertEquals("SENT_OK", cbRes.get().dispatchState);
                assertEquals("UNEXPECTED_ERROR", cbRes.get().errorKind);
                assertTrue("El hook debe registrar la interrupcion simulada",
                        rec.has("HOOK-PAUSE-INTERRUPTED method=enqueueReport phase=before"));
                assertTrue("El hook debe restaurar el flag de interrupcion",
                        rec.has("interruptFlagRestored=true"));
                assertFalse("super.enqueueReport no debe ejecutarse en el callback interrumpido",
                        rec.has("HOOK enqueueReport exit estado=ENVIADO"));

                rec.log("S6A1 afterInterrupt dispatchSeenByMain=" + hMain.findDispatchRecord(uuid).state
                        + " corrSeenByMain=" + hMain.findCallbacksForMessage(uuid).get(0).state
                        + " outboxSeenByMain=" + outboxKeys(hMain, uuid)
                        + " enviadoN=" + outboxCountByKey(hMain, eventKey)
                        + " uncertainN=" + outboxCountByKey(hMain, uncertainKey)
                        + " threadAliveAfterJoin=false");
                assertEquals("SENT_OK", hMain.findDispatchRecord(uuid).state);
                assertEquals("SENT_OK", hMain.findCallbacksForMessage(uuid).get(0).state);
                assertTrue(outboxKeys(hMain, uuid).isEmpty());
                assertEquals(0, outboxCountByKey(hMain, eventKey));
                assertEquals(0, outboxCountByKey(hMain, uncertainKey));
            } finally {
                gateCb.releaseAll();
                if (cbThread != null) cbThread.join(10000);
                hMain.close();
                hCb.close();
            }
        }

        final HookedDb hReplay = new HookedDb(tempContext, rec, new PauseGate());
        final GatewayLocalDb hRead = new GatewayLocalDb(tempContext);
        try {
            rec.log("S6A1 reopenPreReplay dispatch=" + hRead.findDispatchRecord(uuid).state
                    + " corr=" + hRead.findCallbacksForMessage(uuid).get(0).state
                    + " outbox=" + outboxKeys(hRead, uuid));
            assertEquals("SENT_OK", hRead.findDispatchRecord(uuid).state);
            assertEquals("SENT_OK", hRead.findCallbacksForMessage(uuid).get(0).state);
            assertTrue(outboxKeys(hRead, uuid).isEmpty());

            SmsCallbackHandler.HandlerResult replayRes = SmsCallbackHandler.handle(tempContext, "SENT",
                    "corr-" + uuid, 0, Activity.RESULT_OK, 213200L, hReplay);
            rec.log("S6A1 replay done code=" + replayRes.code
                    + " handled=" + replayRes.handled
                    + " dispatchState=" + replayRes.dispatchState
                    + " callbackPersisted=" + replayRes.callbackPersisted
                    + " reportEnqueued=" + replayRes.reportEnqueued
                    + " errorKind=" + replayRes.errorKind
                    + " outboxSeenByRead=" + outboxKeys(hRead, uuid));
            assertEquals("SENT_OK_DUPLICATE", replayRes.code);
            assertTrue(replayRes.handled);
            assertTrue(replayRes.callbackPersisted);
            assertTrue(replayRes.reportEnqueued);
            assertEquals("DUPLICATE", replayRes.errorKind);
            assertEquals("SENT_OK", replayRes.dispatchState);
            assertTrue("Replay CAS debe afectar 0 filas",
                    rec.has("HOOK updateStateIfInStates exit newState=SENT_OK rows=0"));
            assertTrue("Replay debe ejecutar enqueueReport ENVIADO",
                    rec.has("HOOK enqueueReport exit estado=ENVIADO ok=true"));
            assertEquals("SENT_OK", hRead.findDispatchRecord(uuid).state);
            assertEquals("SENT_OK", hRead.findCallbacksForMessage(uuid).get(0).state);
            assertEquals(Collections.singletonList(eventKey), outboxKeys(hRead, uuid));
            assertEquals(1, outboxCountByKey(hRead, eventKey));
            assertEquals(0, outboxCountByKey(hRead, uncertainKey));
            List<GatewayLocalDb.OutboxRecord> outbox1 = hRead.findOutboxRecordsForMessage(uuid);
            assertEquals(1, outbox1.size());
            assertEquals(uuid, outbox1.get(0).mensajeUuid);
            assertEquals(eventKey, outbox1.get(0).eventKey);
            assertEquals("ENVIADO", outbox1.get(0).estadoResultado);
            assertEquals("PENDING", outbox1.get(0).state);

            SmsCallbackHandler.HandlerResult replay2Res = SmsCallbackHandler.handle(tempContext, "SENT",
                    "corr-" + uuid, 0, Activity.RESULT_OK, 214200L, hReplay);
            rec.log("S6A1 replay2 done code=" + replay2Res.code
                    + " reportEnqueued=" + replay2Res.reportEnqueued
                    + " errorKind=" + replay2Res.errorKind
                    + " outboxSeenByRead=" + outboxKeys(hRead, uuid));
            assertEquals("SENT_OK_DUPLICATE", replay2Res.code);
            assertTrue(replay2Res.reportEnqueued);
            assertEquals("DUPLICATE", replay2Res.errorKind);
            assertEquals("SENT_OK", hRead.findDispatchRecord(uuid).state);
            assertEquals("SENT_OK", hRead.findCallbacksForMessage(uuid).get(0).state);
            assertEquals(Collections.singletonList(eventKey), outboxKeys(hRead, uuid));
            assertEquals(1, outboxCountByKey(hRead, eventKey));
            assertEquals(0, outboxCountByKey(hRead, uncertainKey));
            rec.log("S6A1 EVENTS " + rec.joined());
        } finally {
            hRead.close();
            hReplay.close();
        }

        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            assertEquals("SENT_OK tras reapertura", "SENT_OK", hAfter.findDispatchRecord(uuid).state);
            assertEquals("SENT_OK", hAfter.findCallbacksForMessage(uuid).get(0).state);
            assertEquals(Collections.singletonList(eventKey), outboxKeys(hAfter, uuid));
            assertEquals(1, outboxCountByKey(hAfter, eventKey));
            assertEquals(0, outboxCountByKey(hAfter, uncertainKey));
            List<GatewayLocalDb.OutboxRecord> outbox = hAfter.findOutboxRecordsForMessage(uuid);
            assertEquals(1, outbox.size());
            assertEquals("ENVIADO", outbox.get(0).estadoResultado);
            assertEquals("PENDING", outbox.get(0).state);
            rec.log("S6A1 REOPEN ok state=SENT_OK corr=SENT_OK outboxN=1 key=" + eventKey);
        } finally {
            hAfter.close();
        }
    }
}
