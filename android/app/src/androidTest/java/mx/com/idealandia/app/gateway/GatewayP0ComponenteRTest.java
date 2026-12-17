package mx.com.idealandia.app.gateway;

import android.app.Activity;
import android.content.ContentValues;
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
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

/**
 * P0-B Componente R: P0-A ampliado (readable/writable) + sonda transaccional P0-B
 * sobre los handles entregados al handler (H1, via sobrecarga A3-1) y al reader
 * del coordinador de prueba (H2). Diseno: Gateway_SMS_P0-B-D_revision1_diseno.md.
 * Sin produccion modificada, sin transporte, sin red.
 */
@RunWith(AndroidJUnit4.class)
public class GatewayP0ComponenteRTest {

    private static final String TAG = "P0COMPR";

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

    private static final class Recorder {
        private final long t0 = System.nanoTime();
        private final List<String> events = Collections.synchronizedList(new ArrayList<String>());
        void log(String line) {
            long ms = (System.nanoTime() - t0) / 1000000L;
            String stamped = line + " [+" + ms + "ms]";
            events.add(stamped);
            Log.i(TAG, stamped);
        }
        int indexOfPrefix(String prefix) {
            synchronized (events) {
                for (int i = 0; i < events.size(); i++) {
                    if (events.get(i).startsWith(prefix)) return i;
                }
            }
            return -1;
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
        tempDbFile = new File(baseContext.getCacheDir(), "gw-p0compr-test.db");
        deleteDbFiles(tempDbFile);
        tempContext = new TempDbContext(baseContext, tempDbFile);
    }

