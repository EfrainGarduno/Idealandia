package mx.com.idealandia.app.gateway;

import android.content.Context;
import android.database.sqlite.SQLiteConstraintException;

import androidx.test.core.app.ApplicationProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;

import org.json.JSONArray;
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
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

/**
 * Fase 5-C (E8): carrera en PREPARING_SEND.
 * Motor real con API falsa en memoria (sin HTTP) y transporte falso contado.
 * Ninguna intercalacion usa sleeps: barreras, latches y PauseGate con timeouts.
 */
@RunWith(AndroidJUnit4.class)
public class GatewayFase5E8Test {

    private Context baseContext;
    private File tempDbFile;
    private GatewayFase5Support.TempDbContext tempContext;

    private static String pullUuid = "uuid-f5e8-engine";

    /** API falsa en memoria: perfiles/pull/ack/auth/commit sin red. */
    private static final class FakeApiClient extends GatewayApiClient {
        final AtomicInteger pullCalls = new AtomicInteger(0);
        final AtomicInteger ackCalls = new AtomicInteger(0);
        final AtomicInteger authorizeCalls = new AtomicInteger(0);
        final AtomicInteger commitCalls = new AtomicInteger(0);
        final AtomicInteger reportCalls = new AtomicInteger(0);

        FakeApiClient() {
            super(null, null, 1000, 1000);
        }

        @Override
        public ApiResult getAuthorizedSim() {
            try {
                JSONObject data = new JSONObject();
                data.put("sim_validada", true);
                data.put("sim_identity_mode", "CARD_ID");
                data.put("sim_card_id", 100);
                data.put("sim_is_embedded", false);
                data.put("sim_carrier_id", -1);
                data.put("sim_slot_index", -1);
                data.put("sim_identity_epoch", 1);
                data.put("requires_revalidation", false);
                data.put("estado_dispositivo", "ACTIVO");
                data.put("send_sms_concedido", true);
                return new ApiResult(true, 200, "OK", "OK", data);
            } catch (Exception e) {
                return new ApiResult(false, 500, "FAKE_ERROR", "fake", null);
            }
        }

        @Override
        public ApiResult pull(int limit, JSONObject simJson) {
            pullCalls.incrementAndGet();
            try {
                JSONObject msg = new JSONObject();
                msg.put("mensaje_uuid", pullUuid);
                msg.put("lease_token", "lease-" + pullUuid);
                msg.put("destinatario_e164", "+525500000000");
                msg.put("cuerpo_sms", "mensaje de prueba fase5");
                JSONArray mensajes = new JSONArray();
                mensajes.put(msg);
                JSONObject data = new JSONObject();
                data.put("mensajes", mensajes);
                data.put("sim_identity_epoch", 1);
                return new ApiResult(true, 200, "OK", "OK", data);
            } catch (Exception e) {
                return new ApiResult(false, 500, "FAKE_ERROR", "fake", null);
            }
        }

        @Override
        public ApiResult ack(String mensajeUuid, String leaseToken, JSONObject simJson) {
            ackCalls.incrementAndGet();
            return new ApiResult(true, 200, "OK", "OK", null);
        }

        @Override
        public ApiResult authorizeDispatch(String mensajeUuid) {
            authorizeCalls.incrementAndGet();
            try {
                JSONObject data = new JSONObject();
                data.put("dispatch_auth_token", "tok-fake-fase5");
                return new ApiResult(true, 200, "OK", "OK", data);
            } catch (Exception e) {
                return new ApiResult(false, 500, "FAKE_ERROR", "fake", null);
            }
        }

        @Override
        public ApiResult commitDispatch(String mensajeUuid, String dispatchAuthToken) {
            commitCalls.incrementAndGet();
            return new ApiResult(true, 200, "OK", "OK", null);
        }

        @Override
        public ApiResult reportResult(String mensajeUuid, JSONObject resultPayload) {
            reportCalls.incrementAndGet();
            return new ApiResult(true, 200, "OK", "OK", null);
        }
    }

    /** Transporte falso contado; puede pausarse dentro de send() via latch (sin sleeps). */
    private static final class CountingTransport implements SequentialDispatchEngine.SmsTransport {
        final AtomicInteger calls = new AtomicInteger(0);
        final CountDownLatch entered = new CountDownLatch(1);
        final CountDownLatch release = new CountDownLatch(1);
        volatile boolean pauseInside = false;

