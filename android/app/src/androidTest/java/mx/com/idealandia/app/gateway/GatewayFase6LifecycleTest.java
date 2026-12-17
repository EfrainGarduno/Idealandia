package mx.com.idealandia.app.gateway;

import android.app.Activity;
import android.content.Context;

import androidx.test.core.app.ApplicationProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;

import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.lang.reflect.Field;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNotSame;
import static org.junit.Assert.assertTrue;

/**
 * Fase 6-F: ciclo de vida de recursos SQLite (propiedad OWNED/BORROWED/SHARED).
 * Bases temporales y datos sinteticos; sin SMS reales ni permisos reales.
 */
@RunWith(AndroidJUnit4.class)
public class GatewayFase6LifecycleTest {

    private Context baseContext;
    private File tempDbFile;
    private GatewayFase5Support.TempDbContext tempContext;

    private static final class TrackingDb extends GatewayLocalDb {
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

    /** OutboxStore real con pausa dirigida en findDueReports (sin sleeps). */
    private static final class PausingOutboxStore implements SequentialDispatchEngine.OutboxStore {
        private final GatewayLocalDb delegate;
        final CountDownLatch entered = new CountDownLatch(1);
        final CountDownLatch release = new CountDownLatch(1);

        PausingOutboxStore(GatewayLocalDb delegate) {
            this.delegate = delegate;
        }

        @Override
        public boolean enqueueReport(String mensajeUuid, String leaseToken, JSONObject payload,
                                     String estadoResultado, long nowMs, long nextRetryAtMs) {
            return delegate.enqueueReport(mensajeUuid, leaseToken, payload, estadoResultado, nowMs, nextRetryAtMs);
        }

