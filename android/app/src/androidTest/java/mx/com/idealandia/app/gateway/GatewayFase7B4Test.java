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
import java.util.Arrays;
import java.util.Collections;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

@RunWith(AndroidJUnit4.class)
public class GatewayFase7B4Test {

    private Context baseContext;
    private File tempDbFile;
    private GatewayFase5Support.TempDbContext tempContext;

    static class PausingListener implements GatewayConcurrencyHooks.Listener {
        final String point;
        final String threadName;
        final CountDownLatch paused = new CountDownLatch(1);
        final CountDownLatch release = new CountDownLatch(1);
        final AtomicBoolean fired = new AtomicBoolean(false);
        final AtomicInteger afterCount = new AtomicInteger();
        final AtomicInteger casCount = new AtomicInteger();
        final AtomicInteger enqCount = new AtomicInteger();

        PausingListener(String point, String threadName) {
            this.point = point;
            this.threadName = threadName;
        }

        private void maybePause(String p) {
            if (p.equals(point)
                    && Thread.currentThread().getName().equals(threadName)
                    && fired.compareAndSet(false, true)) {
                paused.countDown();
                try {
                    release.await(15, TimeUnit.SECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
        }

        @Override
        public void afterRecordCallback() {
            afterCount.incrementAndGet();
            maybePause("afterRecordCallback");
        }

        @Override
        public void beforeStateCas() {
            casCount.incrementAndGet();
            maybePause("beforeStateCas");
        }

        @Override
        public void beforeEnqueueInsert() {
            enqCount.incrementAndGet();
            maybePause("beforeEnqueueInsert");
        }

        boolean awaitPaused() throws InterruptedException {
            return paused.await(10, TimeUnit.SECONDS);
        }

        void release() {
            release.countDown();
        }
    }

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-f7b4-test.db");
        GatewayFase5Support.deleteDbFiles(tempDbFile);
        tempContext = new GatewayFase5Support.TempDbContext(baseContext, tempDbFile);
        GatewayConcurrencyHooks.setListener(null);
    }

    @After
    public void tearDown() {
        GatewayConcurrencyHooks.setListener(null);
        GatewayFase5Support.deleteDbFiles(tempDbFile);
    }

    private SmsCallbackHandler.HandlerResult deliver(String kind, String uuid, GatewayLocalDb db, long nowMs) {
        return SmsCallbackHandler.handle(tempContext, kind, "corr-" + uuid, 0, Activity.RESULT_OK, nowMs, db);
    }

    @Test
    public void b4_e9c_sentPausedAfterRecord_recoveryWins() throws Exception {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F7B4E9C");
        String uuid = "uuid-f7b4e9c-1";
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        GatewayLocalDb hCb = new GatewayLocalDb(tempContext);
        GatewayLocalDb hRec = new GatewayLocalDb(tempContext);
        PausingListener listener = new PausingListener("afterRecordCallback", "F7-CB");
        AtomicReference<SmsCallbackHandler.HandlerResult> cbRef = new AtomicReference<>();
        AtomicReference<Throwable> errRef = new AtomicReference<>();
        Thread cbThread = new Thread(() -> {
            try {
                cbRef.set(deliver("SENT", uuid, hCb, 5000L));
            } catch (Throwable th) {
                errRef.set(th);
            }
        }, "F7-CB");
        try {
            GatewayFase5Support.seedSentInvoked(hMain, uuid, 1100L);
            GatewayConcurrencyHooks.setListener(listener);
            cbThread.start();
            assertTrue("callback no llego al hook B4", listener.awaitPaused());
            GatewayLocalDb.CallbackRecord corr = hMain.findCallbacksForMessage(uuid).get(0);
            rec.log("E9C paused corr=" + corr.state
                    + " dispatch=" + hMain.findDispatchRecord(uuid).state);
            assertEquals("SENT_OK", corr.state);
            assertEquals("SENT_INVOKED", hMain.findDispatchRecord(uuid).state);

            GatewayDispatchCoordinator coordinator = GatewayFase5Support.newRecoveryCoordinator(
                    tempContext, new GatewayFase5Support.PlainReader(hRec));
            GatewayDispatchCoordinator.D1RecoveryResult rr =
                    GatewayFase5Support.recoverWithRetry(coordinator, uuid, 200000L, rec, "F7E9C-REC");
            rec.log("E9C recovery outcome=" + rr.outcome + " transitioned=" + rr.transitioned);
            assertEquals("RECOVERED", rr.outcome);
            assertTrue(rr.transitioned);
            assertEquals("UNCERTAIN_DISPATCH", hMain.findDispatchRecord(uuid).state);
        } finally {
            listener.release();
            GatewayFase5Support.joinOrFail(cbThread);
            GatewayConcurrencyHooks.setListener(null);
        }
        rec.log("E9C callback code=" + cbRef.get().code + " enqueued=" + cbRef.get().reportEnqueued
                + " err=" + errRef.get());
        assertEquals(null, errRef.get());
        assertNotNull(cbRef.get());
        assertEquals("ALREADY_RESOLVED", cbRef.get().code);
        assertFalse(cbRef.get().reportEnqueued);
        GatewayLocalDb.CallbackRecord corr = hMain.findCallbacksForMessage(uuid).get(0);
        assertEquals("SENT_OK", corr.state);
        assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"),
                GatewayFase5Support.outboxKeys(hMain, uuid));
        GatewayFase5Support.closeQuietly(hCb);
        GatewayFase5Support.closeQuietly(hRec);
        GatewayFase5Support.closeQuietly(hMain);
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            assertEquals("UNCERTAIN_DISPATCH", hAfter.findDispatchRecord(uuid).state);
            assertEquals("SENT_OK", hAfter.findCallbacksForMessage(uuid).get(0).state);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"),
                    GatewayFase5Support.outboxKeys(hAfter, uuid));
            rec.log("E9C REOPEN ok");
        } finally {
            hAfter.close();
        }
        rec.log("EVENTS " + rec.joined());
    }

    @Test
    public void b4_e1_recoveryPausedBeforeCas_callbackWins() throws Exception {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F7B4E1");
        String uuid = "uuid-f7b4e1-1";
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        GatewayLocalDb hCb = new GatewayLocalDb(tempContext);
        GatewayLocalDb hRec = new GatewayLocalDb(tempContext);
        PausingListener listener = new PausingListener("beforeStateCas", "F7-REC");
        AtomicReference<GatewayDispatchCoordinator.D1RecoveryResult> recRef = new AtomicReference<>();
        AtomicReference<Throwable> errRef = new AtomicReference<>();
        GatewayDispatchCoordinator coordinator = GatewayFase5Support.newRecoveryCoordinator(
                tempContext, new GatewayFase5Support.PlainReader(hRec));
        Thread recThread = new Thread(() -> {
            try {
                recRef.set(coordinator.recoverStaleDispatchIfExpired(uuid, 200000L));
            } catch (Throwable th) {
                errRef.set(th);
            }
        }, "F7-REC");
        SmsCallbackHandler.HandlerResult cbResult;
        try {
            GatewayFase5Support.seedSentInvoked(hMain, uuid, 1100L);
            GatewayConcurrencyHooks.setListener(listener);
            recThread.start();
            assertTrue("recuperacion no llego al hook B4", listener.awaitPaused());
            rec.log("E1 paused dispatch=" + hMain.findDispatchRecord(uuid).state);
            assertEquals("SENT_INVOKED", hMain.findDispatchRecord(uuid).state);
            cbResult = deliver("SENT", uuid, hCb, 201000L);
            rec.log("E1 callback code=" + cbResult.code);
            assertEquals("SENT_OK", cbResult.code);
            assertEquals("SENT_OK", hMain.findDispatchRecord(uuid).state);
        } finally {
            listener.release();
            GatewayFase5Support.joinOrFail(recThread);
            GatewayConcurrencyHooks.setListener(null);
        }
        rec.log("E1 recovery outcome=" + recRef.get().outcome
                + " transitioned=" + recRef.get().transitioned + " err=" + errRef.get());
        assertEquals(null, errRef.get());
        assertNotNull(recRef.get());
        assertEquals("ALREADY_TERMINAL", recRef.get().outcome);
        assertFalse(recRef.get().transitioned);
        assertEquals(Collections.singletonList(uuid + ":ENVIADO"),
                GatewayFase5Support.outboxKeys(hMain, uuid));
        GatewayFase5Support.closeQuietly(hCb);
        GatewayFase5Support.closeQuietly(hRec);
        GatewayFase5Support.closeQuietly(hMain);
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            assertEquals("SENT_OK", hAfter.findDispatchRecord(uuid).state);
            assertEquals(Collections.singletonList(uuid + ":ENVIADO"),
                    GatewayFase5Support.outboxKeys(hAfter, uuid));
            rec.log("E1 REOPEN ok");
        } finally {
            hAfter.close();
        }
        rec.log("EVENTS " + rec.joined());
    }

    @Test
    public void b4_e6_checkInsertWindow_directed() throws Exception {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F7B4E6");
        String uuid = "uuid-f7b4e6-1";
        GatewayLocalDb hA = new GatewayLocalDb(tempContext);
        GatewayLocalDb hB = new GatewayLocalDb(tempContext);
        PausingListener listener = new PausingListener("beforeEnqueueInsert", "F7-ENQ-A");
        JSONObject payload = new JSONObject();
        payload.put("estado", "UNCERTAIN_DISPATCH");
        payload.put("lease_token", "lease-" + uuid);
        AtomicReference<String> aOutcome = new AtomicReference<>("<unset>");
        Thread threadA = new Thread(() -> {
            try {
                boolean ok = hA.enqueueReport(uuid, "lease-" + uuid, payload, "UNCERTAIN_DISPATCH", 5000L, 5000L);
                aOutcome.set("RETURNED:" + ok);
            } catch (Throwable th) {
                aOutcome.set("EXCEPTION:" + th.getClass().getName());
            }
        }, "F7-ENQ-A");
        boolean bInserted = false;
        try {
            GatewayConcurrencyHooks.setListener(listener);
            threadA.start();
            assertTrue("enqueue A no llego al hook B4", listener.awaitPaused());
            JSONObject payloadB = new JSONObject();
            payloadB.put("estado", "UNCERTAIN_DISPATCH");
            payloadB.put("lease_token", "lease-" + uuid);
            bInserted = hB.enqueueReport(uuid, "lease-" + uuid, payloadB, "UNCERTAIN_DISPATCH", 6000L, 6000L);
            rec.log("E6 B insert while A paused ok=" + bInserted
                    + " rows=" + GatewayFase5Support.outboxCountByKey(hB, uuid + ":UNCERTAIN_DISPATCH"));
            assertTrue(bInserted);
        } finally {
            listener.release();
            GatewayFase5Support.joinOrFail(threadA);
            GatewayConcurrencyHooks.setListener(null);
        }
        rec.log("E6 A outcome=" + aOutcome.get());
        assertEquals("RETURNED:true", aOutcome.get());
        assertEquals(1, GatewayFase5Support.outboxCountByKey(hB, uuid + ":UNCERTAIN_DISPATCH"));
        GatewayFase5Support.closeQuietly(hA);
        GatewayFase5Support.closeQuietly(hB);
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            assertEquals(1, GatewayFase5Support.outboxCountByKey(hAfter, uuid + ":UNCERTAIN_DISPATCH"));
            rec.log("E6 REOPEN ok rows=1");
        } finally {
            hAfter.close();
        }
        rec.log("EVENTS " + rec.joined());
    }

    @Test
    public void b4_e3_duplicateSent_directed() throws Exception {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F7B4E3");
        String uuid = "uuid-f7b4e3-1";
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        GatewayLocalDb hCb1 = new GatewayLocalDb(tempContext);
        GatewayLocalDb hCb2 = new GatewayLocalDb(tempContext);
        PausingListener listener = new PausingListener("afterRecordCallback", "F7-CB1");
        AtomicReference<SmsCallbackHandler.HandlerResult> firstRef = new AtomicReference<>();
        AtomicReference<Throwable> errRef = new AtomicReference<>();
        Thread firstThread = new Thread(() -> {
            try {
                firstRef.set(deliver("SENT", uuid, hCb1, 5000L));
            } catch (Throwable th) {
                errRef.set(th);
            }
        }, "F7-CB1");
        SmsCallbackHandler.HandlerResult secondResult;
        try {
            GatewayFase5Support.seedSentInvoked(hMain, uuid, 1100L);
            GatewayConcurrencyHooks.setListener(listener);
            firstThread.start();
            assertTrue("primer callback no llego al hook B4", listener.awaitPaused());
            secondResult = deliver("SENT", uuid, hCb2, 6000L);
            rec.log("E3 second code=" + secondResult.code);
            assertEquals("SENT_OK", secondResult.code);
            assertEquals("SENT_OK", hMain.findDispatchRecord(uuid).state);
        } finally {
            listener.release();
            GatewayFase5Support.joinOrFail(firstThread);
            GatewayConcurrencyHooks.setListener(null);
        }
        rec.log("E3 first code=" + firstRef.get().code + " err=" + errRef.get());
        assertEquals(null, errRef.get());
        assertNotNull(firstRef.get());
        assertEquals("SENT_OK_DUPLICATE", firstRef.get().code);
        assertEquals(Collections.singletonList(uuid + ":ENVIADO"),
                GatewayFase5Support.outboxKeys(hMain, uuid));
        assertEquals(1, GatewayFase5Support.outboxCountByKey(hMain, uuid + ":ENVIADO"));
        GatewayFase5Support.closeQuietly(hCb1);
        GatewayFase5Support.closeQuietly(hCb2);
        GatewayFase5Support.closeQuietly(hMain);
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            assertEquals("SENT_OK", hAfter.findDispatchRecord(uuid).state);
            assertEquals(1, GatewayFase5Support.outboxCountByKey(hAfter, uuid + ":ENVIADO"));
            rec.log("E3 REOPEN ok");
        } finally {
            hAfter.close();
        }
        rec.log("EVENTS " + rec.joined());
    }

    @Test
    public void b4_inertWithoutListener_andCountingListener() {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F7B4INERT");
        assertFalse(GatewayConcurrencyHooks.isHookInstalled());
        String uuid1 = "uuid-f7b4inert-1";
        String uuid2 = "uuid-f7b4inert-2";
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        GatewayLocalDb hCb = new GatewayLocalDb(tempContext);
        try {
            GatewayFase5Support.seedSentInvoked(hMain, uuid1, 1100L);
            SmsCallbackHandler.HandlerResult r1 = deliver("SENT", uuid1, hCb, 5000L);
            SmsCallbackHandler.HandlerResult r2 = deliver("DELIVERED", uuid1, hCb, 6000L);
            rec.log("INERT no-listener SENT=" + r1.code + " DELIVERED=" + r2.code);
            assertEquals("SENT_OK", r1.code);
            assertEquals("DELIVERED_OK", r2.code);
            assertEquals(Arrays.asList(uuid1 + ":ENVIADO", uuid1 + ":ENTREGADO"),
                    GatewayFase5Support.outboxKeys(hMain, uuid1));

            AtomicInteger afterCount = new AtomicInteger();
            AtomicInteger casCount = new AtomicInteger();
            AtomicInteger enqCount = new AtomicInteger();
            GatewayConcurrencyHooks.Listener counting = new GatewayConcurrencyHooks.Listener() {
                @Override
                public void afterRecordCallback() {
                    afterCount.incrementAndGet();
                }

                @Override
                public void beforeStateCas() {
                    casCount.incrementAndGet();
                }

                @Override
                public void beforeEnqueueInsert() {
                    enqCount.incrementAndGet();
                }
            };
            GatewayConcurrencyHooks.setListener(counting);
            try {
                assertTrue(GatewayConcurrencyHooks.isHookInstalled());
                GatewayFase5Support.seedSentInvoked(hMain, uuid2, 1100L);
                SmsCallbackHandler.HandlerResult r3 = deliver("SENT", uuid2, hCb, 5000L);
                SmsCallbackHandler.HandlerResult r4 = deliver("DELIVERED", uuid2, hCb, 6000L);
                rec.log("INERT counting SENT=" + r3.code + " DELIVERED=" + r4.code
                        + " after=" + afterCount.get() + " cas=" + casCount.get()
                        + " enq=" + enqCount.get());
                assertEquals("SENT_OK", r3.code);
                assertEquals("DELIVERED_OK", r4.code);
                assertEquals(2, afterCount.get());
                assertEquals(2, casCount.get());
                assertEquals(2, enqCount.get());
            } finally {
                GatewayConcurrencyHooks.setListener(null);
            }
            assertFalse(GatewayConcurrencyHooks.isHookInstalled());
        } finally {
            GatewayFase5Support.closeQuietly(hCb);
            GatewayFase5Support.closeQuietly(hMain);
        }
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            assertEquals("DELIVERED_OK", hAfter.findDispatchRecord(uuid1).state);
            assertEquals("DELIVERED_OK", hAfter.findDispatchRecord(uuid2).state);
            rec.log("INERT REOPEN ok");
        } finally {
            hAfter.close();
        }
        rec.log("EVENTS " + rec.joined());
    }
}
