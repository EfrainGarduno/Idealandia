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
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

@RunWith(AndroidJUnit4.class)
public class GatewaySmsS9Test {

    private static final String TAG = "S9TEST";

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

    private static String excDesc(Throwable t) {
        return t.getClass().getName() + ": " + String.valueOf(t.getMessage());
    }

    private static class HookedDb extends GatewayLocalDb {
        final Recorder rec;
        final PauseGate gate;
        HookedDb(Context ctx, Recorder r, PauseGate g) { super(ctx); this.rec = r; this.gate = g; }

        @Override
        public CallbackRecord recordCallback(String cid, int partIndex, String kind, int resultCode, long nowMs) {
            gate.maybePause("recordCallback", "before");
            long tIn = System.nanoTime();
            try {
                CallbackRecord out = super.recordCallback(cid, partIndex, kind, resultCode, nowMs);
                long durMs = (System.nanoTime() - tIn) / 1000000L;
                rec.log("HOOK recordCallback exit corrState=" + (out != null ? out.state : "<null>") + " durMs=" + durMs);
                gate.maybePause("recordCallback", "after");
                return out;
            } catch (RuntimeException e) {
                long durMs = (System.nanoTime() - tIn) / 1000000L;
                rec.log("HOOKEXC method=recordCallback phase=super exception=" + excDesc(e) + " durMs=" + durMs);
                throw e;
            }
        }

        @Override
        public int updateStateIfInStates(String uuid, String newState, Integer carrier,
                                         String ec, String ed, long nowMs, String... allowed) {
            gate.maybePause("updateStateIfInStates", "before");
            long tIn = System.nanoTime();
            try {
                int rows = super.updateStateIfInStates(uuid, newState, carrier, ec, ed, nowMs, allowed);
                long durMs = (System.nanoTime() - tIn) / 1000000L;
                rec.log("HOOK updateStateIfInStates exit newState=" + newState + " rows=" + rows + " durMs=" + durMs);
                gate.maybePause("updateStateIfInStates", "after");
                return rows;
            } catch (RuntimeException e) {
                long durMs = (System.nanoTime() - tIn) / 1000000L;
                rec.log("HOOKEXC method=updateStateIfInStates phase=super exception=" + excDesc(e) + " durMs=" + durMs);
                throw e;
            }
        }

        @Override
        public boolean enqueueReport(String uuid, String lease, JSONObject payload, String estado,
                                     long nowMs, long nextRetry) {
            gate.maybePause("enqueueReport", "before");
            long tIn = System.nanoTime();
            try {
                boolean ok = super.enqueueReport(uuid, lease, payload, estado, nowMs, nextRetry);
                long durMs = (System.nanoTime() - tIn) / 1000000L;
                rec.log("HOOK enqueueReport exit estado=" + estado + " ok=" + ok + " durMs=" + durMs);
                gate.maybePause("enqueueReport", "after");
                return ok;
            } catch (RuntimeException e) {
                long durMs = (System.nanoTime() - tIn) / 1000000L;
                rec.log("HOOKEXC method=enqueueReport phase=super exception=" + excDesc(e) + " durMs=" + durMs);
                throw e;
            }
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
            long tIn = System.nanoTime();
            try {
                int rows = db.updateStateIfInStates(u, s, null, ec, ed, nowMs, allowed);
                long durMs = (System.nanoTime() - tIn) / 1000000L;
                rec.log("HOOK-REC updateDispatchStateIfInStates exit newState=" + s + " rows=" + rows + " durMs=" + durMs);
                gate.maybePause("updateDispatchStateIfInStates", "after");
                return rows;
            } catch (RuntimeException e) {
                long durMs = (System.nanoTime() - tIn) / 1000000L;
                rec.log("HOOKEXC method=updateDispatchStateIfInStates phase=super exception=" + excDesc(e) + " durMs=" + durMs);
                throw e;
            }
        }
        @Override public boolean enqueueDispatchReport(String u, String lease, JSONObject p, String estado, long nowMs) {
            gate.maybePause("enqueueDispatchReport", "before");
            long tIn = System.nanoTime();
            try {
                boolean ok = db.enqueueReport(u, lease, p, estado, nowMs, nowMs);
                long durMs = (System.nanoTime() - tIn) / 1000000L;
                rec.log("HOOK-REC enqueueDispatchReport exit estado=" + estado + " ok=" + ok + " durMs=" + durMs);
                gate.maybePause("enqueueDispatchReport", "after");
                return ok;
            } catch (RuntimeException e) {
                long durMs = (System.nanoTime() - tIn) / 1000000L;
                rec.log("HOOKEXC method=enqueueDispatchReport phase=super exception=" + excDesc(e) + " durMs=" + durMs);
                throw e;
            }
        }
    }

