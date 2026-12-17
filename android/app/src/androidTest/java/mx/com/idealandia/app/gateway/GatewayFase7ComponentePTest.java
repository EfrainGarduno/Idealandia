package mx.com.idealandia.app.gateway;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;

import androidx.test.core.app.ApplicationProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNotSame;
import static org.junit.Assert.assertTrue;

@RunWith(AndroidJUnit4.class)
public class GatewayFase7ComponentePTest {

    private Context baseContext;
    private File tempDbFile;
    private GatewayFase5Support.TempDbContext tempContext;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-f7p-test.db");
        GatewayFase5Support.deleteDbFiles(tempDbFile);
        tempContext = new GatewayFase5Support.TempDbContext(baseContext, tempDbFile);
    }

    @After
    public void tearDown() {
        GatewayFase5Support.deleteDbFiles(tempDbFile);
    }

    private String journalMode(SQLiteDatabase db) {
        try (Cursor c = db.rawQuery("PRAGMA journal_mode;", null)) {
            if (c.moveToFirst()) {
                return c.getString(0);
            }
        }
        return "<none>";
    }

    private int cas(SQLiteDatabase db, String uuid, String newState, long nowMs) {
        return db.update(GatewayLocalDb.TABLE_DISPATCH_LOG,
                contentValues(newState, nowMs),
                "mensaje_uuid = ? AND state IN ('PREPARING_SEND', 'SENT_INVOKED')",
                new String[]{uuid});
    }

    private android.content.ContentValues contentValues(String newState, long nowMs) {
        android.content.ContentValues cv = new android.content.ContentValues();
        cv.put("state", newState);
        cv.put("updated_at_ms", nowMs);
        return cv;
    }

    private void resetState(SQLiteDatabase db, String uuid) {
        db.update(GatewayLocalDb.TABLE_DISPATCH_LOG,
                contentValues("PREPARING_SEND", 1000L),
                "mensaje_uuid = ?", new String[]{uuid});
    }

    private int runLoserFirst(SQLiteDatabase loserDb, SQLiteDatabase winnerDb, String uuid,
                              String winnerState, GatewayFase5Support.Recorder rec, String label)
            throws Exception {
        CountDownLatch loserReady = new CountDownLatch(1);
        CountDownLatch releaseLoser = new CountDownLatch(1);
        AtomicInteger loserRows = new AtomicInteger(-1);
        AtomicReference<Throwable> loserErr = new AtomicReference<>();
        Thread loser = new Thread(() -> {
            try {
                loserReady.countDown();
                boolean released = releaseLoser.await(10, TimeUnit.SECONDS);
                rec.log(label + " loser released=" + released);
                loserRows.set(cas(loserDb, uuid, "UNCERTAIN_DISPATCH", 9000L));
            } catch (Throwable th) {
                loserErr.set(th);
            }
        }, "F7P-LOSER");
        loser.start();
        assertTrue(label + " loser no listo", loserReady.await(10, TimeUnit.SECONDS));
        int winnerRows = cas(winnerDb, uuid, winnerState, 8000L);
        rec.log(label + " winnerRows=" + winnerRows + " winnerState=" + winnerState);
        releaseLoser.countDown();
        GatewayFase5Support.joinOrFail(loser);
        rec.log(label + " loserRows=" + loserRows.get() + " loserErr=" + loserErr.get());
        assertEquals(label + " loser sin excepcion: " + loserErr.get(), null, loserErr.get());
        assertEquals(1, winnerRows);
        assertEquals(0, loserRows.get());
        return winnerRows;
    }

    @Test
    public void componenteP_casAislado_ambosOrdenes() throws Exception {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F7P");
        String uuid = "uuid-f7p-1";
        GatewayLocalDb helper = new GatewayLocalDb(tempContext);
        SQLiteDatabase raw1;
        SQLiteDatabase raw2;
        try {
            GatewayFase5Support.seedPreparing(helper, uuid, 1000L);
        } finally {
            GatewayFase5Support.closeQuietly(helper);
        }
        String path = tempDbFile.getAbsolutePath();
        raw1 = SQLiteDatabase.openDatabase(path, null,
                SQLiteDatabase.OPEN_READWRITE | SQLiteDatabase.CREATE_IF_NECESSARY);
        raw2 = SQLiteDatabase.openDatabase(path, null,
                SQLiteDatabase.OPEN_READWRITE | SQLiteDatabase.CREATE_IF_NECESSARY);
        try {
            rec.log("P raw1!=raw2=" + (raw1 != raw2)
                    + " id1=" + System.identityHashCode(raw1)
                    + " id2=" + System.identityHashCode(raw2)
                    + " path1=" + raw1.getPath() + " path2=" + raw2.getPath());
            assertNotSame(raw1, raw2);
            assertEquals(path, raw1.getPath());
            assertEquals(path, raw2.getPath());
            String jm1 = journalMode(raw1);
            String jm2 = journalMode(raw2);
            rec.log("P journal_mode raw1=" + jm1 + " raw2=" + jm2);

            runLoserFirst(raw1, raw2, uuid, "SENT_OK", rec, "P-ORDEN1");
            String st1 = null;
            try (Cursor c = raw1.rawQuery("SELECT state FROM " + GatewayLocalDb.TABLE_DISPATCH_LOG
                    + " WHERE mensaje_uuid = ?", new String[]{uuid})) {
                if (c.moveToFirst()) {
                    st1 = c.getString(0);
                }
            }
            rec.log("P final tras orden1 state=" + st1);
            assertEquals("SENT_OK", st1);

            resetState(raw2, uuid);

            runLoserFirst(raw2, raw1, uuid, "UNCERTAIN_DISPATCH", rec, "P-ORDEN2");
            String st2 = null;
            try (Cursor c = raw2.rawQuery("SELECT state FROM " + GatewayLocalDb.TABLE_DISPATCH_LOG
                    + " WHERE mensaje_uuid = ?", new String[]{uuid})) {
                if (c.moveToFirst()) {
                    st2 = c.getString(0);
                }
            }
            rec.log("P final tras orden2 state=" + st2);
            assertEquals("UNCERTAIN_DISPATCH", st2);
        } finally {
            raw2.close();
            raw1.close();
        }
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            GatewayLocalDb.DispatchRecord d = hAfter.findDispatchRecord(uuid);
            assertNotNull(d);
            assertEquals("UNCERTAIN_DISPATCH", d.state);
            rec.log("P REOPEN ok state=" + d.state);
        } finally {
            hAfter.close();
        }
        rec.log("EVENTS " + rec.joined());
    }
}
