package mx.com.idealandia.app.gateway;

import android.content.Context;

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
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

/**
 * Fase 5-B (E5): recuperaciones concurrentes del mismo despacho.
 * Handles independientes por hilo, CAS real de GatewayLocalDb, hooks solo test-side.
 */
@RunWith(AndroidJUnit4.class)
public class GatewayFase5E5Test {

    private Context baseContext;
    private File tempDbFile;
    private GatewayFase5Support.TempDbContext tempContext;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-f5e5-test.db");
        GatewayFase5Support.deleteDbFiles(tempDbFile);
        tempContext = new GatewayFase5Support.TempDbContext(baseContext, tempDbFile);
    }

    @After
    public void tearDown() {
        GatewayFase5Support.deleteDbFiles(tempDbFile);
    }

    private void assertUncertainPersisted(String uuid, GatewayFase5Support.Recorder rec) {
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            GatewayLocalDb.DispatchRecord d = hAfter.findDispatchRecord(uuid);
            assertNotNull(d);
            assertEquals("UNCERTAIN_DISPATCH", d.state);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"),
                    GatewayFase5Support.outboxKeys(hAfter, uuid));
            assertEquals(1, GatewayFase5Support.outboxCountByKey(hAfter, uuid + ":UNCERTAIN_DISPATCH"));
            assertEquals(0, GatewayFase5Support.outboxCountByKey(hAfter, uuid + ":ENVIADO"));
            if (rec != null) rec.log("REOPEN ok state=UNCERTAIN_DISPATCH outboxN=1");
        } finally {
            hAfter.close();
        }
    }

    @Test
    public void e5a_directedTwoRecoveries_oneWinner() throws Exception {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F5E5A");
        String uuid = "uuid-f5e5a-1";
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        GatewayLocalDb hA = new GatewayLocalDb(tempContext);
        GatewayLocalDb hB = new GatewayLocalDb(tempContext);
        Thread threadA = null;
        try {
            GatewayFase5Support.seedSentInvoked(hMain, uuid, 1100L);
            GatewayFase5Support.PauseGate gateA = new GatewayFase5Support.PauseGate();
            gateA.arm("E5A-REC", "updateDispatchStateIfInStates", "before", rec);
            GatewayDispatchCoordinator coordinatorA = GatewayFase5Support.newRecoveryCoordinator(
                    tempContext, new GatewayFase5Support.HookedReader(hA, rec, gateA));
            GatewayDispatchCoordinator coordinatorB = GatewayFase5Support.newRecoveryCoordinator(
                    tempContext, new GatewayFase5Support.PlainReader(hB));

            AtomicReference<GatewayDispatchCoordinator.D1RecoveryResult> resA = new AtomicReference<>();
            AtomicReference<Throwable> errA = new AtomicReference<>();
            threadA = new Thread(() -> {
                try {
                    resA.set(GatewayFase5Support.recoverWithRetry(coordinatorA, uuid, 200000L, rec, "E5A-A"));
                } catch (Throwable th) {
                    errA.set(th);
                }
            }, "E5A-REC");
            threadA.start();
            assertTrue("E5a A no llego a la pausa del CAS en 15s", gateA.awaitPaused());
            rec.log("E5A A paused-before-CAS dispatch=" + hMain.findDispatchRecord(uuid).state);

            GatewayDispatchCoordinator.D1RecoveryResult resB =
                    GatewayFase5Support.recoverWithRetry(coordinatorB, uuid, 200000L, rec, "E5A-B");
            rec.log("E5A B outcome=" + resB.outcome + " transitioned=" + resB.transitioned
                    + " enqueued=" + resB.reportEnqueued);
            assertEquals("RECOVERED", resB.outcome);
            assertTrue(resB.transitioned);

            gateA.releaseAll();
            GatewayFase5Support.joinOrFail(threadA);
            assertEquals("E5a A lanzo: " + errA.get(), null, errA.get());
            assertNotNull(resA.get());
            rec.log("E5A A outcome=" + resA.get().outcome + " transitioned=" + resA.get().transitioned);
            assertFalse(resA.get().transitioned);
            assertTrue("A debe reconocer terminal o race lost: " + resA.get().outcome,
                    "ALREADY_TERMINAL".equals(resA.get().outcome) || "RACE_LOST".equals(resA.get().outcome));
            assertEquals("UNCERTAIN_DISPATCH", hMain.findDispatchRecord(uuid).state);
            assertEquals(1, GatewayFase5Support.outboxCountByKey(hMain, uuid + ":UNCERTAIN_DISPATCH"));
            rec.log("E5E5A EVENTS " + rec.joined());
        } finally {
            if (threadA != null) threadA.join(10000);
            GatewayFase5Support.closeQuietly(hA);
            GatewayFase5Support.closeQuietly(hB);
            GatewayFase5Support.closeQuietly(hMain);
        }
        assertUncertainPersisted(uuid, rec);
    }

    @Test
    public void e5b_directedThreeRecoveries_oneWinner() throws Exception {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F5E5B");
        String uuid = "uuid-f5e5b-1";
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        GatewayLocalDb hA = new GatewayLocalDb(tempContext);
        GatewayLocalDb hB = new GatewayLocalDb(tempContext);
        GatewayLocalDb hC = new GatewayLocalDb(tempContext);
        Thread threadA = null;
        try {
            GatewayFase5Support.seedSentInvoked(hMain, uuid, 1100L);
            GatewayFase5Support.PauseGate gateA = new GatewayFase5Support.PauseGate();
            gateA.arm("E5B-REC", "updateDispatchStateIfInStates", "before", rec);
            GatewayDispatchCoordinator coordinatorA = GatewayFase5Support.newRecoveryCoordinator(
                    tempContext, new GatewayFase5Support.HookedReader(hA, rec, gateA));
            GatewayDispatchCoordinator coordinatorB = GatewayFase5Support.newRecoveryCoordinator(
                    tempContext, new GatewayFase5Support.PlainReader(hB));
            GatewayDispatchCoordinator coordinatorC = GatewayFase5Support.newRecoveryCoordinator(
                    tempContext, new GatewayFase5Support.PlainReader(hC));

            AtomicReference<GatewayDispatchCoordinator.D1RecoveryResult> resA = new AtomicReference<>();
            AtomicReference<Throwable> errA = new AtomicReference<>();
            threadA = new Thread(() -> {
                try {
                    resA.set(GatewayFase5Support.recoverWithRetry(coordinatorA, uuid, 200000L, rec, "E5B-A"));
                } catch (Throwable th) {
                    errA.set(th);
                }
            }, "E5B-REC");
            threadA.start();
            assertTrue("E5b A no llego a la pausa del CAS en 15s", gateA.awaitPaused());

            GatewayDispatchCoordinator.D1RecoveryResult resB =
                    GatewayFase5Support.recoverWithRetry(coordinatorB, uuid, 200000L, rec, "E5B-B");
            assertEquals("RECOVERED", resB.outcome);
            assertTrue(resB.transitioned);

            // C llega con el despacho ya terminal: reconoce ALREADY_TERMINAL sin transicionar.
            GatewayDispatchCoordinator.D1RecoveryResult resC =
                    GatewayFase5Support.recoverWithRetry(coordinatorC, uuid, 200000L, rec, "E5B-C");
            rec.log("E5B C outcome=" + resC.outcome + " transitioned=" + resC.transitioned);
            assertEquals("ALREADY_TERMINAL", resC.outcome);
            assertFalse(resC.transitioned);

            gateA.releaseAll();
            GatewayFase5Support.joinOrFail(threadA);
            assertEquals("E5b A lanzo: " + errA.get(), null, errA.get());
            assertNotNull(resA.get());
            rec.log("E5B A outcome=" + resA.get().outcome + " transitioned=" + resA.get().transitioned);
            assertFalse(resA.get().transitioned);
            assertTrue("A debe reconocer terminal o race lost: " + resA.get().outcome,
                    "ALREADY_TERMINAL".equals(resA.get().outcome) || "RACE_LOST".equals(resA.get().outcome));

            int recoveredCount = 0;
            for (GatewayDispatchCoordinator.D1RecoveryResult r :
                    new GatewayDispatchCoordinator.D1RecoveryResult[]{resA.get(), resB, resC}) {
                if ("RECOVERED".equals(r.outcome)) recoveredCount++;
            }
            assertEquals(1, recoveredCount);
            assertEquals("UNCERTAIN_DISPATCH", hMain.findDispatchRecord(uuid).state);
            assertEquals(1, GatewayFase5Support.outboxCountByKey(hMain, uuid + ":UNCERTAIN_DISPATCH"));
            rec.log("E5E5B EVENTS " + rec.joined());
        } finally {
            if (threadA != null) threadA.join(10000);
            GatewayFase5Support.closeQuietly(hA);
            GatewayFase5Support.closeQuietly(hB);
            GatewayFase5Support.closeQuietly(hC);
            GatewayFase5Support.closeQuietly(hMain);
        }
        assertUncertainPersisted(uuid, rec);
    }

    @Test
    public void e5c_freeBarrierThreeRecoveries_oneWinner() throws Exception {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F5E5C");
        String uuid = "uuid-f5e5c-1";
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        List<GatewayLocalDb> helpers = new ArrayList<>();
        List<Thread> threads = new ArrayList<>();
        List<AtomicReference<GatewayDispatchCoordinator.D1RecoveryResult>> outcomes = new ArrayList<>();
        List<AtomicReference<Throwable>> errors = new ArrayList<>();
        try {
            GatewayFase5Support.seedSentInvoked(hMain, uuid, 1100L);
            CyclicBarrier barrier = new CyclicBarrier(3);
            for (int i = 0; i < 3; i++) {
                final int idx = i;
                GatewayLocalDb helper = new GatewayLocalDb(tempContext);
                helpers.add(helper);
                GatewayDispatchCoordinator coordinator = GatewayFase5Support.newRecoveryCoordinator(
                        tempContext, new GatewayFase5Support.PlainReader(helper));
                AtomicReference<GatewayDispatchCoordinator.D1RecoveryResult> outRef = new AtomicReference<>();
                AtomicReference<Throwable> errRef = new AtomicReference<>();
                outcomes.add(outRef);
                errors.add(errRef);
                Thread t = new Thread(() -> {
                    try {
                        barrier.await(10, TimeUnit.SECONDS);
                        outRef.set(GatewayFase5Support.recoverWithRetry(coordinator, uuid, 200000L, rec, "E5C-" + idx));
                    } catch (Throwable th) {
                        errRef.set(th);
                    }
                }, "E5C-" + idx);
                threads.add(t);
                t.start();
            }
            for (Thread t : threads) GatewayFase5Support.joinOrFail(t);
            for (int i = 0; i < 3; i++) {
                assertEquals("E5c contendiente " + i + " lanzo: " + errors.get(i).get(), null, errors.get(i).get());
                assertNotNull(outcomes.get(i).get());
                rec.log("E5C-" + i + " outcome=" + outcomes.get(i).get().outcome
                        + " transitioned=" + outcomes.get(i).get().transitioned);
            }
            int recovered = 0;
            int transitioned = 0;
            for (AtomicReference<GatewayDispatchCoordinator.D1RecoveryResult> o : outcomes) {
                if ("RECOVERED".equals(o.get().outcome)) recovered++;
                if (o.get().transitioned) transitioned++;
                assertTrue("perdedor debe ser ALREADY_TERMINAL/RACE_LOST: " + o.get().outcome,
                        "RECOVERED".equals(o.get().outcome)
                                || "ALREADY_TERMINAL".equals(o.get().outcome)
                                || "RACE_LOST".equals(o.get().outcome));
            }
            assertEquals(1, recovered);
            assertEquals(1, transitioned);
            assertEquals("UNCERTAIN_DISPATCH", hMain.findDispatchRecord(uuid).state);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"),
                    GatewayFase5Support.outboxKeys(hMain, uuid));
            rec.log("E5E5C EVENTS " + rec.joined());
        } finally {
            for (Thread t : threads) t.join(10000);
            for (GatewayLocalDb h : helpers) GatewayFase5Support.closeQuietly(h);
            GatewayFase5Support.closeQuietly(hMain);
        }
        assertUncertainPersisted(uuid, rec);
    }

    @Test
    public void e5d_afterReopenConcurrentRecoveryIdempotent() throws Exception {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F5E5D");
        String uuid = "uuid-f5e5d-1";
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        try {
            GatewayFase5Support.seedSentInvoked(hMain, uuid, 1100L);
            GatewayDispatchCoordinator first = GatewayFase5Support.newRecoveryCoordinator(
                    tempContext, new GatewayFase5Support.PlainReader(hMain));
            GatewayDispatchCoordinator.D1RecoveryResult r0 =
                    GatewayFase5Support.recoverWithRetry(first, uuid, 200000L, rec, "E5D-first");
            assertEquals("RECOVERED", r0.outcome);
            assertEquals(1, GatewayFase5Support.outboxCountByKey(hMain, uuid + ":UNCERTAIN_DISPATCH"));
        } finally {
            GatewayFase5Support.closeQuietly(hMain);
        }

        // Reapertura: dos handles nuevos recuperan concurrentemente sobre el estado terminal.
        List<GatewayLocalDb> helpers = new ArrayList<>();
        List<Thread> threads = new ArrayList<>();
        List<AtomicReference<GatewayDispatchCoordinator.D1RecoveryResult>> outcomes = new ArrayList<>();
        List<AtomicReference<Throwable>> errors = new ArrayList<>();
        CyclicBarrier barrier = new CyclicBarrier(2);
        for (int i = 0; i < 2; i++) {
            final int idx = i;
            GatewayLocalDb helper = new GatewayLocalDb(tempContext);
            helpers.add(helper);
            GatewayDispatchCoordinator coordinator = GatewayFase5Support.newRecoveryCoordinator(
                    tempContext, new GatewayFase5Support.PlainReader(helper));
            AtomicReference<GatewayDispatchCoordinator.D1RecoveryResult> outRef = new AtomicReference<>();
            AtomicReference<Throwable> errRef = new AtomicReference<>();
            outcomes.add(outRef);
            errors.add(errRef);
            Thread t = new Thread(() -> {
                try {
                    barrier.await(10, TimeUnit.SECONDS);
                    outRef.set(GatewayFase5Support.recoverWithRetry(coordinator, uuid, 210000L, rec, "E5D-" + idx));
                } catch (Throwable th) {
                    errRef.set(th);
                }
            }, "E5D-" + idx);
            threads.add(t);
            t.start();
        }
        for (Thread t : threads) GatewayFase5Support.joinOrFail(t);
        for (int i = 0; i < 2; i++) {
            assertEquals("E5d contendiente " + i + " lanzo: " + errors.get(i).get(), null, errors.get(i).get());
            assertNotNull(outcomes.get(i).get());
            assertEquals("ALREADY_TERMINAL", outcomes.get(i).get().outcome);
            assertFalse(outcomes.get(i).get().transitioned);
            rec.log("E5D-" + i + " outcome=ALREADY_TERMINAL transitioned=false");
        }
        for (GatewayLocalDb h : helpers) GatewayFase5Support.closeQuietly(h);
        assertUncertainPersisted(uuid, rec);
        rec.log("E5E5D EVENTS " + rec.joined());
    }
}
