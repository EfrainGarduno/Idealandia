package mx.com.idealandia.app.gateway;

import android.content.Context;
import android.content.ContextWrapper;
import android.database.sqlite.SQLiteDatabaseLockedException;
import android.util.Log;

import androidx.test.core.app.ApplicationProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;

import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

/**
 * B-2: flushOutbox cuando findDueReports falla con SQLITE_BUSY.
 *
 * Nota de metodo (verificada empiricamente en emulador): en modo WAL un
 * BEGIN EXCLUSIVE de otro helper NO bloquea a los lectores (solo a los
 * escritores) y locking_mode=EXCLUSIVE se bloqueo contra la propia
 * contencion. Por eso el busy de lectura se inyecta en el borde OutboxStore
 * con la excepcion exacta que Android produce
 * (SQLiteDatabaseLockedException, "database is locked (code 5 SQLITE_BUSY)"),
 * delegando todo lo demas en la base temporal real. flushOutbox debe
 * reconocerlo como error de lectura (centinela + codigo + detalle saneado),
 * nunca como lectura vacia exitosa, y no tocar ninguna fila.
 */
@RunWith(AndroidJUnit4.class)
public class GatewayFlushOutboxBusyTest {

    private static final String TAG = "B2FLUSH";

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

    private static final class CountingTransport implements SequentialDispatchEngine.SmsTransport {
        final AtomicInteger calls = new AtomicInteger(0);

        @Override
        public void send(int subId, String destinationE164, String body) {
            calls.incrementAndGet();
        }
    }

    /** Delega en la base real; solo findDueReports puede armarse en busy. */
    private static final class BusyOutboxStore implements SequentialDispatchEngine.OutboxStore {
        private final GatewayLocalDb delegate;
        final AtomicBoolean busyArmed = new AtomicBoolean(false);

        BusyOutboxStore(GatewayLocalDb delegate) {
            this.delegate = delegate;
        }

        @Override
        public boolean enqueueReport(String mensajeUuid, String leaseToken, JSONObject payload,
                                     String estadoResultado, long nowMs, long nextRetryAtMs) {
            return delegate.enqueueReport(mensajeUuid, leaseToken, payload, estadoResultado, nowMs, nextRetryAtMs);
        }

        @Override
        public List<GatewayLocalDb.OutboxRecord> findDueReports(long nowMs, int limit) {
            if (busyArmed.get()) {
                throw new SQLiteDatabaseLockedException("database is locked (code 5 SQLITE_BUSY)");
            }
            return delegate.findDueReports(nowMs, limit);
        }

        @Override
        public boolean markReportSent(long id, long nowMs) {
            return delegate.markReportSent(id, nowMs);
        }

        @Override
        public boolean markReportRetry(long id, int attempts, long nextRetryAtMs, String lastError, long nowMs) {
            return delegate.markReportRetry(id, attempts, nextRetryAtMs, lastError, nowMs);
        }

        @Override
        public boolean markReportDead(long id, String lastError, long nowMs) {
            return delegate.markReportDead(id, lastError, nowMs);
        }

        @Override
        public boolean hasOutboxEvent(String eventKey) {
            return delegate.hasOutboxEvent(eventKey);
        }
    }

