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
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

@RunWith(AndroidJUnit4.class)
public class GatewaySmsS10Test {

    private static final String TAG = "S10TEST";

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
        String joined() {
            synchronized (events) { return String.join(" ; ", events); }
        }
    }

    private Context baseContext;
    private File tempDbFile;
    private TempDbContext tempContext;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-s10-test.db");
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
        assertEquals(1, target.updateState(uuid, "SENT_OK", null, null, null, 1200L));
        assertTrue(target.createCorrelation("corr-" + uuid, uuid, 0, 1, lease, 13, 1300L));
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

    private void closeQuietly(GatewayLocalDb db) {
        if (db == null) return;
        try { db.close(); } catch (Throwable ignored) { }
    }

    @Test
    public void s10_enqueueConcurrenteDirectoMismoEventKey() throws Exception {
        final Recorder rec = new Recorder();
        final String uuid = "uuid-s10-1";
        final String eventKey = uuid + ":ENVIADO";
        final String uncertainKey = uuid + ":UNCERTAIN_DISPATCH";
        final GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        final int contenders = 4;
        final CyclicBarrier barrier = new CyclicBarrier(contenders);
        final List<AtomicReference<String>> outcomes = new ArrayList<>();
        final AtomicInteger successes = new AtomicInteger(0);
        final List<Thread> threads = new ArrayList<>();
        final List<GatewayLocalDb> helpers = new ArrayList<>();
        try {
            seed(hMain, uuid, "lease-" + uuid);
            rec.log("S10 init dispatch=" + hMain.findDispatchRecord(uuid).state
                    + " outboxN=" + outboxCountByKey(hMain, eventKey));
            assertEquals("SENT_OK", hMain.findDispatchRecord(uuid).state);
            assertEquals(0, outboxCountByKey(hMain, eventKey));

            for (int i = 0; i < contenders; i++) {
                final int idx = i;
                final GatewayLocalDb helper = new GatewayLocalDb(tempContext);
                helpers.add(helper);
                final AtomicReference<String> out = new AtomicReference<>("<unset>");
                outcomes.add(out);
                Thread t = new Thread(() -> {
                    long tIn = System.nanoTime();
                    try {
                        barrier.await(5, TimeUnit.SECONDS);
                        JSONObject payload = new JSONObject();
                        payload.put("estado", "ENVIADO");
                        payload.put("lease_token", "lease-" + uuid);
                        boolean ok = helper.enqueueReport(uuid, "lease-" + uuid, payload, "ENVIADO", 2200L, 2200L);
                        long durMs = (System.nanoTime() - tIn) / 1000000L;
                        if (ok) successes.incrementAndGet();
                        out.set("ok=" + ok + " durMs=" + durMs);
                        rec.log("S10-C" + idx + " ok=" + ok + " durMs=" + durMs);
                    } catch (Throwable th) {
                        long durMs = (System.nanoTime() - tIn) / 1000000L;
                        String desc = th.getClass().getName() + ": " + String.valueOf(th.getMessage());
                        out.set("EXC " + desc + " durMs=" + durMs);
                        rec.log("S10-C" + idx + " EXC " + desc + " durMs=" + durMs);
                    } finally {
                        closeQuietly(helper);
                    }
                }, "S10-C" + idx);
                threads.add(t);
            }

            for (Thread t : threads) t.start();
            for (Thread t : threads) t.join(10000);
            for (Thread t : threads) assertFalse("contendiente timeout: " + t.getName(), t.isAlive());

            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < contenders; i++) sb.append("C").append(i).append("[").append(outcomes.get(i).get()).append("] ");
            rec.log("S10 done successes=" + successes.get() + " outcomes=" + sb.toString().trim()
                    + " outboxSeenByMain=" + outboxKeys(hMain, uuid));
            assertTrue("al menos un enqueue concurrente debe tener exito", successes.get() >= 1);
            assertEquals(Collections.singletonList(eventKey), outboxKeys(hMain, uuid));
            assertEquals(1, outboxCountByKey(hMain, eventKey));
            assertEquals(0, outboxCountByKey(hMain, uncertainKey));
            List<GatewayLocalDb.OutboxRecord> rows = hMain.findOutboxRecordsForMessage(uuid);
            assertEquals(1, rows.size());
            assertEquals(uuid, rows.get(0).mensajeUuid);
            assertEquals(eventKey, rows.get(0).eventKey);
            assertEquals("ENVIADO", rows.get(0).estadoResultado);
            assertEquals("PENDING", rows.get(0).state);
            rec.log("S10 EVENTS " + rec.joined());
        } finally {
            for (Thread t : threads) t.join(10000);
            for (GatewayLocalDb h : helpers) closeQuietly(h);
            closeQuietly(hMain);
        }

        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            GatewayLocalDb.DispatchRecord d = hAfter.findDispatchRecord(uuid);
            assertNotNull(d);
            assertEquals("SENT_OK", d.state);
            assertEquals(Collections.singletonList(eventKey), outboxKeys(hAfter, uuid));
            assertEquals(1, outboxCountByKey(hAfter, eventKey));
            assertEquals(0, outboxCountByKey(hAfter, uncertainKey));
            rec.log("S10 REOPEN ok state=SENT_OK outboxN=1 key=" + eventKey);
        } finally {
            hAfter.close();
        }
    }
}