    @After
    public void tearDown() {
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

    private static String[] readProbe(SQLiteDatabase db) {
        try (Cursor c = db.rawQuery("SELECT v, w FROM p0_probe WHERE id = 1", null)) {
            if (c.moveToFirst()) return new String[]{c.getString(0), c.getString(1)};
        }
        return new String[]{"<none>", "<none>"};
    }

    /** Entrega H1 al handler (sobrecarga) y H2 al reader del coordinador; ejercita ambos. */
    private void exerciseDeliveredHandles(Recorder rec, GatewayLocalDb h1, GatewayLocalDb h2, String uuid) {
        seed(h1, uuid, "lease-" + uuid);
        SmsCallbackHandler.HandlerResult r = SmsCallbackHandler.handle(tempContext, "SENT",
                "corr-" + uuid, 0, Activity.RESULT_OK, 2000L, h1);
        assertEquals("SENT_OK", r.code);
        GatewayDispatchCoordinator coordinator = new GatewayDispatchCoordinator(tempContext,
                new StubConfigStore(), () -> null, new TempReader(h2), null, Collections::emptyList);
        GatewayDispatchCoordinator.D1RecoveryResult recResult =
                coordinator.recoverStaleDispatchIfExpired(uuid, 3000L);
        rec.log("DELIVERY handlerCode=" + r.code + " coordinatorOutcome=" + recResult.outcome
                + " stateSeenByH2=" + h2.findDispatchRecord(uuid).state);
        assertEquals("ALREADY_TERMINAL", recResult.outcome);
    }

    @Test
    public void p0a_ampliado_readableWritable() {
        Recorder rec = new Recorder();
        GatewayLocalDb h1 = new GatewayLocalDb(tempContext);
        GatewayLocalDb h2 = new GatewayLocalDb(tempContext);
        try {
            // Orden primera obtencion por helper: H1 writable->readable; H2 readable->writable.
            SQLiteDatabase h1w = h1.getWritableDatabase();
            SQLiteDatabase h1r = h1.getReadableDatabase();
            SQLiteDatabase h2r = h2.getReadableDatabase();
            SQLiteDatabase h2w = h2.getWritableDatabase();
            rec.log("P0A-Amplio H1-order=first:W(writable),second:R(readable)"
                    + " H1.writable==H1.readable=" + (h1w == h1r)
                    + " H1.writable.path=" + h1w.getPath()
                    + " H1.readable.path=" + h1r.getPath());
            rec.log("P0A-Amplio H2-order=first:R(readable),second:W(writable)"
                    + " H2.readable==H2.writable=" + (h2r == h2w)
                    + " H2.readable.path=" + h2r.getPath()
                    + " H2.writable.path=" + h2w.getPath());
            rec.log("P0A-Amplio CMP h1w==h2w:" + (h1w == h2w)
                    + " h1r==h2r:" + (h1r == h2r)
                    + " h1r==h2w:" + (h1r == h2w)
                    + " h1w==h2r:" + (h1w == h2r));
            assertNotNull(h1w); assertNotNull(h1r); assertNotNull(h2w); assertNotNull(h2r);
            assertEquals(tempDbFile.getAbsolutePath(), h1w.getPath());
            assertEquals(tempDbFile.getAbsolutePath(), h2r.getPath());

            // Los mismos helpers quedan entregados al recorrido real (handler + coordinador).
            exerciseDeliveredHandles(rec, h1, h2, "uuid-p0compr-a31");
            SQLiteDatabase h1w2 = h1.getWritableDatabase();
            SQLiteDatabase h2w2 = h2.getWritableDatabase();
            rec.log("P0A-Amplio post-recorrido cacheEstable h1w==h1w2:" + (h1w == h1w2)
                    + " h2w==h2w2:" + (h2w == h2w2));
        } finally {
            h2.close();
            h1.close();
        }
    }

    @Test
    public void p0b_sonda_sobre_handles_del_recorrido() throws Exception {
        final Recorder rec = new Recorder();
        final GatewayLocalDb h1 = new GatewayLocalDb(tempContext);
        final GatewayLocalDb h2 = new GatewayLocalDb(tempContext);
        try {
            // H1/H2 quedan entregados al recorrido antes de la sonda (mismos objetos).
            exerciseDeliveredHandles(rec, h1, h2, "uuid-p0compr-p0b");
            final SQLiteDatabase dbH1w = h1.getWritableDatabase();
            final SQLiteDatabase dbH2r = h2.getReadableDatabase();
            final SQLiteDatabase dbH2w = h2.getWritableDatabase();
            rec.log("P0B handles h1w==h2w:" + (dbH1w == dbH2w) + " h2r==h2w:" + (dbH2r == dbH2w));

            dbH1w.execSQL("CREATE TABLE IF NOT EXISTS p0_probe (id INTEGER PRIMARY KEY, v TEXT, w TEXT)");
            dbH1w.execSQL("DELETE FROM p0_probe");
            ContentValues seed = new ContentValues();
            seed.put("id", 1); seed.put("v", "v0"); seed.put("w", "w0");
            assertEquals(1L, dbH1w.insert("p0_probe", null, seed));
            rec.log("P0B seed v0 w0");

            final CountDownLatch txOpen = new CountDownLatch(1);
            final CountDownLatch intentoTerminado = new CountDownLatch(1);
            final CountDownLatch committed = new CountDownLatch(1);
            final AtomicReference<String> intentoOut = new AtomicReference<String>("<unset>");
            final AtomicReference<Throwable> h1Err = new AtomicReference<Throwable>();
            final AtomicReference<Throwable> h2Err = new AtomicReference<Throwable>();

            Thread tH1 = new Thread(new Runnable() {
                @Override public void run() {
                    // Afinidad de hilo: abre, modifica, senala y confirma desde ESTE hilo.
                    try {
                        dbH1w.beginTransactionNonExclusive();
                        try {
                            ContentValues cv = new ContentValues();
                            cv.put("v", "v1");
                            int rows = dbH1w.update("p0_probe", cv, "id = 1", null);
                            rec.log("E1 H1(tid=" + Thread.currentThread().getId() + ") txOpen v=v1 rows=" + rows);
                            txOpen.countDown();
                            boolean released = intentoTerminado.await(5, TimeUnit.SECONDS);
                            rec.log("E1 H1 awaitIntento released=" + released);
                            dbH1w.setTransactionSuccessful();
                        } finally {
                            dbH1w.endTransaction();
                        }
                        rec.log("E4 H1 committed");
                        committed.countDown();
                    } catch (Throwable t) {
                        h1Err.set(t);
                        rec.log("H1-ERROR " + t.getClass().getSimpleName() + ": " + t.getMessage());
                        try { if (dbH1w.inTransaction()) dbH1w.endTransaction(); } catch (Throwable ignored) { }
                        txOpen.countDown();
                        committed.countDown();
                    }
                }
            }, "P0COMPR-H1");

            Thread tH2 = new Thread(new Runnable() {
                @Override public void run() {
                    try {
                        boolean open = txOpen.await(5, TimeUnit.SECONDS);
                        rec.log("E2 H2(tid=" + Thread.currentThread().getId() + ") awaitTxOpen reached=" + open);
                        String[] before = readProbe(dbH2r);
                        rec.log("E2 H2 readable readBeforeCommit v=" + before[0] + " w=" + before[1]);
                        long t0 = System.nanoTime();
                        String out;
                        try {
                            ContentValues cv = new ContentValues();
                            cv.put("w", "w2");
                            int rows = dbH2w.update("p0_probe", cv, "id = 1", null);
                            out = "EXITO rows=" + rows;
                        } catch (Throwable t) {
                            out = "EXCEPCION " + t.getClass().getName() + ": " + t.getMessage();
                            intentoOut.set(out);
                        }
                        long durMs = (System.nanoTime() - t0) / 1000000L;
                        if (intentoOut.get().startsWith("<unset>")) intentoOut.set(out);
                        rec.log("E3 H2 writable intentoEscritura durMs=" + durMs + " resultado=" + intentoOut.get());
                        intentoTerminado.countDown();
                        boolean conf = committed.await(5, TimeUnit.SECONDS);
                        rec.log("E5 H2 awaitCommitted reached=" + conf);
                        String[] after = readProbe(dbH2r);
                        rec.log("E5 H2 readable readAfterCommit v=" + after[0] + " w=" + after[1]);
                    } catch (Throwable t) {
                        h2Err.set(t);
                        rec.log("H2-ERROR " + t.getClass().getSimpleName() + ": " + t.getMessage());
                        intentoTerminado.countDown();
                    }
                }
            }, "P0COMPR-H2");

            tH1.start();
            tH2.start();
            tH1.join(10000);
            tH2.join(10000);
            rec.log("JOIN h1Alive=" + tH1.isAlive() + " h2Alive=" + tH2.isAlive());
            assertFalse("H1 no termino en 10s", tH1.isAlive());
            assertFalse("H2 no termino en 10s", tH2.isAlive());
            rec.log("P0B-EVENTS " + rec.joined());

            int i1 = rec.indexOfPrefix("E1 H1(tid=");
            int i2 = rec.indexOfPrefix("E2 H2 readable readBeforeCommit");
            int i4 = rec.indexOfPrefix("E4 H1 committed");
            int i5 = rec.indexOfPrefix("E5 H2 readable readAfterCommit");
            assertTrue("orden E1<E2<E4<E5 no demostrado: " + rec.joined(),
                    i1 >= 0 && i1 < i2 && i2 < i4 && i4 < i5);
            assertEquals("H1 sin error", null, h1Err.get());
            assertEquals("H2 sin error", null, h2Err.get());
            rec.log("P0B intentoResultado=" + intentoOut.get());
        } finally {
            h2.close();
            h1.close();
        }

        GatewayLocalDb h3 = new GatewayLocalDb(tempContext);
        try {
            String[] reopened = readProbe(h3.getWritableDatabase());
            rec.log("REOPEN readAfterCloseReopen v=" + reopened[0] + " w=" + reopened[1]);
            assertEquals("v1 confirmado debe persistir", "v1", reopened[0]);
            assertTrue("w debe ser w0 (intento fallido) o w2 (intento exitoso): " + reopened[1],
                    "w0".equals(reopened[1]) || "w2".equals(reopened[1]));
        } finally {
            h3.close();
        }
    }
}