        @Override
        public void send(int subId, String destinationE164, String body) throws Exception {
            calls.incrementAndGet();
            entered.countDown();
            if (pauseInside) {
                boolean ok = release.await(15, TimeUnit.SECONDS);
                if (!ok) throw new Exception("transport release timeout");
            }
        }
    }

    /** Handle test-side: el transporte es falso, el gate SEND_SMS del motor se satisface sin conceder permiso real. */
    private static final class PermittedDb extends GatewayLocalDb {
        PermittedDb(Context ctx) {
            super(ctx);
        }

        @Override
        public boolean hasSendSmsPermission() {
            return true;
        }
    }

    private static final class PermittedHookedDb extends GatewayFase5Support.HookedDb {
        PermittedHookedDb(Context ctx, GatewayFase5Support.Recorder r, GatewayFase5Support.PauseGate g) {
            super(ctx, r, g);
        }

        @Override
        public boolean hasSendSmsPermission() {
            return true;
        }
    }

    private static List<SimValidator.SimTelemetry> validSims() {
        SimValidator.SimTelemetry t = new SimValidator.SimTelemetry();
        t.subId = 13;
        t.cardId = 100;
        t.carrierId = -1;
        t.slotIndex = -1;
        t.isEmbedded = false;
        t.loaded = true;
        return Collections.singletonList(t);
    }

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-f5e8-test.db");
        GatewayFase5Support.deleteDbFiles(tempDbFile);
        tempContext = new GatewayFase5Support.TempDbContext(baseContext, tempDbFile);
    }

    @After
    public void tearDown() {
        GatewayFase5Support.deleteDbFiles(tempDbFile);
    }

    @Test
    public void e8a_markPreparingSendRace_oneInsertWins() throws Exception {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F5E8A");
        String uuid = "uuid-f5e8a-1";
        String[] leases = {"lease-e8a-A", "lease-e8a-B"};
        CyclicBarrier barrier = new CyclicBarrier(2);
        List<AtomicReference<String>> outcomes = new ArrayList<>();
        List<Thread> threads = new ArrayList<>();
        List<GatewayLocalDb> helpers = new ArrayList<>();
        for (int i = 0; i < 2; i++) {
            final int idx = i;
            GatewayLocalDb helper = new GatewayLocalDb(tempContext);
            helpers.add(helper);
            AtomicReference<String> out = new AtomicReference<>("<unset>");
            outcomes.add(out);
            Thread t = new Thread(() -> {
                try {
                    barrier.await(10, TimeUnit.SECONDS);
                    boolean marked = helper.markPreparingSend(uuid, 1, 13, leases[idx], 1000L);
                    out.set("marked=" + marked);
                    rec.log("E8A-" + idx + " marked=" + marked);
                } catch (Throwable th) {
                    out.set("EXC " + th.getClass().getSimpleName());
                    rec.log("E8A-" + idx + " EXC " + th.getClass().getName() + ": " + th.getMessage());
                }
            }, "E8A-" + idx);
            threads.add(t);
            t.start();
        }
        for (Thread t : threads) GatewayFase5Support.joinOrFail(t);
        for (GatewayLocalDb h : helpers) GatewayFase5Support.closeQuietly(h);

        int winners = 0;
        String winnerLease = null;
        for (int i = 0; i < 2; i++) {
            String o = outcomes.get(i).get();
            if ("marked=true".equals(o)) {
                winners++;
                winnerLease = leases[i];
            } else {
                assertTrue("perdedor debe ser marked=false o constraint: " + o,
                        "marked=false".equals(o) || o.contains("SQLiteConstraintException"));
            }
        }
        assertEquals(1, winners);
        rec.log("E8A winnerLease=" + winnerLease);

        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            GatewayLocalDb.DispatchRecord d = hAfter.findDispatchRecord(uuid);
            assertNotNull(d);
            assertEquals("PREPARING_SEND", d.state);
            assertEquals(winnerLease, d.leaseToken);
            rec.log("E8A REOPEN ok lease=" + d.leaseToken);
        } finally {
            hAfter.close();
        }
        rec.log("EVENTS " + rec.joined());
    }

    @Test
    public void e8b_recoveredDispatchCannotBeMarkedAgain_noTransport() {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F5E8B");
        String uuid = "uuid-f5e8b-1";
        pullUuid = uuid;
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        GatewayLocalDb hRec = new GatewayLocalDb(tempContext);
        PermittedDb hEngine = new PermittedDb(tempContext);
        try {
            GatewayFase5Support.seedPreparing(hMain, uuid, 1000L);
            GatewayDispatchCoordinator coordinator = GatewayFase5Support.newRecoveryCoordinator(
                    tempContext, new GatewayFase5Support.PlainReader(hRec));
            GatewayDispatchCoordinator.D1RecoveryResult rr =
                    GatewayFase5Support.recoverWithRetry(coordinator, uuid, 16000L, rec, "E8B-REC");
            assertEquals("RECOVERED", rr.outcome);
            assertEquals("UNCERTAIN_DISPATCH", hMain.findDispatchRecord(uuid).state);

            FakeApiClient api = new FakeApiClient();
            CountingTransport transport = new CountingTransport();
            SequentialDispatchEngine engine = new SequentialDispatchEngine(
                    new GatewayFase5Support.CredConfigStore(), api, hEngine, hEngine,
                    GatewayFase5E8Test::validSims, transport);
            SequentialDispatchEngine.EngineOutcome out = engine.runSequentialCycle(17000L);
            rec.log("E8B engine code=" + out.code + " pull=" + api.pullCalls.get()
                    + " ack=" + api.ackCalls.get() + " commit=" + api.commitCalls.get()
                    + " transport=" + transport.calls.get());
            assertFalse(out.ok);
            assertEquals("DUPLICATE_LOCAL_DISPATCH", out.code);
            assertEquals(0, api.commitCalls.get());
            assertEquals(0, transport.calls.get());
            assertEquals("UNCERTAIN_DISPATCH", hMain.findDispatchRecord(uuid).state);
            assertEquals(1, GatewayFase5Support.outboxCountByKey(hMain, uuid + ":UNCERTAIN_DISPATCH"));
        } finally {
            GatewayFase5Support.closeQuietly(hEngine);
            GatewayFase5Support.closeQuietly(hRec);
            GatewayFase5Support.closeQuietly(hMain);
        }
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            GatewayLocalDb.DispatchRecord d = hAfter.findDispatchRecord(uuid);
            assertNotNull(d);
            assertEquals("UNCERTAIN_DISPATCH", d.state);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"),
                    GatewayFase5Support.outboxKeys(hAfter, uuid));
            rec.log("E8B REOPEN ok");
        } finally {
            hAfter.close();
        }
        rec.log("EVENTS " + rec.joined());
    }

    @Test
    public void e8c_concurrentEngineCycles_onlyOneTransport() throws Exception {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F5E8C");
        String uuid = "uuid-f5e8c-1";
        pullUuid = uuid;
        PermittedDb hA = new PermittedDb(tempContext);
        PermittedDb hB = new PermittedDb(tempContext);
        try {
            FakeApiClient api = new FakeApiClient();
            CountingTransport transport = new CountingTransport();
            transport.pauseInside = true;
            SequentialDispatchEngine engineA = new SequentialDispatchEngine(
                    new GatewayFase5Support.CredConfigStore(), api, hA, hA,
                    GatewayFase5E8Test::validSims, transport);
            SequentialDispatchEngine engineB = new SequentialDispatchEngine(
                    new GatewayFase5Support.CredConfigStore(), api, hB, hB,
                    GatewayFase5E8Test::validSims, transport);

            AtomicReference<SequentialDispatchEngine.EngineOutcome> outA = new AtomicReference<>();
            AtomicReference<Throwable> errA = new AtomicReference<>();
            Thread threadA = new Thread(() -> {
                try {
                    outA.set(engineA.runSequentialCycle(1000L));
                } catch (Throwable th) {
                    errA.set(th);
                }
            }, "E8C-A");
            threadA.start();
            assertTrue("E8c A no entro al transporte en 15s", transport.entered.await(15, TimeUnit.SECONDS));
            rec.log("E8C A inside transport, dispatch=" + hA.findDispatchRecord(uuid).state);

            SequentialDispatchEngine.EngineOutcome outB = engineB.runSequentialCycle(2000L);
            rec.log("E8C B code=" + outB.code);
            assertFalse(outB.ok);
            assertEquals("LOCAL_DISPATCH_BUSY", outB.code);

            transport.release.countDown();
            GatewayFase5Support.joinOrFail(threadA);
            assertEquals("E8c A lanzo: " + errA.get(), null, errA.get());
            assertNotNull(outA.get());
            rec.log("E8C A code=" + outA.get().code + " transport=" + transport.calls.get()
                    + " commit=" + api.commitCalls.get());
            assertTrue(outA.get().ok);
            assertEquals("SENT_INVOKED", outA.get().code);
            assertEquals(1, transport.calls.get());
            assertEquals(1, api.commitCalls.get());
            assertEquals(1, api.pullCalls.get());
        } finally {
            GatewayFase5Support.closeQuietly(hB);
            GatewayFase5Support.closeQuietly(hA);
        }
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            GatewayLocalDb.DispatchRecord d = hAfter.findDispatchRecord(uuid);
            assertNotNull(d);
            assertEquals("SENT_INVOKED", d.state);
            assertEquals(0, hAfter.findOutboxRecordsForMessage(uuid).size());
            rec.log("E8C REOPEN ok");
        } finally {
            hAfter.close();
        }
        rec.log("EVENTS " + rec.joined());
    }

    @Test
    public void e8d_recoveryDuringFreshPreparing_notStaleEngineProceedsOnce() throws Exception {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F5E8D");
        String uuid = "uuid-f5e8d-1";
        pullUuid = uuid;
        GatewayFase5Support.PauseGate gate = new GatewayFase5Support.PauseGate();
        gate.arm("E8D-ENGINE", "markPreparingSend", "after", rec);
        PermittedHookedDb hEngine = new PermittedHookedDb(tempContext, rec, gate);
        GatewayLocalDb hRec = new GatewayLocalDb(tempContext);
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        Thread threadEngine = null;
        try {
            FakeApiClient api = new FakeApiClient();
            CountingTransport transport = new CountingTransport();
            SequentialDispatchEngine engine = new SequentialDispatchEngine(
                    new GatewayFase5Support.CredConfigStore(), api, hEngine, hEngine,
                    GatewayFase5E8Test::validSims, transport);
            AtomicReference<SequentialDispatchEngine.EngineOutcome> outRef = new AtomicReference<>();
            AtomicReference<Throwable> errRef = new AtomicReference<>();
            threadEngine = new Thread(() -> {
                try {
                    outRef.set(engine.runSequentialCycle(1000L));
                } catch (Throwable th) {
                    errRef.set(th);
                }
            }, "E8D-ENGINE");
            threadEngine.start();
            assertTrue("E8d motor no llego a tras markPreparingSend en 15s", gate.awaitPaused());
            rec.log("E8D paused-after-PREPARING dispatch=" + hMain.findDispatchRecord(uuid).state
                    + " commit=" + api.commitCalls.get() + " transport=" + transport.calls.get());
            assertEquals("PREPARING_SEND", hMain.findDispatchRecord(uuid).state);
            assertEquals(0, api.commitCalls.get());
            assertEquals(0, transport.calls.get());

            GatewayDispatchCoordinator coordinator = GatewayFase5Support.newRecoveryCoordinator(
                    tempContext, new GatewayFase5Support.PlainReader(hRec));
            GatewayDispatchCoordinator.D1RecoveryResult rr = coordinator.recoverStaleDispatchIfExpired(uuid, 1000L + 14999L);
            rec.log("E8D REC age=14999 outcome=" + rr.outcome);
            assertEquals("NOT_STALE", rr.outcome);
            assertFalse(rr.transitioned);

            gate.releaseAll();
            GatewayFase5Support.joinOrFail(threadEngine);
            assertEquals("E8d motor lanzo: " + errRef.get(), null, errRef.get());
            assertNotNull(outRef.get());
            rec.log("E8D engine code=" + outRef.get().code + " commit=" + api.commitCalls.get()
                    + " transport=" + transport.calls.get());
            assertTrue(outRef.get().ok);
            assertEquals("SENT_INVOKED", outRef.get().code);
            assertEquals(1, api.commitCalls.get());
            assertEquals(1, transport.calls.get());
            assertEquals("SENT_INVOKED", hMain.findDispatchRecord(uuid).state);
            assertEquals(0, GatewayFase5Support.outboxCountByKey(hMain, uuid + ":UNCERTAIN_DISPATCH"));
        } finally {
            gate.releaseAll();
            if (threadEngine != null) threadEngine.join(10000);
            GatewayFase5Support.closeQuietly(hEngine);
            GatewayFase5Support.closeQuietly(hRec);
            GatewayFase5Support.closeQuietly(hMain);
        }
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            GatewayLocalDb.DispatchRecord d = hAfter.findDispatchRecord(uuid);
            assertNotNull(d);
            assertEquals("SENT_INVOKED", d.state);
            rec.log("E8D REOPEN ok");
        } finally {
            hAfter.close();
        }
        rec.log("EVENTS " + rec.joined());
    }
}
