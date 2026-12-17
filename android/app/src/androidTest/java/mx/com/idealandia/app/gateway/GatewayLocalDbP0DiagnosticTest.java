package mx.com.idealandia.app.gateway;

import android.content.ContentValues;
import android.content.Context;
import android.content.ContextWrapper;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.util.Log;

import androidx.test.core.app.ApplicationProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;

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
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

/**
 * AG-1F-O-T P0-EMU-T: diagnostico P0-A/P0-B sobre SQLite real en emulador.
 * Solo lectura de identidad (== / !=) y comportamiento transaccional con
 * handles externos obtenidos via la API existente getWritableDatabase().
 * No modifica produccion: usa un archivo temporal aislado por contexto.
 */
@RunWith(AndroidJUnit4.class)
public class GatewayLocalDbP0DiagnosticTest {

    private static final String TAG = "P0EMUT";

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

    private static final class Recorder {
        private final long t0 = System.nanoTime();
        private final List<String> events = Collections.synchronizedList(new ArrayList<String>());

        void log(String line) {
            long elapsedMs = (System.nanoTime() - t0) / 1000000L;
            String stamped = line + " [+" + elapsedMs + "ms]";
            events.add(stamped);
            Log.i(TAG, stamped);
            System.out.println(stamped);
        }

        int indexOfPrefix(String prefix) {
            synchronized (events) {
                for (int i = 0; i < events.size(); i++) {
                    if (events.get(i).startsWith(prefix)) {
                        return i;
                    }
                }
            }
            return -1;
        }

        String joined() {
            synchronized (events) {
                return String.join(" ; ", events);
            }
        }
    }