    private Context baseContext;
    private File tempDbFile;
    private TempDbContext tempContext;
    private GatewayLocalDb db;
    private BusyOutboxStore outboxStore;
    private CountingTransport transport;
    private SequentialDispatchEngine engine;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-b2-test.db");
        deleteDbFiles(tempDbFile);
        tempContext = new TempDbContext(baseContext, tempDbFile);
        db = new GatewayLocalDb(tempContext);
        outboxStore = new BusyOutboxStore(db);
        transport = new CountingTransport();
        engine = new SequentialDispatchEngine(null, null, db, outboxStore, null, transport);
    }

    @After
    public void tearDown() {
        try {
            db.close();
        } catch (Exception ignored) {
        }
        deleteDbFiles(tempDbFile);
    }

    private void deleteDbFiles(File f) {
        if (f == null) return;
        new File(f.getAbsolutePath()).delete();
        new File(f.getAbsolutePath() + "-wal").delete();
        new File(f.getAbsolutePath() + "-shm").delete();
        new File(f.getAbsolutePath() + "-journal").delete();
    }

    private long seedDueRow(String uuid) throws Exception {
        JSONObject payload = new JSONObject();
        payload.put("lease_token", "lease-b2-test");
        payload.put("estado", "ENVIADO");
        payload.put("pre_send_failure", false);
        payload.put("retryable", false);
        assertTrue(db.markPreparingSend(uuid, 7, 13, "lease-b2-test", 1000L));
        assertEquals(1, db.updateState(uuid, "SENT_OK", null, null, null, 1100L));
        assertTrue(db.enqueueReport(uuid, "lease-b2-test", payload, "ENVIADO", 1200L, 1200L));
        List<GatewayLocalDb.OutboxRecord> due = db.findDueReports(5000L, 20);
        assertEquals(1, due.size());
        return due.get(0).id;
    }

    @Test
    public void flushOutboxBusyIsReportedAsReadErrorAndPreservesRows() throws Exception {
        String uuid = "uuid-b2-1";
        long rowId = seedDueRow(uuid);

        // Lectura exitosa con cero reportes NO es lo mismo que busy: primero
        // se verifica el camino vacio exitoso con el busy desarmado y sin due
        // futuros (nextRetry en el futuro respecto al now consultado).
        int emptyOk = engine.flushOutbox(500L);
        assertEquals(0, emptyOk);
        assertEquals("", engine.getLastOutboxReadErrorCode());

        outboxStore.busyArmed.set(true);
        int result = engine.flushOutbox(5000L);
        outboxStore.busyArmed.set(false);
        Log.i(TAG, "busy result=" + result
                + " code=" + engine.getLastOutboxReadErrorCode()
                + " detail=" + engine.getLastOutboxReadErrorDetail());

        // 1) Error de lectura reconocido: centinela, codigo y detalle saneado.
        assertEquals(SequentialDispatchEngine.FLUSH_OUTBOX_READ_ERROR, result);
        assertNotEquals(0, result);
        assertEquals("SQLITE_BUSY", engine.getLastOutboxReadErrorCode());
        assertTrue(engine.getLastOutboxReadErrorDetail().toLowerCase().contains("locked"));
        assertTrue(!engine.getLastOutboxReadErrorDetail().contains("lease-b2-test"));

        // 2) Nada enviado ni tocado: sin transporte, fila intacta.
        assertEquals(0, transport.calls.get());
        List<GatewayLocalDb.OutboxRecord> due = db.findDueReports(5000L, 20);
        assertEquals(1, due.size());
        GatewayLocalDb.OutboxRecord rec = due.get(0);
        assertEquals(rowId, rec.id);
        assertEquals("PENDING", rec.state);
        assertEquals(0, rec.attempts);
        assertEquals(uuid + ":ENVIADO", rec.eventKey);

        // 3) Tras desarmar, la lectura normal vuelve y el error se limpia.
        //    (Se marca enviado a mano para vaciar los due y verificar el 0
        //    exitoso sin HTTP: apiClient es null a proposito.)
        assertTrue(db.markReportSent(rowId, 6000L));
        int okResult = engine.flushOutbox(7000L);
        assertEquals(0, okResult);
        assertEquals("", engine.getLastOutboxReadErrorCode());
        assertEquals("", engine.getLastOutboxReadErrorDetail());
        assertEquals(0, transport.calls.get());

        // 4) Persistencia tras cierre y reapertura: una sola fila, estado SENT.
        db.close();
        GatewayLocalDb reopened = new GatewayLocalDb(tempContext);
        try {
            List<GatewayLocalDb.OutboxRecord> all = reopened.findOutboxRecordsForMessage(uuid);
            assertEquals(1, all.size());
            assertEquals("SENT", all.get(0).state);
            assertEquals("SENT_OK", reopened.findDispatchRecord(uuid).state);
        } finally {
            reopened.close();
        }
    }
}