        @Override
        public List<GatewayLocalDb.OutboxRecord> findDueReports(long nowMs, int limit) {
            entered.countDown();
            try {
                release.await(15, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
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
    }

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-f6-test.db");
        GatewayFase5Support.deleteDbFiles(tempDbFile);
        tempContext = new GatewayFase5Support.TempDbContext(baseContext, tempDbFile);
        GatewayDispatchCoordinator.resetInstanceForTests();
    }

    @After
    public void tearDown() {
        GatewayDispatchCoordinator.resetInstanceForTests();
        GatewayFase5Support.deleteDbFiles(tempDbFile);
    }

    // Abierto = existe un fd hacia el fichero temporal (evita reflexion sobre campos
    // privados del framework, cuyo nombre varia entre versiones de Android).
    private boolean helperIsOpen(GatewayLocalDb db) {
        return fdCountForTempDb() > 0;
    }

    private int fdCountForTempDb() {
        int count = 0;
        File fdDir = new File("/proc/self/fd");
        File[] entries = fdDir.listFiles();
        if (entries == null) return -1;
        for (File entry : entries) {
            try {
                String target = entry.getCanonicalPath();
                if (target != null && target.contains(tempDbFile.getName())) count++;
            } catch (Exception ignored) {
            }
        }
        return count;
    }

    private static Object readField(Object target, String name) throws Exception {
        Class<?> c = target.getClass();
        while (c != null) {
            try {
                Field f = c.getDeclaredField(name);
                f.setAccessible(true);
                return f.get(target);
            } catch (NoSuchFieldException e) {
                c = c.getSuperclass();
            }
        }
        throw new NoSuchFieldException(name);
    }

    private GatewayLocalDb ownedDbOf(GatewayDispatchCoordinator coordinator) throws Exception {
        return (GatewayLocalDb) readField(coordinator, "ownedLocalDb");
    }

    /** evaluateD2Block devuelve un tipo privado: se lee por reflexion (blocked/reason). */
    private static Object evaluateD2(GatewayDispatchCoordinator coordinator, String uuid, long nowMs) throws Exception {
        java.lang.reflect.Method m = GatewayDispatchCoordinator.class.getDeclaredMethod(
                "evaluateD2Block", String.class, long.class);
        m.setAccessible(true);
        return m.invoke(coordinator, uuid, nowMs);
    }

    private static boolean d2Blocked(Object evaluation) throws Exception {
        return (Boolean) readField(evaluation, "blocked");
    }

    private static String d2Reason(Object evaluation) throws Exception {
        return (String) readField(evaluation, "reason");
    }

    // F6-T1: instancia OWNED del transporte (ctor 1-arg) se cierra con close(), idempotente.
    @Test
    public void f6t1_ownedTransportDb_closedByTransportClose() throws Exception {
        AndroidSmsTransport transport = new AndroidSmsTransport(tempContext);
        GatewayLocalDb owned = (GatewayLocalDb) readField(transport, "ownedCorrelationDb");
        assertNotNull(owned);
        assertTrue(owned.createCorrelation("corr-f6t1", "uuid-f6t1", 0, 1, GatewayFase5Support.lease("uuid-f6t1"), 13, 1000L));
        assertTrue("la BD propia debe estar abierta tras el primer uso", helperIsOpen(owned));

        transport.close();
        assertFalse("close() debe cerrar la conexion de la instancia propia", helperIsOpen(owned));

        transport.close(); // segunda llamada: sin error ni reapertura
        assertFalse(helperIsOpen(owned));
    }

    // F6-T2: instancia BORROWED inyectada nunca es cerrada por el consumidor.
    @Test
    public void f6t2_borrowedDb_neverClosedByTransport() {
        TrackingDb db = new TrackingDb(tempContext);
        try {
            AndroidSmsTransport transport = new AndroidSmsTransport(tempContext, db);
            transport.close();
            assertEquals("el transporte no debe cerrar la instancia prestada", 0, db.closeCount.get());
            assertTrue("la instancia prestada sigue usable tras transport.close()",
                    db.createCorrelation("corr-f6t2", "uuid-f6t2", 0, 1, GatewayFase5Support.lease("uuid-f6t2"), 13, 1000L));
            assertEquals(0, db.closeCount.get());
        } finally {
            GatewayFase5Support.closeQuietly(db);
        }
        assertEquals(1, db.closeCount.get());
    }

    // F6-T3: detener un consumidor (stop del loop) no cierra la BD SHARED; solo el propietario.
    @Test
    public void f6t3_sharedDb_stopLoopDoesNotClose_ownerCloseDoes() throws Exception {
        GatewayDispatchCoordinator coordinator = GatewayDispatchCoordinator.getInstance(tempContext);
        try {
            GatewayLocalDb owned = ownedDbOf(coordinator);
            assertNotNull(owned);
            assertNotNull(coordinator.ensureDispatchEngine());
            int flushed = coordinator.flushOutboxOnly();
            assertTrue("flush sin pendientes no debe ser error de lectura", flushed >= 0);
            assertTrue(helperIsOpen(owned));

            coordinator.stopAutonomousLoopInstance();
            assertTrue("detener el loop NO debe cerrar la BD compartida", helperIsOpen(owned));
            assertEquals(0, coordinator.flushOutboxOnly());

            assertTrue(coordinator.close());
            assertFalse("close() del propietario si cierra la compartida", helperIsOpen(owned));
        } finally {
            coordinator.close();
        }
    }

    // F6-T4: cierre idempotente (coordinador y transporte) sin corrupcion.
    @Test
    public void f6t4_closeIdempotent() throws Exception {
        GatewayDispatchCoordinator coordinator = GatewayDispatchCoordinator.getInstance(tempContext);
        GatewayLocalDb owned = ownedDbOf(coordinator);
        coordinator.ensureDispatchEngine();
        assertEquals(0, coordinator.flushOutboxOnly());
        assertTrue(helperIsOpen(owned));

        assertTrue(coordinator.close());
        assertTrue("segundo close() debe ser no-op exitoso", coordinator.close());
        assertTrue(coordinator.close());
        assertFalse(helperIsOpen(owned));

        // La instancia vieja rechaza en seguro, sin tocar la BD cerrada.
        assertEquals(SequentialDispatchEngine.FLUSH_OUTBOX_READ_ERROR, coordinator.flushOutboxOnly());
        assertEquals("ERROR", coordinator.recoverStaleDispatchIfExpired("uuid-f6t4", 1000L).outcome);
        assertEquals("COORDINATOR_CLOSED", coordinator.runManualCycle().code);
        assertEquals("COORDINATOR_CLOSED", coordinator.sendHeartbeatOnce().code);
    }

    // F6-T5: tras cierre completo, getInstance crea una instancia nueva sobre los datos persistidos.
    @Test
    public void f6t5_reinitializationAfterClose() throws Exception {
        String uuid = "uuid-f6t5";
        GatewayLocalDb seed = new GatewayLocalDb(tempContext);
        try {
            GatewayFase5Support.seedSentInvoked(seed, uuid, 1100L);
        } finally {
            seed.close();
        }

        GatewayDispatchCoordinator first = GatewayDispatchCoordinator.getInstance(tempContext);
        assertEquals(0, first.flushOutboxOnly());
        assertTrue(first.close());
        GatewayDispatchCoordinator.resetInstanceForTests();

        GatewayDispatchCoordinator second = GatewayDispatchCoordinator.getInstance(tempContext);
        try {
            assertNotSame(first, second);
            GatewayLocalDb owned2 = ownedDbOf(second);
            assertNotNull(owned2);
            assertNotSame(ownedDbOf(first), owned2);
            assertEquals(0, second.flushOutboxOnly());
            GatewayLocalDb.DispatchRecord d = owned2.findDispatchRecord(uuid);
            assertNotNull("los datos persistidos sobreviven al cierre/reapertura", d);
            assertEquals("SENT_INVOKED", d.state);
            assertEquals(1, owned2.findCallbacksForMessage(uuid).size());
        } finally {
            assertTrue(second.close());
        }
    }

    // F6-T6: el cierre espera a una operacion activa (flush pausado) y no cierra antes.
    @Test
    public void f6t6_closeWaitsForInFlightOperation() throws Exception {
        TrackingDb db = new TrackingDb(tempContext);
        PausingOutboxStore pausing = new PausingOutboxStore(db);
        SequentialDispatchEngine engine = new SequentialDispatchEngine(
                new GatewayFase5Support.CredConfigStore(), null, db, pausing,
                Collections::emptyList, (subId, dest, body) -> { });
        GatewayDispatchCoordinator coordinator = new GatewayDispatchCoordinator(
                tempContext, new GatewayFase5Support.CredConfigStore(), () -> engine,
                new GatewayFase5Support.PlainReader(db), null, Collections::emptyList);
        AtomicReference<Integer> flushResult = new AtomicReference<>();
        AtomicReference<Boolean> closeResult = new AtomicReference<>();
        Thread flushThread = new Thread(() -> flushResult.set(coordinator.flushOutboxOnly()), "F6T6-FLUSH");
        Thread closeThread = new Thread(() -> closeResult.set(coordinator.close()), "F6T6-CLOSE");
        try {
            flushThread.start();
            assertTrue("flush no llego a findDueReports", pausing.entered.await(10, TimeUnit.SECONDS));
            closeThread.start();
            closeThread.join(800L);
            assertTrue("close() no debe completarse mientras hay una operacion activa", closeThread.isAlive());
            assertEquals("la BD no debe cerrarse durante la operacion", 0, db.closeCount.get());

            pausing.release.countDown();
            GatewayFase5Support.joinOrFail(flushThread);
            GatewayFase5Support.joinOrFail(closeThread);
            assertEquals(Integer.valueOf(0), flushResult.get());
            assertEquals(Boolean.TRUE, closeResult.get());
            assertEquals(SequentialDispatchEngine.FLUSH_OUTBOX_READ_ERROR, coordinator.flushOutboxOnly());
        } finally {
            pausing.release.countDown();
            flushThread.join(10000);
            closeThread.join(10000);
            GatewayFase5Support.closeQuietly(db);
        }
    }

    // F6-T7: correlacion de callback pendiente sobrevive a cierre/reapertura y se resuelve.
    @Test
    public void f6t7_pendingCallbackSurvivesLifecycle() {
        String uuid = "uuid-f6t7";
        GatewayLocalDb h1 = new GatewayLocalDb(tempContext);
        GatewayFase5Support.seedSentInvoked(h1, uuid, 1100L);
        AndroidSmsTransport transport = new AndroidSmsTransport(tempContext);
        try {
            GatewayLocalDb.CallbackRecord before = h1.findCallbacksForMessage(uuid).get(0);
            assertEquals("PENDING_SENT", before.state);
        } finally {
            transport.close();
            h1.close();
        }

        GatewayLocalDb h2 = new GatewayLocalDb(tempContext);
        try {
            SmsCallbackHandler.HandlerResult r = SmsCallbackHandler.handle(
                    tempContext, "SENT", "corr-" + uuid, 0, Activity.RESULT_OK, 5000L, h2);
            assertEquals("SENT_OK", r.code);
        } finally {
            h2.close();
        }

        GatewayLocalDb h3 = new GatewayLocalDb(tempContext);
        try {
            assertEquals("SENT_OK", h3.findDispatchRecord(uuid).state);
            assertEquals("SENT_OK", h3.findCallbacksForMessage(uuid).get(0).state);
            assertEquals(Collections.singletonList(uuid + ":ENVIADO"), GatewayFase5Support.outboxKeys(h3, uuid));
        } finally {
            h3.close();
        }
    }

    // F6-T8: filas Outbox en PENDING/SENT/DEAD conservan estado e intentos tras reabrir.
    @Test
    public void f6t8_outboxStatesSurviveReopen() throws Exception {
        TrackingDb db = new TrackingDb(tempContext);
        long now = 10000L;
        try {
            assertTrue(db.enqueueReport("uuid-f6t8a", "lease-a", new JSONObject().put("estado", "ENVIADO"), "ENVIADO", now, now));
            assertTrue(db.enqueueReport("uuid-f6t8b", "lease-b", new JSONObject().put("estado", "ENTREGADO"), "ENTREGADO", now, now));
            assertTrue(db.enqueueReport("uuid-f6t8c", "lease-c", new JSONObject().put("estado", "UNCERTAIN_DISPATCH"), "UNCERTAIN_DISPATCH", now, now));
            long idA = db.findOutboxRecordsForMessage("uuid-f6t8a").get(0).id;
            long idB = db.findOutboxRecordsForMessage("uuid-f6t8b").get(0).id;
            long idC = db.findOutboxRecordsForMessage("uuid-f6t8c").get(0).id;
            assertTrue(db.markReportSent(idA, now + 1));
            assertTrue(db.markReportRetry(idB, 3, now + 5000, "HTTP_500", now + 2));
            assertTrue(db.markReportDead(idC, "SMS_NOT_ASSIGNED_TO_DEVICE", now + 3));
        } finally {
            db.close();
        }

        GatewayLocalDb reopened = new GatewayLocalDb(tempContext);
        try {
            GatewayLocalDb.OutboxRecord a = reopened.findOutboxRecordsForMessage("uuid-f6t8a").get(0);
            GatewayLocalDb.OutboxRecord b = reopened.findOutboxRecordsForMessage("uuid-f6t8b").get(0);
            GatewayLocalDb.OutboxRecord c = reopened.findOutboxRecordsForMessage("uuid-f6t8c").get(0);
            assertEquals("SENT", a.state);
            assertEquals("PENDING", b.state);
            assertEquals(3, b.attempts);
            assertEquals("DEAD", c.state);
            assertEquals(1, reopened.findOutboxRecordsForMessage("uuid-f6t8a").size());
            assertEquals(1, reopened.findOutboxRecordsForMessage("uuid-f6t8b").size());
            assertEquals(1, reopened.findOutboxRecordsForMessage("uuid-f6t8c").size());
        } finally {
            reopened.close();
        }
    }

    // F6-T9: recuperacion D1 y bloqueo D2 funcionan tras reinicializar el coordinador.
    @Test
    public void f6t9_d1d2AfterReinitialization() throws Exception {
        String uuid = "uuid-f6t9";
        GatewayLocalDb h1 = new GatewayLocalDb(tempContext);
        GatewayFase5Support.seedSentInvoked(h1, uuid, 1100L);
        h1.close();

        GatewayLocalDb h2 = new GatewayLocalDb(tempContext);
        GatewayDispatchCoordinator first = GatewayFase5Support.newRecoveryCoordinator(
                tempContext, new GatewayFase5Support.PlainReader(h2));
        try {
            GatewayDispatchCoordinator.D1RecoveryResult rr =
                    GatewayFase5Support.recoverWithRetry(first, uuid, 200000L, null, null);
            assertEquals("RECOVERED", rr.outcome);
            Object evaluation = evaluateD2(first, uuid, 200000L);
            assertTrue(d2Blocked(evaluation));
            assertTrue("D2 debe bloquear por Outbox pendiente sin drenar: " + d2Reason(evaluation),
                    d2Reason(evaluation).startsWith("D2_OUTBOX_PENDING"));
        } finally {
            assertTrue(first.close());
        }

        GatewayDispatchCoordinator second = GatewayFase5Support.newRecoveryCoordinator(
                tempContext, new GatewayFase5Support.PlainReader(h2));
        try {
            GatewayDispatchCoordinator.D1RecoveryResult again =
                    GatewayFase5Support.recoverWithRetry(second, uuid, 201000L, null, null);
            assertEquals("ALREADY_TERMINAL", again.outcome);
            assertFalse(again.transitioned);
            Object evaluation2 = evaluateD2(second, uuid, 201000L);
            assertTrue(d2Blocked(evaluation2));
            assertEquals("UNCERTAIN_DISPATCH", h2.findDispatchRecord(uuid).state);
            assertEquals(1, GatewayFase5Support.outboxCountByKey(h2, uuid + ":UNCERTAIN_DISPATCH"));
        } finally {
            second.close();
            h2.close();
        }
    }

    // F6-T10: tras el ciclo de vida, sin duplicados ni retransmision de inciertos.
    @Test
    public void f6t10_noDuplicateOrRetransmitAfterLifecycle() {
        String uuid = "uuid-f6t10";
        GatewayLocalDb h1 = new GatewayLocalDb(tempContext);
        GatewayFase5Support.seedSentInvoked(h1, uuid, 1100L);
        GatewayDispatchCoordinator coordinator = GatewayFase5Support.newRecoveryCoordinator(
                tempContext, new GatewayFase5Support.PlainReader(h1));
        try {
            GatewayDispatchCoordinator.D1RecoveryResult rr =
                    GatewayFase5Support.recoverWithRetry(coordinator, uuid, 200000L, null, null);
            assertEquals("RECOVERED", rr.outcome);
        } finally {
            coordinator.close();
            h1.close();
        }

        GatewayLocalDb h2 = new GatewayLocalDb(tempContext);
        try {
            assertFalse("un despacho recuperado no puede re-marcarse (sin duplicar)",
                    h2.markPreparingSend(uuid, 7, 13, "lease-nuevo", 300000L));
            SmsCallbackHandler.HandlerResult late = SmsCallbackHandler.handle(
                    tempContext, "SENT", "corr-" + uuid, 0, Activity.RESULT_OK, 301000L, h2);
            assertEquals("ALREADY_RESOLVED", late.code);
            assertEquals("UNCERTAIN_DISPATCH", h2.findDispatchRecord(uuid).state);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"),
                    GatewayFase5Support.outboxKeys(h2, uuid));
            assertEquals(0, GatewayFase5Support.outboxCountByKey(h2, uuid + ":ENVIADO"));
        } finally {
            h2.close();
        }
    }
}