    private static final class LockHolder {
        private final GatewayLocalDb db;
        private final Recorder rec;
        private final String uuid;
        private final String label;
        final CountDownLatch holding = new CountDownLatch(1);
        final CountDownLatch release = new CountDownLatch(1);
        final AtomicReference<Throwable> err = new AtomicReference<>();
        private Thread thread;
        private boolean joined;

        LockHolder(GatewayLocalDb db, Recorder r, String uuid, String label) {
            this.db = db; this.rec = r; this.uuid = uuid; this.label = label;
        }

        void start() {
            thread = new Thread(() -> {
                SQLiteDatabase sqldb = null;
                try {
                    sqldb = db.getWritableDatabase();
                    sqldb.beginTransactionNonExclusive();
                    sqldb.execSQL("UPDATE " + GatewayLocalDb.TABLE_DISPATCH_LOG
                            + " SET error_codigo = error_codigo WHERE mensaje_uuid = ?", new Object[]{uuid});
                    rec.log("LOCK-" + label + " holding write excursion rollbackPending=true");
                    holding.countDown();
                    boolean rel = release.await(10, TimeUnit.SECONDS);
                    rec.log("LOCK-" + label + " releaseWaitDone released=" + rel);
                } catch (Throwable t) {
                    err.set(t);
                    rec.log("LOCK-" + label + " ERROR " + excDesc(t));
                } finally {
                    try {
                        if (sqldb != null && sqldb.inTransaction()) sqldb.endTransaction();
                    } catch (Throwable t) {
                        rec.log("LOCK-" + label + " endTx ERROR " + excDesc(t));
                    }
                    holding.countDown();
                    try { db.close(); } catch (Throwable ignored) { }
                }
            }, "S9-LOCK-" + label);
            thread.start();
        }

        boolean awaitHolding() throws InterruptedException {
            return holding.await(5, TimeUnit.SECONDS);
        }

        void releaseAndJoin() throws InterruptedException {
            if (joined) return;
            joined = true;
            release.countDown();
            if (thread != null) thread.join(10000);
        }
    }

    private Context baseContext;
    private File tempDbFile;
    private TempDbContext tempContext;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-s9-test.db");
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

    private void assertTuple(GatewayLocalDb target, String uuid, String dispatch, String corr) {
        GatewayLocalDb.DispatchRecord d = target.findDispatchRecord(uuid);
        assertNotNull(d);
        assertEquals(dispatch, d.state);
        List<GatewayLocalDb.CallbackRecord> cs = target.findCallbacksForMessage(uuid);
        assertEquals(1, cs.size());
        assertEquals(corr, cs.get(0).state);
    }

    private void assertBusy(Recorder rec, String method) {
        assertTrue("busy debe registrarse en " + method + " events=" + rec.joined(),
                rec.has("HOOKEXC method=" + method + " phase=super exception=android.database.sqlite.SQLiteDatabaseLockedException"));
        assertTrue("mensaje busy/code5 debe registrarse en " + method,
                rec.has("database is locked (code 5 SQLITE_BUSY)"));
    }

    private void closeQuietly(GatewayLocalDb db) {
        if (db == null) return;
        try { db.close(); } catch (Throwable ignored) { }
    }

