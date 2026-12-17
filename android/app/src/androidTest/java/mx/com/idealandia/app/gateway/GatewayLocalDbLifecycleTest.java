package mx.com.idealandia.app.gateway;

import android.app.Activity;
import android.content.Context;
import android.content.ContextWrapper;
import android.database.Cursor;
import android.system.Os;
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
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

/**
 * B-1: ciclo de vida de GatewayLocalDb en la ruta publica del callback.
 *
 * La ruta publica crea su propio helper y debe cerrarlo al terminar (tambien
 * en rutas de error devuelto), sin que el cierre altere el resultado. La
 * sobrecarga A3-1 recibe un helper del llamador y NO debe cerrarlo.
 *
 * Observacion del cierre de la ruta publica sin hooks productivos: el helper
 * interno no es accesible al test, asi que se cuentan los descriptores de
 * archivo abiertos sobre la base temporal en /proc/self/fd. Con el helper de
 * siembra cerrado, la linea base es 0; si la ruta publica no cerrara el suyo,
 * quedarian abiertos los fds de db/-wal/-shm.
 */
@RunWith(AndroidJUnit4.class)
public class GatewayLocalDbLifecycleTest {

    private static final String TAG = "B1LIFECYCLE";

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

    /** Helper inyectado con conteo de cierres (solo observable en la sobrecarga). */
    private static class TrackingDb extends GatewayLocalDb {
        final AtomicInteger closeCount = new AtomicInteger(0);

        TrackingDb(Context ctx) {
            super(ctx);
        }

        @Override
        public void close() {
            closeCount.incrementAndGet();
            super.close();
        }
    }

    private Context baseContext;
    private File tempDbFile;
    private TempDbContext tempContext;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-b1-test.db");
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

    private void seed(String uuid, String lease) {
        GatewayLocalDb seedDb = new GatewayLocalDb(tempContext);
        try {
            assertTrue(seedDb.markPreparingSend(uuid, 7, 13, lease, 1000L));
            assertEquals(1, seedDb.updateState(uuid, "SENT_INVOKED", null, null, null, 1100L));
            assertTrue(seedDb.createCorrelation("corr-" + uuid, uuid, 0, 1, lease, 13, 1200L));
        } finally {
            seedDb.close();
        }
    }

    private int countOpenFdsForTempDb() {
        int count = 0;
        File[] fds = new File("/proc/self/fd").listFiles();
        if (fds == null) return -1;
        for (File fd : fds) {
            try {
                String link = Os.readlink(fd.getAbsolutePath());
                if (link != null && link.contains(tempDbFile.getName())) {
                    count++;
                }
            } catch (Exception ignored) {
                // Fd cerrado entre listados o sin permiso de lectura: no cuenta.
            }
        }
        return count;
    }

    private List<String> outboxKeys(GatewayLocalDb target, String uuid) {
        List<String> keys = new ArrayList<>();
        String sql = "SELECT event_key FROM " + GatewayLocalDb.TABLE_REPORT_OUTBOX
                + " WHERE mensaje_uuid = ? ORDER BY id ASC";
        try (Cursor c = target.getReadableDatabase().rawQuery(sql, new String[]{uuid})) {
            while (c.moveToNext()) {
                keys.add(c.getString(0));
            }
        }
        return keys;
    }

    @Test
    public void publicRouteClosesOwnedHelperOnSuccess() {
        seed("uuid-b1-ok", "lease-b1-ok");

        int before = countOpenFdsForTempDb();
        Log.i(TAG, "fds-before-public=" + before);
        assertEquals("linea base sin helpers abiertos", 0, before);

        SmsCallbackHandler.HandlerResult r = SmsCallbackHandler.handle(
                tempContext, "SENT", "corr-uuid-b1-ok", 0, Activity.RESULT_OK, 2000L);
        assertNotNull(r);
        assertTrue(r.handled);
        assertEquals("SENT_OK", r.code);
        assertEquals("SENT_OK", r.dispatchState);
        assertTrue("reportEnqueued debe ser true en el camino feliz", r.reportEnqueued);

        int after = countOpenFdsForTempDb();
        Log.i(TAG, "fds-after-public=" + after);
        assertEquals("la ruta publica debe cerrar el helper que creo", 0, after);

        // Reapertura independiente: los datos persisten, una sola fila Outbox.
        GatewayLocalDb reopened = new GatewayLocalDb(tempContext);
        try {
            assertEquals("SENT_OK", reopened.findDispatchRecord("uuid-b1-ok").state);
            assertEquals(Collections.singletonList("uuid-b1-ok:ENVIADO"),
                    outboxKeys(reopened, "uuid-b1-ok"));
        } finally {
            reopened.close();
        }
    }

