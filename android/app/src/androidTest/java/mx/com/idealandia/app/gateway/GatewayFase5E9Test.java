package mx.com.idealandia.app.gateway;

import android.app.Activity;
import android.content.Context;

import androidx.test.core.app.ApplicationProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

/**
 * Fase 5-D (E9): callback DELIVERED frente a recuperacion.
 * Reglas O-1: DELIVERED_OK exige correlacion SENT_OK previa; un tardio sobre
 * UNCERTAIN no convierte el despacho; callbackPersisted solo no prueba entrega.
 */
@RunWith(AndroidJUnit4.class)
public class GatewayFase5E9Test {

    private Context baseContext;
    private File tempDbFile;
    private GatewayFase5Support.TempDbContext tempContext;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-f5e9-test.db");
        GatewayFase5Support.deleteDbFiles(tempDbFile);
        tempContext = new GatewayFase5Support.TempDbContext(baseContext, tempDbFile);
    }

    @After
    public void tearDown() {
        GatewayFase5Support.deleteDbFiles(tempDbFile);
    }

    private SmsCallbackHandler.HandlerResult deliver(String kind, String uuid, GatewayLocalDb db, long nowMs) {
        return SmsCallbackHandler.handle(tempContext, kind, "corr-" + uuid, 0, Activity.RESULT_OK, nowMs, db);
    }

    private GatewayLocalDb.CallbackRecord onlyCorrelation(GatewayLocalDb db, String uuid) {
        List<GatewayLocalDb.CallbackRecord> parts = db.findCallbacksForMessage(uuid);
        assertEquals(1, parts.size());
        return parts.get(0);
    }

    private void assertReopen(GatewayLocalDb db, String uuid, String expectedDispatch,
                              String expectedCorrState, Integer expectedDeliveredCode,
                              List<String> expectedKeys) {
        GatewayLocalDb.DispatchRecord d = db.findDispatchRecord(uuid);
        assertNotNull(d);
        assertEquals(expectedDispatch, d.state);
        GatewayLocalDb.CallbackRecord c = onlyCorrelation(db, uuid);
        assertEquals(expectedCorrState, c.state);
        if (expectedDeliveredCode == null) {
            assertNull("delivered_result_code debe ser NULL, fue " + c.deliveredResultCode, c.deliveredResultCode);
        } else {
            assertEquals(expectedDeliveredCode, c.deliveredResultCode);
        }
        assertEquals(expectedKeys, GatewayFase5Support.outboxKeys(db, uuid));
    }

    @Test
    public void e9a_deliveredBeforeSent_ignored_thenSentThenDelivered() {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F5E9A");
        String uuid = "uuid-f5e9a-1";
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        GatewayLocalDb hCb = new GatewayLocalDb(tempContext);
        GatewayLocalDb hRec = new GatewayLocalDb(tempContext);
        try {
            GatewayFase5Support.seedSentInvoked(hMain, uuid, 1100L);

            // DELIVERED prematuro: correlacion sigue PENDING_SENT, sin delivered_code, sin Outbox.
            SmsCallbackHandler.HandlerResult early = deliver("DELIVERED", uuid, hCb, 5000L);
            rec.log("E9A earlyDELIVERED code=" + early.code + " persisted=" + early.callbackPersisted);
            assertEquals("WAITING_CALLBACKS", early.code);
            GatewayLocalDb.CallbackRecord corr = onlyCorrelation(hMain, uuid);
            assertEquals("PENDING_SENT", corr.state);
            assertNull(corr.deliveredResultCode);
            assertEquals("SENT_INVOKED", hMain.findDispatchRecord(uuid).state);
            assertEquals(0, hMain.findOutboxRecordsForMessage(uuid).size());

            // Recuperacion en fresco: NOT_STALE, no toca evidencia.
            GatewayDispatchCoordinator coordinator = GatewayFase5Support.newRecoveryCoordinator(
                    tempContext, new GatewayFase5Support.PlainReader(hRec));
            GatewayDispatchCoordinator.D1RecoveryResult rr = coordinator.recoverStaleDispatchIfExpired(uuid, 5000L);
            assertEquals("NOT_STALE", rr.outcome);

            SmsCallbackHandler.HandlerResult sent = deliver("SENT", uuid, hCb, 6000L);
            rec.log("E9A SENT code=" + sent.code);
            assertEquals("SENT_OK", sent.code);
            assertEquals("SENT_OK", hMain.findDispatchRecord(uuid).state);

            SmsCallbackHandler.HandlerResult del = deliver("DELIVERED", uuid, hCb, 7000L);
            rec.log("E9A DELIVERED code=" + del.code);
            assertEquals("DELIVERED_OK", del.code);
            assertEquals("DELIVERED_OK", hMain.findDispatchRecord(uuid).state);
            assertEquals(Arrays.asList(uuid + ":ENVIADO", uuid + ":ENTREGADO"),
                    GatewayFase5Support.outboxKeys(hMain, uuid));
        } finally {
            GatewayFase5Support.closeQuietly(hCb);
            GatewayFase5Support.closeQuietly(hRec);
            GatewayFase5Support.closeQuietly(hMain);
        }
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            assertReopen(hAfter, uuid, "DELIVERED_OK", "DELIVERED_OK", Activity.RESULT_OK,
                    Arrays.asList(uuid + ":ENVIADO", uuid + ":ENTREGADO"));
            rec.log("E9A REOPEN ok");
        } finally {
            hAfter.close();
        }
        rec.log("EVENTS " + rec.joined());
    }

    @Test
    public void e9b_recoveryBeforeDelivered_lateDeliveredIgnored() {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F5E9B");
        String uuid = "uuid-f5e9b-1";
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        GatewayLocalDb hCb = new GatewayLocalDb(tempContext);
        GatewayLocalDb hRec = new GatewayLocalDb(tempContext);
        try {
            GatewayFase5Support.seedSentInvoked(hMain, uuid, 1100L);
            GatewayDispatchCoordinator coordinator = GatewayFase5Support.newRecoveryCoordinator(
                    tempContext, new GatewayFase5Support.PlainReader(hRec));
            GatewayDispatchCoordinator.D1RecoveryResult rr =
                    GatewayFase5Support.recoverWithRetry(coordinator, uuid, 200000L, rec, "E9B-REC");
            assertEquals("RECOVERED", rr.outcome);
            assertEquals("UNCERTAIN_DISPATCH", hMain.findDispatchRecord(uuid).state);

            SmsCallbackHandler.HandlerResult late = deliver("DELIVERED", uuid, hCb, 201000L);
            rec.log("E9B lateDELIVERED code=" + late.code + " persisted=" + late.callbackPersisted
                    + " state=" + late.dispatchState);
            assertEquals("WAITING_CALLBACKS", late.code);
            // callbackPersisted=true NO demuestra entrega: la correlacion sigue PENDING_SENT.
            GatewayLocalDb.CallbackRecord corr = onlyCorrelation(hMain, uuid);
            assertEquals("PENDING_SENT", corr.state);
            assertNull(corr.deliveredResultCode);
            assertNull(corr.sentResultCode);
            assertEquals("UNCERTAIN_DISPATCH", hMain.findDispatchRecord(uuid).state);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"),
                    GatewayFase5Support.outboxKeys(hMain, uuid));
        } finally {
            GatewayFase5Support.closeQuietly(hCb);
            GatewayFase5Support.closeQuietly(hRec);
            GatewayFase5Support.closeQuietly(hMain);
        }
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            assertReopen(hAfter, uuid, "UNCERTAIN_DISPATCH", "PENDING_SENT", null,
                    Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"));
            rec.log("E9B REOPEN ok");
        } finally {
            hAfter.close();
        }
        rec.log("EVENTS " + rec.joined());
    }

    @Test
    public void e9c_sentThenDelivered_sequential() {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F5E9C");
        String uuid = "uuid-f5e9c-1";
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        GatewayLocalDb hCb = new GatewayLocalDb(tempContext);
        try {
            GatewayFase5Support.seedSentInvoked(hMain, uuid, 1100L);
            SmsCallbackHandler.HandlerResult sent = deliver("SENT", uuid, hCb, 5000L);
            assertEquals("SENT_OK", sent.code);
            assertEquals("SENT_OK", hMain.findDispatchRecord(uuid).state);
            assertEquals(Collections.singletonList(uuid + ":ENVIADO"),
                    GatewayFase5Support.outboxKeys(hMain, uuid));

            SmsCallbackHandler.HandlerResult del = deliver("DELIVERED", uuid, hCb, 6000L);
            rec.log("E9C DELIVERED code=" + del.code);
            assertEquals("DELIVERED_OK", del.code);
            assertEquals("DELIVERED_OK", hMain.findDispatchRecord(uuid).state);
            assertEquals(Arrays.asList(uuid + ":ENVIADO", uuid + ":ENTREGADO"),
                    GatewayFase5Support.outboxKeys(hMain, uuid));
            GatewayLocalDb.CallbackRecord corr = onlyCorrelation(hMain, uuid);
            assertEquals(Integer.valueOf(Activity.RESULT_OK), corr.sentResultCode);
            assertEquals(Integer.valueOf(Activity.RESULT_OK), corr.deliveredResultCode);
        } finally {
            GatewayFase5Support.closeQuietly(hCb);
            GatewayFase5Support.closeQuietly(hMain);
        }
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            assertReopen(hAfter, uuid, "DELIVERED_OK", "DELIVERED_OK", Activity.RESULT_OK,
                    Arrays.asList(uuid + ":ENVIADO", uuid + ":ENTREGADO"));
            rec.log("E9C REOPEN ok");
        } finally {
            hAfter.close();
        }
        rec.log("EVENTS " + rec.joined());
    }

    @Test
    public void e9d_lateSentAndDeliveredAfterUncertain_doNotConvert() {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F5E9D");
        String uuid = "uuid-f5e9d-1";
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        GatewayLocalDb hCb = new GatewayLocalDb(tempContext);
        GatewayLocalDb hRec = new GatewayLocalDb(tempContext);
        try {
            GatewayFase5Support.seedSentInvoked(hMain, uuid, 1100L);
            GatewayDispatchCoordinator coordinator = GatewayFase5Support.newRecoveryCoordinator(
                    tempContext, new GatewayFase5Support.PlainReader(hRec));
            GatewayDispatchCoordinator.D1RecoveryResult rr =
                    GatewayFase5Support.recoverWithRetry(coordinator, uuid, 200000L, rec, "E9D-REC");
            assertEquals("RECOVERED", rr.outcome);

            SmsCallbackHandler.HandlerResult lateSent = deliver("SENT", uuid, hCb, 201000L);
            rec.log("E9D lateSENT code=" + lateSent.code + " state=" + lateSent.dispatchState);
            assertEquals("ALREADY_RESOLVED", lateSent.code);
            assertEquals("UNCERTAIN_DISPATCH", hMain.findDispatchRecord(uuid).state);
            // La correlacion si registra SENT_OK (evidencia), pero no hay fila ENVIADO.
            assertEquals("SENT_OK", onlyCorrelation(hMain, uuid).state);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"),
                    GatewayFase5Support.outboxKeys(hMain, uuid));

            SmsCallbackHandler.HandlerResult lateDel = deliver("DELIVERED", uuid, hCb, 202000L);
            rec.log("E9D lateDELIVERED code=" + lateDel.code + " state=" + lateDel.dispatchState);
            assertEquals("ALREADY_RESOLVED", lateDel.code);
            assertEquals("UNCERTAIN_DISPATCH", hMain.findDispatchRecord(uuid).state);
            assertEquals("DELIVERED_OK", onlyCorrelation(hMain, uuid).state);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"),
                    GatewayFase5Support.outboxKeys(hMain, uuid));
            assertEquals(0, GatewayFase5Support.outboxCountByKey(hMain, uuid + ":ENTREGADO"));
            assertEquals(0, GatewayFase5Support.outboxCountByKey(hMain, uuid + ":ENVIADO"));
        } finally {
            GatewayFase5Support.closeQuietly(hCb);
            GatewayFase5Support.closeQuietly(hRec);
            GatewayFase5Support.closeQuietly(hMain);
        }
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            assertReopen(hAfter, uuid, "UNCERTAIN_DISPATCH", "DELIVERED_OK", Activity.RESULT_OK,
                    Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"));
            rec.log("E9D REOPEN ok");
        } finally {
            hAfter.close();
        }
        rec.log("EVENTS " + rec.joined());
    }

    @Test
    public void e9e_duplicateDelivered_concurrentWithRecovery() throws Exception {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F5E9E");
        String uuid = "uuid-f5e9e-1";
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        GatewayLocalDb hCb = new GatewayLocalDb(tempContext);
        GatewayLocalDb hCbRace = new GatewayLocalDb(tempContext);
        GatewayLocalDb hRec = new GatewayLocalDb(tempContext);
        List<Thread> threads = new ArrayList<>();
        try {
            GatewayFase5Support.seedSentInvoked(hMain, uuid, 1100L);
            SmsCallbackHandler.HandlerResult sent = deliver("SENT", uuid, hCb, 5000L);
            assertEquals("SENT_OK", sent.code);
            assertEquals("SENT_OK", hMain.findDispatchRecord(uuid).state);

            GatewayDispatchCoordinator coordinator = GatewayFase5Support.newRecoveryCoordinator(
                    tempContext, new GatewayFase5Support.PlainReader(hRec));
            CyclicBarrier barrier = new CyclicBarrier(2);
            AtomicReference<SmsCallbackHandler.HandlerResult> delRef = new AtomicReference<>();
            AtomicReference<GatewayDispatchCoordinator.D1RecoveryResult> recRef = new AtomicReference<>();
            AtomicReference<Throwable> errRef = new AtomicReference<>();
            Thread tDel = new Thread(() -> {
                try {
                    barrier.await(10, TimeUnit.SECONDS);
                    SmsCallbackHandler.HandlerResult r = null;
                    for (int attempt = 0; attempt < 50 && r == null; attempt++) {
                        r = deliver("DELIVERED", uuid, hCbRace, 200000L);
                        if ("CALLBACK_HANDLER_ERROR".equals(r.code)) {
                            r = null;
                            Thread.yield();
                        }
                    }
                    delRef.set(r);
                } catch (Throwable th) {
                    errRef.set(th);
                }
            }, "E9E-DEL");
            Thread tRec = new Thread(() -> {
                try {
                    barrier.await(10, TimeUnit.SECONDS);
                    recRef.set(GatewayFase5Support.recoverWithRetry(coordinator, uuid, 200000L, rec, "E9E-REC"));
                } catch (Throwable th) {
                    errRef.set(th);
                }
            }, "E9E-REC");
            threads.add(tDel);
            threads.add(tRec);
            tDel.start();
            tRec.start();
            GatewayFase5Support.joinOrFail(tDel);
            GatewayFase5Support.joinOrFail(tRec);
            assertEquals("E9e hilo lanzo: " + errRef.get(), null, errRef.get());
            assertNotNull(delRef.get());
            assertNotNull(recRef.get());
            rec.log("E9E race DELIVERED code=" + delRef.get().code
                    + " REC outcome=" + recRef.get().outcome);
            assertEquals("ALREADY_TERMINAL", recRef.get().outcome);
            assertFalse(recRef.get().transitioned);
            assertEquals("DELIVERED_OK", delRef.get().code);
            assertEquals("DELIVERED_OK", hMain.findDispatchRecord(uuid).state);

            SmsCallbackHandler.HandlerResult dup = deliver("DELIVERED", uuid, hCb, 203000L);
            rec.log("E9E duplicate code=" + dup.code);
            assertEquals("DELIVERED_OK_DUPLICATE", dup.code);
            assertEquals(Arrays.asList(uuid + ":ENVIADO", uuid + ":ENTREGADO"),
                    GatewayFase5Support.outboxKeys(hMain, uuid));
            assertEquals(1, GatewayFase5Support.outboxCountByKey(hMain, uuid + ":ENTREGADO"));
        } finally {
            for (Thread t : threads) t.join(10000);
            GatewayFase5Support.closeQuietly(hCbRace);
            GatewayFase5Support.closeQuietly(hRec);
            GatewayFase5Support.closeQuietly(hCb);
            GatewayFase5Support.closeQuietly(hMain);
        }
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            assertReopen(hAfter, uuid, "DELIVERED_OK", "DELIVERED_OK", Activity.RESULT_OK,
                    Arrays.asList(uuid + ":ENVIADO", uuid + ":ENTREGADO"));
            rec.log("E9E REOPEN ok");
        } finally {
            hAfter.close();
        }
        rec.log("EVENTS " + rec.joined());
    }
}