    private void verifyReopen(String uuid, String dispatch, String corr, String expectedKey, Recorder rec, String label) {
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            assertTuple(hAfter, uuid, dispatch, corr);
            if (expectedKey == null) {
                assertTrue(outboxKeys(hAfter, uuid).isEmpty());
                assertEquals(0, outboxCountByKey(hAfter, uuid + ":ENVIADO"));
                assertEquals(0, outboxCountByKey(hAfter, uuid + ":UNCERTAIN_DISPATCH"));
            } else {
                assertEquals(Collections.singletonList(expectedKey), outboxKeys(hAfter, uuid));
                assertEquals(1, outboxCountByKey(hAfter, expectedKey));
                if (expectedKey.endsWith(":ENVIADO")) {
                    assertEquals(0, outboxCountByKey(hAfter, uuid + ":UNCERTAIN_DISPATCH"));
                } else {
                    assertEquals(0, outboxCountByKey(hAfter, uuid + ":ENVIADO"));
                }
            }
            rec.log(label + " REOPEN ok dispatch=" + dispatch + " corr=" + corr + " outbox=" + outboxKeys(hAfter, uuid));
        } finally {
            hAfter.close();
        }
    }

    @Test
    public void s9_recordCallbackBusy() throws Exception {
        final Recorder rec = new Recorder();
        final String uuid = "uuid-s9-record";
        final HookedDb hCb = new HookedDb(tempContext, rec, new PauseGate());
        final GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        final LockHolder lock = new LockHolder(new GatewayLocalDb(tempContext), rec, uuid, "RECORD");
        try {
            seed(hMain, uuid, "lease-" + uuid);
            rec.log("S9-RECORD init dispatch=" + hMain.findDispatchRecord(uuid).state
                    + " corr=" + hMain.findCallbacksForMessage(uuid).get(0).state);
            lock.start();
            assertTrue("lock holder no tomo el lock", lock.awaitHolding());
            long t0 = System.nanoTime();
            SmsCallbackHandler.HandlerResult res = SmsCallbackHandler.handle(tempContext, "SENT",
                    "corr-" + uuid, 0, Activity.RESULT_OK, 2000L, hCb);
            long durMs = (System.nanoTime() - t0) / 1000000L;
            rec.log("S9-RECORD outcome code=" + res.code + " handled=" + res.handled
                    + " dispatchState=" + res.dispatchState + " callbackPersisted=" + res.callbackPersisted
                    + " reportEnqueued=" + res.reportEnqueued + " errorKind=" + res.errorKind + " durMs=" + durMs
                    + " lockErr=" + lock.err.get());
            assertEquals("CALLBACK_HANDLER_ERROR", res.code);
            assertFalse(res.handled);
            assertFalse(res.callbackPersisted);
            assertFalse(res.reportEnqueued);
            assertEquals("SQLITE_ERROR", res.errorKind);
            assertBusy(rec, "recordCallback");
            lock.releaseAndJoin();
            assertNull(lock.err.get());
            assertTuple(hMain, uuid, "SENT_INVOKED", "PENDING_SENT");
            assertTrue(outboxKeys(hMain, uuid).isEmpty());
            closeQuietly(hCb);
            closeQuietly(hMain);
            verifyReopen(uuid, "SENT_INVOKED", "PENDING_SENT", null, rec, "S9-RECORD");
            rec.log("S9-RECORD EVENTS " + rec.joined());
        } finally {
            lock.releaseAndJoin();
            closeQuietly(hCb);
            closeQuietly(hMain);
        }
    }

    @Test
    public void s9_casCallbackBusy() throws Exception {
        final Recorder rec = new Recorder();
        final String uuid = "uuid-s9-cas-cb";
        final PauseGate gateCb = new PauseGate();
        final HookedDb hCb = new HookedDb(tempContext, rec, gateCb);
        final GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        final LockHolder lock = new LockHolder(new GatewayLocalDb(tempContext), rec, uuid, "CASCB");
        Thread cbThread = null;
        try {
            seed(hMain, uuid, "lease-" + uuid);
            gateCb.arm("S9-CASCB", "updateStateIfInStates", "before", rec);
            final AtomicReference<SmsCallbackHandler.HandlerResult> cbRes = new AtomicReference<>();
            final AtomicReference<Throwable> cbThrow = new AtomicReference<>();
            cbThread = new Thread(() -> {
                try {
                    cbRes.set(SmsCallbackHandler.handle(tempContext, "SENT", "corr-" + uuid, 0,
                            Activity.RESULT_OK, 212200L, hCb));
                } catch (Throwable t) { cbThrow.set(t); }
            }, "S9-CASCB");
            cbThread.start();
            assertTrue("CB no llego a la pausa CAS callback", gateCb.paused.await(5, TimeUnit.SECONDS));
            assertTuple(hMain, uuid, "SENT_INVOKED", "SENT_OK");
            lock.start();
            assertTrue("lock holder no tomo el lock", lock.awaitHolding());
            rec.log("S9-CASCB releasingCB dispatchSeenByMain=" + hMain.findDispatchRecord(uuid).state
                    + " corrSeenByMain=" + hMain.findCallbacksForMessage(uuid).get(0).state);
            gateCb.releaseAll();
            cbThread.join(10000);
            assertFalse("CB timeout", cbThread.isAlive());
            rec.log("S9-CASCB outcome err=" + cbThrow.get()
                    + " code=" + (cbRes.get() != null ? cbRes.get().code : "<null>")
                    + " handled=" + (cbRes.get() != null ? cbRes.get().handled : "<null>")
                    + " dispatchState=" + (cbRes.get() != null ? cbRes.get().dispatchState : "<null>")
                    + " callbackPersisted=" + (cbRes.get() != null ? cbRes.get().callbackPersisted : "<null>")
                    + " reportEnqueued=" + (cbRes.get() != null ? cbRes.get().reportEnqueued : "<null>")
                    + " errorKind=" + (cbRes.get() != null ? cbRes.get().errorKind : "<null>")
                    + " lockErr=" + lock.err.get());
            assertNull(cbThrow.get());
            assertNotNull(cbRes.get());
            assertEquals("CALLBACK_HANDLER_ERROR", cbRes.get().code);
            assertFalse(cbRes.get().handled);
            assertTrue(cbRes.get().callbackPersisted);
            assertFalse(cbRes.get().reportEnqueued);
            assertEquals("SENT_INVOKED", cbRes.get().dispatchState);
            assertEquals("SQLITE_ERROR", cbRes.get().errorKind);
            assertBusy(rec, "updateStateIfInStates");
            lock.releaseAndJoin();
            assertNull(lock.err.get());
            assertTuple(hMain, uuid, "SENT_INVOKED", "SENT_OK");
            assertTrue(outboxKeys(hMain, uuid).isEmpty());
            closeQuietly(hCb);
            closeQuietly(hMain);
            verifyReopen(uuid, "SENT_INVOKED", "SENT_OK", null, rec, "S9-CASCB");
            rec.log("S9-CASCB EVENTS " + rec.joined());
        } finally {
            gateCb.releaseAll();
            if (cbThread != null) cbThread.join(10000);
            lock.releaseAndJoin();
            closeQuietly(hCb);
            closeQuietly(hMain);
        }
    }

    @Test
    public void s9_casRecuperacionBusy() throws Exception {
        final Recorder rec = new Recorder();
        final String uuid = "uuid-s9-cas-rec";
        final GatewayLocalDb hRec = new GatewayLocalDb(tempContext);
        final GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        final LockHolder lock = new LockHolder(new GatewayLocalDb(tempContext), rec, uuid, "CASREC");
        try {
            seed(hMain, uuid, "lease-" + uuid);
            final HookedReader reader = new HookedReader(hRec, rec, new PauseGate());
            final GatewayDispatchCoordinator coordinator = new GatewayDispatchCoordinator(tempContext,
                    new StubConfigStore(), () -> null, reader, null, Collections::emptyList);
            lock.start();
            assertTrue("lock holder no tomo el lock", lock.awaitHolding());
            long t0 = System.nanoTime();
            GatewayDispatchCoordinator.D1RecoveryResult res =
                    coordinator.recoverStaleDispatchIfExpired(uuid, 112100L);
            long durMs = (System.nanoTime() - t0) / 1000000L;
            rec.log("S9-CASREC outcome outcome=" + res.outcome + " state=" + res.state
                    + " transitioned=" + res.transitioned + " reportEnqueued=" + res.reportEnqueued
                    + " hasLease=" + res.hasLease + " stale=" + res.stale + " durMs=" + durMs
                    + " lockErr=" + lock.err.get());
            assertEquals("ERROR", res.outcome);
            assertEquals("SENT_INVOKED", res.state);
            assertFalse(res.transitioned);
            assertFalse(res.reportEnqueued);
            assertTrue(res.hasLease);
            assertTrue(res.stale);
            assertBusy(rec, "updateDispatchStateIfInStates");
            lock.releaseAndJoin();
            assertNull(lock.err.get());
            assertTuple(hMain, uuid, "SENT_INVOKED", "PENDING_SENT");
            assertTrue(outboxKeys(hMain, uuid).isEmpty());
            closeQuietly(hRec);
            closeQuietly(hMain);
            verifyReopen(uuid, "SENT_INVOKED", "PENDING_SENT", null, rec, "S9-CASREC");
            rec.log("S9-CASREC EVENTS " + rec.joined());
        } finally {
            lock.releaseAndJoin();
            closeQuietly(hRec);
            closeQuietly(hMain);
        }
    }

    @Test
    public void s9_enqueueCallbackBusy() throws Exception {
        final Recorder rec = new Recorder();
        final String uuid = "uuid-s9-enq-cb";
        final PauseGate gateCb = new PauseGate();
        final HookedDb hCb = new HookedDb(tempContext, rec, gateCb);
        final GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        final LockHolder lock = new LockHolder(new GatewayLocalDb(tempContext), rec, uuid, "ENQCB");
        Thread cbThread = null;
        try {
            seed(hMain, uuid, "lease-" + uuid);
            gateCb.arm("S9-ENQCB", "enqueueReport", "before", rec);
            final AtomicReference<SmsCallbackHandler.HandlerResult> cbRes = new AtomicReference<>();
            final AtomicReference<Throwable> cbThrow = new AtomicReference<>();
            cbThread = new Thread(() -> {
                try {
                    cbRes.set(SmsCallbackHandler.handle(tempContext, "SENT", "corr-" + uuid, 0,
                            Activity.RESULT_OK, 212200L, hCb));
                } catch (Throwable t) { cbThrow.set(t); }
            }, "S9-ENQCB");
            cbThread.start();
            assertTrue("CB no llego a la pausa enqueue callback", gateCb.paused.await(5, TimeUnit.SECONDS));
            assertTrue(rec.has("HOOK updateStateIfInStates exit newState=SENT_OK rows=1"));
            assertTuple(hMain, uuid, "SENT_OK", "SENT_OK");
            assertTrue(outboxKeys(hMain, uuid).isEmpty());
            lock.start();
            assertTrue("lock holder no tomo el lock", lock.awaitHolding());
            gateCb.releaseAll();
            cbThread.join(10000);
            assertFalse("CB timeout", cbThread.isAlive());
            rec.log("S9-ENQCB outcome err=" + cbThrow.get()
                    + " code=" + (cbRes.get() != null ? cbRes.get().code : "<null>")
                    + " handled=" + (cbRes.get() != null ? cbRes.get().handled : "<null>")
                    + " dispatchState=" + (cbRes.get() != null ? cbRes.get().dispatchState : "<null>")
                    + " callbackPersisted=" + (cbRes.get() != null ? cbRes.get().callbackPersisted : "<null>")
                    + " reportEnqueued=" + (cbRes.get() != null ? cbRes.get().reportEnqueued : "<null>")
                    + " errorKind=" + (cbRes.get() != null ? cbRes.get().errorKind : "<null>")
                    + " lockErr=" + lock.err.get());
            assertNull(cbThrow.get());
            assertNotNull(cbRes.get());
            assertEquals("CALLBACK_HANDLER_ERROR", cbRes.get().code);
            assertFalse(cbRes.get().handled);
            assertTrue(cbRes.get().callbackPersisted);
            assertFalse(cbRes.get().reportEnqueued);
            assertEquals("SENT_OK", cbRes.get().dispatchState);
            assertEquals("SQLITE_ERROR", cbRes.get().errorKind);
            assertBusy(rec, "enqueueReport");
            lock.releaseAndJoin();
            assertNull(lock.err.get());
            assertTuple(hMain, uuid, "SENT_OK", "SENT_OK");
            assertTrue(outboxKeys(hMain, uuid).isEmpty());
            closeQuietly(hCb);
            closeQuietly(hMain);
            verifyReopen(uuid, "SENT_OK", "SENT_OK", null, rec, "S9-ENQCB");
            rec.log("S9-ENQCB EVENTS " + rec.joined());
        } finally {
            gateCb.releaseAll();
            if (cbThread != null) cbThread.join(10000);
            lock.releaseAndJoin();
            closeQuietly(hCb);
            closeQuietly(hMain);
        }
    }

    @Test
    public void s9_enqueueRecuperacionBusy() throws Exception {
        final Recorder rec = new Recorder();
        final String uuid = "uuid-s9-enq-rec";
        final String uncertainKey = uuid + ":UNCERTAIN_DISPATCH";
        final PauseGate gateRec = new PauseGate();
        final GatewayLocalDb hRec = new GatewayLocalDb(tempContext);
        final GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        final LockHolder lock = new LockHolder(new GatewayLocalDb(tempContext), rec, uuid, "ENQREC");
        final HookedReader reader = new HookedReader(hRec, rec, gateRec);
        final GatewayDispatchCoordinator coordinator = new GatewayDispatchCoordinator(tempContext,
                new StubConfigStore(), () -> null, reader, null, Collections::emptyList);
        Thread recThread = null;
        try {
            seed(hMain, uuid, "lease-" + uuid);
            gateRec.arm("S9-ENQREC", "enqueueDispatchReport", "before", rec);
            final AtomicReference<GatewayDispatchCoordinator.D1RecoveryResult> recRes = new AtomicReference<>();
            final AtomicReference<Throwable> recThrow = new AtomicReference<>();
            recThread = new Thread(() -> {
                try {
                    recRes.set(coordinator.recoverStaleDispatchIfExpired(uuid, 112100L));
                } catch (Throwable t) { recThrow.set(t); }
            }, "S9-ENQREC");
            recThread.start();
            assertTrue("REC no llego a la pausa enqueue recuperacion", gateRec.paused.await(5, TimeUnit.SECONDS));
            assertTrue(rec.has("HOOK-REC updateDispatchStateIfInStates exit newState=UNCERTAIN_DISPATCH rows=1"));
            assertTuple(hMain, uuid, "UNCERTAIN_DISPATCH", "PENDING_SENT");
            assertTrue(outboxKeys(hMain, uuid).isEmpty());
            lock.start();
            assertTrue("lock holder no tomo el lock", lock.awaitHolding());
            gateRec.releaseAll();
            recThread.join(10000);
            assertFalse("REC timeout", recThread.isAlive());
            rec.log("S9-ENQREC outcome err=" + recThrow.get()
                    + " outcome=" + (recRes.get() != null ? recRes.get().outcome : "<null>")
                    + " state=" + (recRes.get() != null ? recRes.get().state : "<null>")
                    + " transitioned=" + (recRes.get() != null ? recRes.get().transitioned : "<null>")
                    + " reportEnqueued=" + (recRes.get() != null ? recRes.get().reportEnqueued : "<null>")
                    + " hasLease=" + (recRes.get() != null ? recRes.get().hasLease : "<null>")
                    + " stale=" + (recRes.get() != null ? recRes.get().stale : "<null>")
                    + " lockErr=" + lock.err.get());
            assertNull(recThrow.get());
            assertNotNull(recRes.get());
            assertEquals("RECOVERED", recRes.get().outcome);
            assertEquals("UNCERTAIN_DISPATCH", recRes.get().state);
            assertTrue(recRes.get().transitioned);
            assertFalse(recRes.get().reportEnqueued);
            assertTrue(recRes.get().hasLease);
            assertTrue(recRes.get().stale);
            assertBusy(rec, "enqueueDispatchReport");
            lock.releaseAndJoin();
            assertNull(lock.err.get());
            assertTuple(hMain, uuid, "UNCERTAIN_DISPATCH", "PENDING_SENT");
            assertTrue(outboxKeys(hMain, uuid).isEmpty());

            GatewayDispatchCoordinator.D1RecoveryResult rec2 =
                    coordinator.recoverStaleDispatchIfExpired(uuid, 213200L);
            rec.log("S9-ENQREC reconstruction outcome=" + rec2.outcome + " state=" + rec2.state
                    + " transitioned=" + rec2.transitioned + " reportEnqueued=" + rec2.reportEnqueued
                    + " outbox=" + outboxKeys(hMain, uuid));
            assertEquals("ALREADY_TERMINAL", rec2.outcome);
            assertEquals("UNCERTAIN_DISPATCH", rec2.state);
            assertFalse(rec2.transitioned);
            assertTrue(rec2.reportEnqueued);
            assertEquals(Collections.singletonList(uncertainKey), outboxKeys(hMain, uuid));
            assertEquals(1, outboxCountByKey(hMain, uncertainKey));
            assertEquals(0, outboxCountByKey(hMain, uuid + ":ENVIADO"));
            closeQuietly(hRec);
            closeQuietly(hMain);
            verifyReopen(uuid, "UNCERTAIN_DISPATCH", "PENDING_SENT", uncertainKey, rec, "S9-ENQREC");
            rec.log("S9-ENQREC EVENTS " + rec.joined());
        } finally {
            gateRec.releaseAll();
            if (recThread != null) recThread.join(10000);
            lock.releaseAndJoin();
            closeQuietly(hRec);
            closeQuietly(hMain);
        }
    }

    @Test
    public void s9_enqueueConcurrenteMismoEventKey() throws Exception {
        final Recorder rec = new Recorder();
        final String uuid = "uuid-s9-concurrent";
        final String eventKey = uuid + ":ENVIADO";
        final GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        final GatewayLocalDb hA = new GatewayLocalDb(tempContext);
        final GatewayLocalDb hB = new GatewayLocalDb(tempContext);
        final CyclicBarrier barrier = new CyclicBarrier(2);
        final AtomicReference<String> outA = new AtomicReference<>("<unset>");
        final AtomicReference<String> outB = new AtomicReference<>("<unset>");
        final AtomicInteger successes = new AtomicInteger(0);
        Thread tA = null;
        Thread tB = null;
        try {
            seed(hMain, uuid, "lease-" + uuid);
            assertEquals(1, hMain.updateState(uuid, "SENT_OK", null, null, null, 1300L));
            tA = new Thread(() -> {
                long tIn = System.nanoTime();
                try {
                    barrier.await(5, TimeUnit.SECONDS);
                    JSONObject payload = new JSONObject();
                    payload.put("estado", "ENVIADO");
                    payload.put("lease_token", "lease-" + uuid);
                    boolean ok = hA.enqueueReport(uuid, "lease-" + uuid, payload, "ENVIADO", 2200L, 2200L);
                    long durMs = (System.nanoTime() - tIn) / 1000000L;
                    if (ok) successes.incrementAndGet();
                    outA.set("ok=" + ok + " durMs=" + durMs);
                    rec.log("S9-CONC A ok=" + ok + " durMs=" + durMs);
                } catch (Throwable t) {
                    long durMs = (System.nanoTime() - tIn) / 1000000L;
                    outA.set("EXC " + excDesc(t) + " durMs=" + durMs);
                    rec.log("S9-CONC A EXC " + excDesc(t) + " durMs=" + durMs);
                } finally {
                    closeQuietly(hA);
                }
            }, "S9-CONC-A");
            tB = new Thread(() -> {
                long tIn = System.nanoTime();
                try {
                    barrier.await(5, TimeUnit.SECONDS);
                    JSONObject payload = new JSONObject();
                    payload.put("estado", "ENVIADO");
                    payload.put("lease_token", "lease-" + uuid);
                    boolean ok = hB.enqueueReport(uuid, "lease-" + uuid, payload, "ENVIADO", 2200L, 2200L);
                    long durMs = (System.nanoTime() - tIn) / 1000000L;
                    if (ok) successes.incrementAndGet();
                    outB.set("ok=" + ok + " durMs=" + durMs);
                    rec.log("S9-CONC B ok=" + ok + " durMs=" + durMs);
                } catch (Throwable t) {
                    long durMs = (System.nanoTime() - tIn) / 1000000L;
                    outB.set("EXC " + excDesc(t) + " durMs=" + durMs);
                    rec.log("S9-CONC B EXC " + excDesc(t) + " durMs=" + durMs);
                } finally {
                    closeQuietly(hB);
                }
            }, "S9-CONC-B");
            tA.start();
            tB.start();
            tA.join(10000);
            tB.join(10000);
            assertFalse("A timeout", tA.isAlive());
            assertFalse("B timeout", tB.isAlive());
            rec.log("S9-CONC done A=" + outA.get() + " B=" + outB.get() + " successes=" + successes.get()
                    + " outboxSeenByMain=" + outboxKeys(hMain, uuid));
            assertTrue("al menos un enqueue debe tener exito", successes.get() >= 1);
            assertEquals(Collections.singletonList(eventKey), outboxKeys(hMain, uuid));
            assertEquals(1, outboxCountByKey(hMain, eventKey));
            assertEquals(0, outboxCountByKey(hMain, uuid + ":UNCERTAIN_DISPATCH"));
            closeQuietly(hMain);
            verifyReopen(uuid, "SENT_OK", "PENDING_SENT", eventKey, rec, "S9-CONC");
            rec.log("S9-CONC EVENTS " + rec.joined());
        } finally {
            if (tA != null) tA.join(10000);
            if (tB != null) tB.join(10000);
            closeQuietly(hA);
            closeQuietly(hB);
            closeQuietly(hMain);
        }
    }
}