    @Test
    public void publicRouteClosesOwnedHelperOnErrorResult() {
        seed("uuid-b1-err", "lease-b1-err");
        assertEquals(0, countOpenFdsForTempDb());

        // Ruta de error devuelto (correlacion inexistente): el helper interno
        // se abre para resolverla y debe cerrarse igualmente, sin excepcion
        // propagada ni resultado alterado por el cierre.
        SmsCallbackHandler.HandlerResult r = SmsCallbackHandler.handle(
                tempContext, "SENT", "corr-inexistente-b1", 0, Activity.RESULT_OK, 2000L);
        assertNotNull(r);
        assertFalse(r.handled);
        assertEquals("UNKNOWN_CORRELATION", r.code);

        int after = countOpenFdsForTempDb();
        Log.i(TAG, "fds-after-error-result=" + after);
        assertEquals("cierre tambien en la ruta de error devuelto", 0, after);

        GatewayLocalDb reopened = new GatewayLocalDb(tempContext);
        try {
            // La siembra quedo intacta y sin filas Outbox espurias.
            assertEquals("SENT_INVOKED", reopened.findDispatchRecord("uuid-b1-err").state);
            assertEquals(Collections.emptyList(), outboxKeys(reopened, "uuid-b1-err"));
        } finally {
            reopened.close();
        }
    }

    @Test
    public void publicRouteDuplicateRemainsSingleRow() {
        seed("uuid-b1-dup", "lease-b1-dup");

        SmsCallbackHandler.HandlerResult first = SmsCallbackHandler.handle(
                tempContext, "SENT", "corr-uuid-b1-dup", 0, Activity.RESULT_OK, 2000L);
        assertTrue(first.handled);
        assertEquals("SENT_OK", first.code);

        SmsCallbackHandler.HandlerResult dup = SmsCallbackHandler.handle(
                tempContext, "SENT", "corr-uuid-b1-dup", 0, Activity.RESULT_OK, 2100L);
        assertTrue(dup.handled);
        assertEquals("SENT_OK_DUPLICATE", dup.code);
        assertEquals(0, countOpenFdsForTempDb());

        GatewayLocalDb reopened = new GatewayLocalDb(tempContext);
        try {
            assertEquals(Collections.singletonList("uuid-b1-dup:ENVIADO"),
                    outboxKeys(reopened, "uuid-b1-dup"));
        } finally {
            reopened.close();
        }
    }

    @Test
    public void overloadDoesNotCloseInjectedHelper() {
        TrackingDb injected = new TrackingDb(tempContext);
        try {
            assertTrue(injected.markPreparingSend("uuid-b1-inj", 7, 13, "lease-b1-inj", 1000L));
            assertEquals(1, injected.updateState("uuid-b1-inj", "SENT_INVOKED", null, null, null, 1100L));
            assertTrue(injected.createCorrelation(
                    "corr-uuid-b1-inj", "uuid-b1-inj", 0, 1, "lease-b1-inj", 13, 1200L));

            SmsCallbackHandler.HandlerResult r = SmsCallbackHandler.handle(
                    tempContext, "SENT", "corr-uuid-b1-inj", 0, Activity.RESULT_OK, 2000L, injected);
            assertTrue(r.handled);
            assertEquals("SENT_OK", r.code);

            assertEquals("la sobrecarga A3-1 no debe cerrar el helper del llamador",
                    0, injected.closeCount.get());

            // El helper inyectado sigue usable por su propietario.
            assertEquals("SENT_OK", injected.findDispatchRecord("uuid-b1-inj").state);
            assertEquals(Collections.singletonList("uuid-b1-inj:ENVIADO"),
                    outboxKeys(injected, "uuid-b1-inj"));
            assertEquals(0, injected.closeCount.get());
        } finally {
            injected.close();
        }
        assertEquals(1, injected.closeCount.get());
    }
}
