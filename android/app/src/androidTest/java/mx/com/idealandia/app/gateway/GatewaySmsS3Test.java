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
 * S3 dirigido: doble callback SENT concurrente sobre el mismo despacho/event_key.
 * CB2 se pausa antes de su CAS (tras recordCallback) mientras CB1 completa;
 * al liberarse, CB2 cae en la rama duplicado sin segunda fila Outbox.
 * No controla la ventana interna check->insert de enqueueReport.
 * Diseno: Gateway_SMS_P0-B-D_revision1_diseno.md (seccion S3/E3).
 */
@RunWith(AndroidJUnit4.class)
public class GatewaySmsS3Test {

    private static final String TAG = "S3TEST";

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

    /** Pausa selectiva: hilo + metodo + fase(before) + primer encuentro. */
    private static final class PauseGate {
        volatile String threadName;
        volatile String method;
        final AtomicBoolean consumed = new AtomicBoolean(false);
        final CountDownLatch paused = new CountDownLatch(1);
        final CountDownLatch release = new CountDownLatch(1);
        volatile Recorder rec;

        void arm(String thread, String methodName, Recorder recorder) {
            this.threadName = thread;
            this.method = methodName;
            this.rec = recorder;
        }

        void maybePause(String methodName) {
            if (method == null || !method.equals(methodName)
                    || !Thread.currentThread().getName().equals(threadName)) {
                return;
            }
            if (!consumed.compareAndSet(false, true)) return;
            if (rec != null) rec.log("HOOK-PAUSE-ENTER method=" + methodName + " phase=before");
            paused.countDown();
            try {
                boolean ok = release.await(5, TimeUnit.SECONDS);
                if (rec != null) rec.log("HOOK-PAUSE-EXIT method=" + methodName + " released=" + ok);
                if (!ok) throw new AssertionError("hook timeout esperando liberacion en " + methodName);
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
                if (rec != null) rec.log("HOOK-PAUSE-INTERRUPTED method=" + methodName);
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
            long tIn = System.nanoTime();
            CallbackRecord out = super.recordCallback(cid, partIndex, kind, resultCode, nowMs);
            long durMs = (System.nanoTime() - tIn) / 1000000L;
            rec.log("HOOK recordCallback exit corrState=" + (out != null ? out.state : "<null>")
                    + " corrUpdatedAtMs=" + (out != null ? out.updatedAtMs : -1) + " durMs=" + durMs);
            return out;
        }

        @Override
        public int updateStateIfInStates(String uuid, String newState, Integer carrier,
                                         String ec, String ed, long nowMs, String... allowed) {
            gate.maybePause("updateStateIfInStates");
            long tIn = System.nanoTime();
            int rows = super.updateStateIfInStates(uuid, newState, carrier, ec, ed, nowMs, allowed);
            long durMs = (System.nanoTime() - tIn) / 1000000L;
            rec.log("HOOK updateStateIfInStates exit newState=" + newState + " rows=" + rows + " durMs=" + durMs);
            return rows;
        }

        @Override
        public boolean enqueueReport(String uuid, String lease, JSONObject payload, String estado,
                                     long nowMs, long nextRetry) {
            long tIn = System.nanoTime();
            boolean ok = super.enqueueReport(uuid, lease, payload, estado, nowMs, nextRetry);
            long durMs = (System.nanoTime() - tIn) / 1000000L;
            rec.log("HOOK enqueueReport exit estado=" + estado + " ok=" + ok + " durMs=" + durMs);
            return ok;
        }
    }