    private Context baseContext;
    private File tempDbFile;
    private Context tempContext;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-p0-diagnostic.db");
        deleteDbFiles(tempDbFile);
        tempContext = new TempDbContext(baseContext, tempDbFile);
    }

    @After
    public void tearDown() {
        deleteDbFiles(tempDbFile);
        deleteDbFiles(new File(baseContext.getCacheDir(), "gw-p0-raw.db"));
    }

    private void deleteDbFiles(File f) {
        if (f == null) return;
        new File(f.getAbsolutePath()).delete();
        new File(f.getAbsolutePath() + "-wal").delete();
        new File(f.getAbsolutePath() + "-shm").delete();
        new File(f.getAbsolutePath() + "-journal").delete();
    }

    private static String[] readProbe(SQLiteDatabase db) {
        try (Cursor c = db.rawQuery("SELECT v, w FROM p0_probe WHERE id = 1", null)) {
            if (c.moveToFirst()) {
                return new String[]{c.getString(0), c.getString(1)};
            }
        }
        return new String[]{"<none>", "<none>"};
    }

    @Test
    public void p0a_identityOfHandles() {
        Recorder rec = new Recorder();
        GatewayLocalDb helperA = new GatewayLocalDb(tempContext);
        GatewayLocalDb helperB = new GatewayLocalDb(tempContext);
        try {
            SQLiteDatabase dbA = helperA.getWritableDatabase();
            SQLiteDatabase dbB = helperB.getWritableDatabase();
            SQLiteDatabase dbA2 = helperA.getWritableDatabase();
            boolean sameRef = dbA == dbB;
            boolean sameHelperReuse = dbA == dbA2;
            rec.log("P0A helpersDistinct=" + (helperA != helperB)
                    + " dbA==dbB=" + sameRef
                    + " dbA==dbA2SameHelper=" + sameHelperReuse
                    + " pathA=" + dbA.getPath()
                    + " pathB=" + dbB.getPath());
            assertNotNull(dbA);
            assertNotNull(dbB);
            assertEquals(tempDbFile.getAbsolutePath(), dbA.getPath());
            assertEquals(tempDbFile.getAbsolutePath(), dbB.getPath());

            File rawFile = new File(baseContext.getCacheDir(), "gw-p0-raw.db");
            deleteDbFiles(rawFile);
            SQLiteDatabase raw1 = SQLiteDatabase.openDatabase(
                    rawFile.getAbsolutePath(), null,
                    SQLiteDatabase.OPEN_READWRITE | SQLiteDatabase.CREATE_IF_NECESSARY);
            SQLiteDatabase raw2 = SQLiteDatabase.openDatabase(
                    rawFile.getAbsolutePath(), null,
                    SQLiteDatabase.OPEN_READWRITE | SQLiteDatabase.CREATE_IF_NECESSARY);
            try {
                rec.log("P0A-RAW raw1==raw2=" + (raw1 == raw2)
                        + " path1=" + raw1.getPath()
                        + " path2=" + raw2.getPath());
            } finally {
                raw2.close();
                raw1.close();
            }
        } finally {
            helperB.close();
            helperA.close();
        }
    }

    @Test
    public void p0b_interleavingE1E5() throws Exception {
        Recorder rec = new Recorder();
        GatewayLocalDb helperA = new GatewayLocalDb(tempContext);
        GatewayLocalDb helperB = new GatewayLocalDb(tempContext);
        try {
            final SQLiteDatabase dbA = helperA.getWritableDatabase();
            final SQLiteDatabase dbB = helperB.getWritableDatabase();
            boolean sameRef = dbA == dbB;
            rec.log("P0B start dbA==dbB=" + sameRef);
            if (sameRef) {
                rec.log("P0B SKIPPED-E1E5 reason=same-reference");
                return;
            }

            dbA.execSQL("CREATE TABLE IF NOT EXISTS p0_probe (id INTEGER PRIMARY KEY, v TEXT, w TEXT)");
            dbA.execSQL("DELETE FROM p0_probe");
            ContentValues seed = new ContentValues();
            seed.put("id", 1);
            seed.put("v", "v0");
            seed.put("w", "w0");
            assertEquals(1L, dbA.insert("p0_probe", null, seed));

            final CyclicBarrier start = new CyclicBarrier(2);
            final CountDownLatch txOpen = new CountDownLatch(1);
            final CountDownLatch e2e3Done = new CountDownLatch(1);
            final CountDownLatch committed = new CountDownLatch(1);
            final AtomicReference<String> e2v = new AtomicReference<String>("<unset>");
            final AtomicReference<String> e3out = new AtomicReference<String>("<unset>");
            final AtomicReference<String> e5v = new AtomicReference<String>("<unset>");
            final AtomicReference<String> e5w = new AtomicReference<String>("<unset>");
            final AtomicReference<Throwable> h1err = new AtomicReference<Throwable>();
            final AtomicReference<Throwable> h2err = new AtomicReference<Throwable>();

            Thread h1 = new Thread(new Runnable() {
                @Override
                public void run() {
                    try {
                        start.await(5, TimeUnit.SECONDS);
                        dbA.beginTransactionNonExclusive();
                        try {
                            ContentValues cv = new ContentValues();
                            cv.put("v", "v1");
                            int rows = dbA.update("p0_probe", cv, "id = 1", null);
                            rec.log("E1 txOpenUncommitted rows=" + rows);
                            txOpen.countDown();
                            boolean released = e2e3Done.await(5, TimeUnit.SECONDS);
                            rec.log("E1 awaitE2E3 released=" + released);
                            dbA.setTransactionSuccessful();
                        } finally {
                            dbA.endTransaction();
                        }
                        rec.log("E4 committed");
                        committed.countDown();
                    } catch (Throwable t) {
                        h1err.set(t);
                        rec.log("H1-ERROR " + t.getClass().getSimpleName() + ": " + t.getMessage());
                        try {
                            if (dbA.inTransaction()) {
                                dbA.endTransaction();
                            }
                        } catch (Throwable ignored) {
                        }
                        txOpen.countDown();
                        committed.countDown();
                    }
                }
            }, "P0-H1");

            Thread h2 = new Thread(new Runnable() {
                @Override
                public void run() {
                    try {
                        start.await(5, TimeUnit.SECONDS);
                        boolean open = txOpen.await(5, TimeUnit.SECONDS);
                        rec.log("E2 awaitTxOpen reached=" + open);
                        String[] before = readProbe(dbB);
                        e2v.set(before[0]);
                        rec.log("E2 readBeforeCommit v=" + before[0]);
                        try {
                            ContentValues cv = new ContentValues();
                            cv.put("w", "w2");
                            int rows = dbB.update("p0_probe", cv, "id = 1", null);
                            e3out.set("rows=" + rows);
                        } catch (Throwable t) {
                            e3out.set("error=" + t.getClass().getSimpleName() + ": " + t.getMessage());
                        }
                        rec.log("E3 writeOtherColumn " + e3out.get());
                        e2e3Done.countDown();
                        boolean conf = committed.await(5, TimeUnit.SECONDS);
                        rec.log("E5 awaitCommitted reached=" + conf);
                        String[] after = readProbe(dbB);
                        e5v.set(after[0]);
                        e5w.set(after[1]);
                        rec.log("E5 readAfterCommit v=" + after[0] + " w=" + after[1]);
                    } catch (Throwable t) {
                        h2err.set(t);
                        rec.log("H2-ERROR " + t.getClass().getSimpleName() + ": " + t.getMessage());
                        e2e3Done.countDown();
                    }
                }
            }, "P0-H2");

            h1.start();
            h2.start();
            h1.join(10000);
            h2.join(10000);
            rec.log("JOIN h1Alive=" + h1.isAlive() + " h2Alive=" + h2.isAlive());
            assertFalse("H1 no termino en 10s", h1.isAlive());
            assertFalse("H2 no termino en 10s", h2.isAlive());
            rec.log("P0B-EVENTS " + rec.joined());

            int i1 = rec.indexOfPrefix("E1 txOpenUncommitted");
            int i2 = rec.indexOfPrefix("E2 readBeforeCommit");
            int i4 = rec.indexOfPrefix("E4 committed");
            int i5 = rec.indexOfPrefix("E5 readAfterCommit");
            assertTrue("orden E1<E2<E4<E5 no demostrado: " + rec.joined(),
                    i1 >= 0 && i1 < i2 && i2 < i4 && i4 < i5);
            assertEquals("H1 sin error", null, h1err.get());
            assertEquals("H2 sin error", null, h2err.get());
        } finally {
            helperB.close();
            helperA.close();
        }

        GatewayLocalDb helperC = new GatewayLocalDb(tempContext);
        try {
            SQLiteDatabase dbC = helperC.getWritableDatabase();
            String[] reopened = readProbe(dbC);
            rec.log("REOPEN readAfterCloseReopen v=" + reopened[0] + " w=" + reopened[1]);
            assertEquals("v1", reopened[0]);
        } finally {
            helperC.close();
        }
    }
}
