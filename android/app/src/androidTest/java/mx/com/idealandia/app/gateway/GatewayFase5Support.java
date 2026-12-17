package mx.com.idealandia.app.gateway;

import android.content.Context;
import android.content.ContextWrapper;
import android.database.Cursor;

import org.json.JSONObject;

import java.io.File;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Soporte compartido Fase 5 (solo androidTest): contexto DB temporal, recorder,
 * PauseGate dirigido, handles DB con hooks test-side y verificaciones tras reapertura.
 * Ningun hook vive en codigo productivo.
 */
public final class GatewayFase5Support {

    private GatewayFase5Support() {
    }

    public static class TempDbContext extends ContextWrapper {
        private final File dbFile;

        public TempDbContext(Context base, File file) {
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

    public static class StubConfigStore extends GatewayConfigStore {
    }

    /** Credenciales ficticias solo en memoria para el motor (E8); sin archivos ni red. */
    public static class CredConfigStore extends GatewayConfigStore {
        @Override
        public synchronized JSONObject readDecryptedConfig() {
            try {
                JSONObject cfg = new JSONObject();
                cfg.put("device_uuid", "dev-fase5-test");
                cfg.put("device_secret", "test-secret-fase5");
                return cfg;
            } catch (Exception e) {
                return null;
            }
        }

        @Override
        public synchronized JSONObject getGatewayServiceDiagnostics() {
            return new JSONObject();
        }

        @Override
        public synchronized void recordGatewayServiceDiagnostic(JSONObject diagnostic) {
            // no-op en test
        }
    }

    public static final class Recorder {
        private final long t0 = System.nanoTime();
        final List<String> events = Collections.synchronizedList(new ArrayList<String>());
        private final String tag;

        public Recorder(String tag) {
            this.tag = tag;
        }

        public void log(String line) {
            long ms = (System.nanoTime() - t0) / 1000000L;
            String stamped = "[" + ms + "ms][" + Thread.currentThread().getName() + "] " + line;
            events.add(stamped);
            android.util.Log.i(tag, stamped);
        }

        public boolean has(String fragment) {
            synchronized (events) {
                for (String e : events) if (e.contains(fragment)) return true;
            }
            return false;
        }

        public String joined() {
            synchronized (events) {
                return String.join(" ; ", events);
            }
        }
    }

    /** Pausa dirigida dentro de una operacion: paused senaliza entrada, release la libera. */
    public static final class PauseGate {
        volatile String threadName;
        volatile String method;
        volatile String phase;
        final CountDownLatch paused = new CountDownLatch(1);
        final CountDownLatch release = new CountDownLatch(1);
        volatile Recorder rec;
        private final java.util.concurrent.atomic.AtomicBoolean consumed =
                new java.util.concurrent.atomic.AtomicBoolean(false);

        public void arm(String thread, String methodName, String phaseName, Recorder recorder) {
            this.threadName = thread;
            this.method = methodName;
            this.phase = phaseName;
            this.rec = recorder;
        }

        public void maybePause(String methodName, String phaseName) {
            if (method == null || !method.equals(methodName) || !phaseName.equals(phase)) return;
            if (threadName != null && !threadName.equals(Thread.currentThread().getName())) return;
            if (!consumed.compareAndSet(false, true)) return;
            if (rec != null) rec.log("HOOK-PAUSE-ENTER method=" + methodName + " phase=" + phaseName);
            paused.countDown();
            boolean ok = false;
            try {
                ok = release.await(15, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                if (rec != null) rec.log("HOOK-PAUSE-INTERRUPTED method=" + methodName + " phase=" + phaseName
                        + " interruptFlagRestored=" + Thread.currentThread().isInterrupted());
            }
            if (rec != null) rec.log("HOOK-PAUSE-EXIT method=" + methodName + " phase=" + phaseName + " released=" + ok);
        }

        public boolean awaitPaused() throws InterruptedException {
            return paused.await(15, TimeUnit.SECONDS);
        }

        public void releaseAll() {
            release.countDown();
        }
    }

    /** Handle real con pausas test-side alrededor de CAS / markPreparing / enqueue. */
    public static class HookedDb extends GatewayLocalDb {
        final Recorder rec;
        final PauseGate gate;

        public HookedDb(Context ctx, Recorder r, PauseGate g) {
            super(ctx);
            this.rec = r;
            this.gate = g;
        }

        @Override
        public boolean markPreparingSend(String mensajeUuid, int claimedSimEpoch, int subIdUsado,
                                         String leaseToken, long nowMs) {
            boolean result = super.markPreparingSend(mensajeUuid, claimedSimEpoch, subIdUsado, leaseToken, nowMs);
            gate.maybePause("markPreparingSend", "after");
            if (rec != null) rec.log("HOOK markPreparingSend exit result=" + result);
            return result;
        }

        @Override
        public int updateStateIfInStates(String mensajeUuid, String newState, Integer carrierResultCode,
                                         String errorCodigo, String errorDetalle, long nowMs, String... allowedStates) {
            gate.maybePause("updateStateIfInStates", "before");
            int rows = super.updateStateIfInStates(mensajeUuid, newState, carrierResultCode,
                    errorCodigo, errorDetalle, nowMs, allowedStates);
            gate.maybePause("updateStateIfInStates", "after");
            if (rec != null) rec.log("HOOK updateStateIfInStates exit newState=" + newState + " rows=" + rows);
            return rows;
        }

        @Override
        public boolean enqueueReport(String mensajeUuid, String leaseToken, JSONObject payload,
                                     String estadoResultado, long nowMs, long nextRetryAtMs) {
            gate.maybePause("enqueueReport", "before");
            boolean ok = super.enqueueReport(mensajeUuid, leaseToken, payload, estadoResultado, nowMs, nextRetryAtMs);
            gate.maybePause("enqueueReport", "after");
            if (rec != null) rec.log("HOOK enqueueReport exit estado=" + estadoResultado + " ok=" + ok);
            return ok;
        }
    }

    /** Reader del coordinador sobre un handle real, con pausas dirigidas en el CAS/enqueue. */
    public static class HookedReader implements GatewayDispatchCoordinator.DispatchStatusReader {
        private final GatewayLocalDb db;
        final Recorder rec;
        final PauseGate gate;

        public HookedReader(GatewayLocalDb db, Recorder r, PauseGate g) {
            this.db = db;
            this.rec = r;
            this.gate = g;
        }

        @Override
        public GatewayLocalDb.DispatchRecord findLatestDispatch() {
            return db.findLatestDispatchRecord();
        }

        @Override
        public GatewayLocalDb.DispatchRecord findDispatchByUuid(String mensajeUuid) {
            gate.maybePause("findDispatchByUuid", "before");
            GatewayLocalDb.DispatchRecord out = db.findDispatchByUuid(mensajeUuid);
            gate.maybePause("findDispatchByUuid", "after");
            if (rec != null) rec.log("HOOK-REC findDispatchByUuid state=" + (out != null ? out.state : "<null>"));
            return out;
        }

        @Override
        public List<GatewayLocalDb.OutboxRecord> findOutboxForMessage(String mensajeUuid) {
            return db.findOutboxRecordsForMessage(mensajeUuid);
        }

        @Override
        public int updateDispatchStateIfInStates(String mensajeUuid, String newState, String errorCodigo,
                                                 String errorDetalle, long nowMs, String... allowedStates) {
            gate.maybePause("updateDispatchStateIfInStates", "before");
            int rows = db.updateStateIfInStates(mensajeUuid, newState, null, errorCodigo, errorDetalle, nowMs, allowedStates);
            gate.maybePause("updateDispatchStateIfInStates", "after");
            if (rec != null) rec.log("HOOK-REC updateDispatchStateIfInStates exit newState=" + newState + " rows=" + rows);
            return rows;
        }

        @Override
        public boolean enqueueDispatchReport(String mensajeUuid, String leaseToken, JSONObject payload,
                                             String estadoResultado, long nowMs) {
            gate.maybePause("enqueueDispatchReport", "before");
            boolean ok = db.enqueueReport(mensajeUuid, leaseToken, payload, estadoResultado, nowMs, nowMs);
            gate.maybePause("enqueueDispatchReport", "after");
            if (rec != null) rec.log("HOOK-REC enqueueDispatchReport exit estado=" + estadoResultado + " ok=" + ok);
            return ok;
        }
    }

    /** Reader simple sin hooks sobre un handle real. */
    public static class PlainReader implements GatewayDispatchCoordinator.DispatchStatusReader {
        private final GatewayLocalDb db;

        public PlainReader(GatewayLocalDb db) {
            this.db = db;
        }

        @Override
        public GatewayLocalDb.DispatchRecord findLatestDispatch() {
            return db.findLatestDispatchRecord();
        }

        @Override
        public GatewayLocalDb.DispatchRecord findDispatchByUuid(String mensajeUuid) {
            return db.findDispatchByUuid(mensajeUuid);
        }

        @Override
        public List<GatewayLocalDb.OutboxRecord> findOutboxForMessage(String mensajeUuid) {
            return db.findOutboxRecordsForMessage(mensajeUuid);
        }

        @Override
        public int updateDispatchStateIfInStates(String mensajeUuid, String newState, String errorCodigo,
                                                 String errorDetalle, long nowMs, String... allowedStates) {
            return db.updateStateIfInStates(mensajeUuid, newState, null, errorCodigo, errorDetalle, nowMs, allowedStates);
        }

        @Override
        public boolean enqueueDispatchReport(String mensajeUuid, String leaseToken, JSONObject payload,
                                             String estadoResultado, long nowMs) {
            return db.enqueueReport(mensajeUuid, leaseToken, payload, estadoResultado, nowMs, nowMs);
        }
    }

    public static GatewayDispatchCoordinator newRecoveryCoordinator(Context ctx,
                                                                    GatewayDispatchCoordinator.DispatchStatusReader reader) {
        return new GatewayDispatchCoordinator(ctx, new StubConfigStore(), () -> null, reader, null,
                Collections::emptyList);
    }

    public static String lease(String uuid) {
        return "lease-" + uuid;
    }

    /** PREPARING_SEND creado en t=1000 y movido a SENT_INVOKED en updatedMs; correlacion PENDING_SENT. */
    public static void seedSentInvoked(GatewayLocalDb db, String uuid, long updatedMs) {
        org.junit.Assert.assertTrue(db.markPreparingSend(uuid, 7, 13, lease(uuid), 1000L));
        org.junit.Assert.assertEquals(1, db.updateState(uuid, "SENT_INVOKED", null, null, null, updatedMs));
        org.junit.Assert.assertTrue(db.createCorrelation("corr-" + uuid, uuid, 0, 1, lease(uuid), 13, updatedMs + 100L));
    }

    /** Solo PREPARING_SEND con updated_at = updatedMs (para bordes D1/E8). */
    public static void seedPreparing(GatewayLocalDb db, String uuid, long updatedMs) {
        org.junit.Assert.assertTrue(db.markPreparingSend(uuid, 7, 13, lease(uuid), updatedMs));
    }

    public static List<String> outboxKeys(GatewayLocalDb target, String uuid) {
        List<String> keys = new ArrayList<>();
        String sql = "SELECT event_key FROM " + GatewayLocalDb.TABLE_REPORT_OUTBOX
                + " WHERE mensaje_uuid = ? ORDER BY id ASC";
        try (Cursor c = target.getReadableDatabase().rawQuery(sql, new String[]{uuid})) {
            while (c.moveToNext()) keys.add(c.getString(0));
        }
        return keys;
    }

    public static int outboxCountByKey(GatewayLocalDb target, String eventKey) {
        String sql = "SELECT COUNT(*) FROM " + GatewayLocalDb.TABLE_REPORT_OUTBOX + " WHERE event_key = ?";
        try (Cursor c = target.getReadableDatabase().rawQuery(sql, new String[]{eventKey})) {
            return c.moveToFirst() ? c.getInt(0) : -1;
        }
    }

    public static void closeQuietly(GatewayLocalDb db) {
        if (db == null) return;
        try {
            db.close();
        } catch (Throwable ignored) {
        }
    }

    public static void deleteDbFiles(File f) {
        if (f == null) return;
        new File(f.getAbsolutePath()).delete();
        new File(f.getAbsolutePath() + "-wal").delete();
        new File(f.getAbsolutePath() + "-shm").delete();
        new File(f.getAbsolutePath() + "-journal").delete();
    }

    /**
     * Reintento acotado de una operacion completa ante busy transitorio de WAL:
     * modela el bucle de drenado del coordinador (RACE_LOST). Sin sleeps; solo yield.
     */
    public static GatewayDispatchCoordinator.D1RecoveryResult recoverWithRetry(
            GatewayDispatchCoordinator coordinator, String uuid, long nowMs, Recorder rec, String label) {
        GatewayDispatchCoordinator.D1RecoveryResult res = null;
        for (int attempt = 1; attempt <= 50; attempt++) {
            res = coordinator.recoverStaleDispatchIfExpired(uuid, nowMs);
            if (res != null && !"ERROR".equals(res.outcome)) {
                if (rec != null) rec.log(label + " outcome=" + res.outcome + " attempt=" + attempt);
                return res;
            }
            Thread.yield();
        }
        if (rec != null) rec.log(label + " outcome=ERROR attempts=50");
        return res;
    }

    /** Join con timeout monotono: expiracion = fallo (hilo vivo), nunca exito silencioso. */
    public static void joinOrFail(Thread t) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
        while (t.isAlive()) {
            long remainingMs = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime());
            if (remainingMs <= 0) break;
            t.join(Math.min(remainingMs, 500L));
        }
        org.junit.Assert.assertFalse("hilo timeout (sigue vivo): " + t.getName(), t.isAlive());
    }
}