    private Context baseContext;
    private File tempDbFile;
    private TempDbContext tempContext;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-s3-test.db");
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
    public void s3_dobleSentDirigido() throws Exception {
        final Recorder rec = new Recorder();
        final String uuid = "uuid-s3-1";
        final String eventKey = uuid + ":ENVIADO";
        final PauseGate gateCb2 = new PauseGate();
        final HookedDb hCb1 = new HookedDb(tempContext, rec, new PauseGate());
        final HookedDb hCb2 = new HookedDb(tempContext, rec, gateCb2);
        final GatewayLocalDb h3 = new GatewayLocalDb(tempContext);
        Thread cb1Thread = null;
        Thread cb2Thread = null;
        try {
            seed(hCb1, uuid, "lease-" + uuid);
            rec.log("S3 init dispatch=" + h3.findDispatchRecord(uuid).state
                    + " corr=" + h3.findCallbacksForMessage(uuid).get(0).state
                    + " outboxN=" + outboxCountByKey(h3, eventKey));

            // CB2 arranca primero y se pausa ANTES de su CAS (tras recordCallback).
            gateCb2.arm("S3-CB2", "updateStateIfInStates", rec);
            final AtomicReference<SmsCallbackHandler.HandlerResult> cb2Res = new AtomicReference<>();
            final AtomicReference<Throwable> cb2Err = new AtomicReference<>();
            cb2Thread = new Thread(() -> {
                try {
                    cb2Res.set(SmsCallbackHandler.handle(tempContext, "SENT", "corr-" + uuid, 0,
                            Activity.RESULT_OK, 2100L, hCb2));
                } catch (Throwable t) { cb2Err.set(t); }
            }, "S3-CB2");
            cb2Thread.start();

            boolean pausedOk = gateCb2.paused.await(5, TimeUnit.SECONDS);
            rec.log("S3 CB2 pausedConfirmed=" + pausedOk
                    + " corrSeenByH3=" + h3.findCallbacksForMessage(uuid).get(0).state
                    + " corrUpdatedAtSeenByH3=" + h3.findCallbacksForMessage(uuid).get(0).updatedAtMs
                    + " dispatchSeenByH3=" + h3.findDispatchRecord(uuid).state);
            assertTrue("S3 CB2 no llego a la pausa en 5s", pausedOk);
            assertEquals("SENT_OK", h3.findCallbacksForMessage(uuid).get(0).state);
            assertEquals("SENT_INVOKED", h3.findDispatchRecord(uuid).state);

            // CB1 ejecuta completo mientras CB2 sigue vivo y pausado dentro de handle.
            final AtomicReference<SmsCallbackHandler.HandlerResult> cb1Res = new AtomicReference<>();
            final AtomicReference<Throwable> cb1Err = new AtomicReference<>();
            cb1Thread = new Thread(() -> {
                try {
                    cb1Res.set(SmsCallbackHandler.handle(tempContext, "SENT", "corr-" + uuid, 0,
                            Activity.RESULT_OK, 2000L, hCb1));
                } catch (Throwable t) { cb1Err.set(t); }
            }, "S3-CB1");
            cb1Thread.start();
            cb1Thread.join(10000);
            assertFalse("S3 CB1 timeout", cb1Thread.isAlive());
            rec.log("S3 CB1 done err=" + cb1Err.get()
                    + " code=" + (cb1Res.get() != null ? cb1Res.get().code : "<null>")
                    + " cb2AliveWhileCb1Ran=" + cb2Thread.isAlive()
                    + " stateSeenByH3=" + h3.findDispatchRecord(uuid).state
                    + " outbox=" + outboxKeys(h3, uuid));
            assertEquals(null, cb1Err.get());
            assertNotNull(cb1Res.get());
            assertEquals("SENT_OK", cb1Res.get().code);
            assertTrue(cb1Res.get().reportEnqueued);
            assertTrue("CB1 CAS debe afectar 1 fila", rec.has("HOOK updateStateIfInStates exit newState=SENT_OK rows=1"));
            assertEquals("SENT_OK", h3.findDispatchRecord(uuid).state);
            assertEquals(Collections.singletonList(eventKey), outboxKeys(h3, uuid));
            assertEquals(1, outboxCountByKey(h3, eventKey));

            // Liberar CB2: su CAS debe afectar 0 y caer en la rama duplicado.
            gateCb2.releaseAll();
            cb2Thread.join(10000);
            assertFalse("S3 CB2 timeout", cb2Thread.isAlive());
            rec.log("S3 CB2 done err=" + cb2Err.get()
                    + " code=" + (cb2Res.get() != null ? cb2Res.get().code : "<null>")
                    + " errorKind=" + (cb2Res.get() != null ? cb2Res.get().errorKind : "<null>")
                    + " reportEnqueued=" + (cb2Res.get() != null ? cb2Res.get().reportEnqueued : "<null>"));
            assertEquals(null, cb2Err.get());
            assertNotNull(cb2Res.get());
            assertEquals("SENT_OK_DUPLICATE", cb2Res.get().code);
            assertEquals("DUPLICATE", cb2Res.get().errorKind);
            assertTrue("CB2 CAS debe afectar 0 filas (solo CB1 registra rows=1; CB2 rows=0)",
                    rec.has("HOOK updateStateIfInStates exit newState=SENT_OK rows=0"));
            // La rama duplicada re-encola ENVIADO: enqueueReport deduplica (ok=true, sin segunda fila).
            assertTrue("enqueueReport duplicado deduplicado ok=true con estado ENVIADO",
                    rec.has("HOOK enqueueReport exit estado=ENVIADO ok=true"));

            assertEquals("SENT_OK", h3.findDispatchRecord(uuid).state);
            List<GatewayLocalDb.CallbackRecord> corrs = h3.findCallbacksForMessage(uuid);
            assertEquals(1, corrs.size());
            assertEquals("SENT_OK", corrs.get(0).state);
            assertEquals(Collections.singletonList(eventKey), outboxKeys(h3, uuid));
            assertEquals("exactamente una fila por event_key", 1, outboxCountByKey(h3, eventKey));
            List<GatewayLocalDb.OutboxRecord> outbox = h3.findOutboxRecordsForMessage(uuid);
            assertEquals(1, outbox.size());
            assertEquals("ENVIADO", outbox.get(0).estadoResultado);
            assertEquals("PENDING", outbox.get(0).state);
            rec.log("S3 EVENTS " + rec.joined());
        } finally {
            gateCb2.releaseAll();
            if (cb1Thread != null) cb1Thread.join(10000);
            if (cb2Thread != null) cb2Thread.join(10000);
            h3.close();
            hCb2.close();
            hCb1.close();
        }
        GatewayLocalDb h4 = new GatewayLocalDb(tempContext);
        try {
            assertEquals("SENT_OK tras reapertura", "SENT_OK", h4.findDispatchRecord(uuid).state);
            assertEquals("SENT_OK", h4.findCallbacksForMessage(uuid).get(0).state);
            assertEquals(Collections.singletonList(eventKey), outboxKeys(h4, uuid));
            assertEquals(1, outboxCountByKey(h4, eventKey));
            rec.log("S3 REOPEN ok state=SENT_OK corr=SENT_OK outboxN=1 key=" + eventKey);
        } finally {
            h4.close();
        }
    }
}
