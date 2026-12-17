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
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

/**
 * Fase 5-F (E1): carreras libres callback SENT vs recuperacion, repetidas.
 * Sin ganador impuesto: por iteracion se exige exactamente un resultado legitimo
 * (SENT_OK+ENVIADO xor UNCERTAIN_DISPATCH+UNCERTAIN), 1 fila Outbox, correlacion
 * SENT_OK, y lo mismo tras cerrar y reabrir SQLite. Registro por iteracion en log.
 */
@RunWith(AndroidJUnit4.class)
public class GatewayFase5E1Test {

    private Context baseContext;
    private File tempDbFile;
    private GatewayFase5Support.TempDbContext tempContext;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-f5e1-test.db");
        GatewayFase5Support.deleteDbFiles(tempDbFile);
        tempContext = new GatewayFase5Support.TempDbContext(baseContext, tempDbFile);
    }

    @After
    public void tearDown() {
        GatewayFase5Support.deleteDbFiles(tempDbFile);
    }

    private String runIteration(GatewayFase5Support.Recorder rec, String scenario, int iter,
                                int callbackThreads) throws Exception {
        String uuid = "uuid-f5e1-" + scenario + "-" + iter;
        int total = callbackThreads + 1; // + recuperacion
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        List<GatewayLocalDb> helpers = new ArrayList<>();
        List<Thread> threads = new ArrayList<>();
        List<AtomicReference<String>> outcomes = new ArrayList<>();
        List<AtomicReference<Throwable>> errors = new ArrayList<>();
        String winner;
        try {
            GatewayFase5Support.seedSentInvoked(hMain, uuid, 1100L);
            CyclicBarrier barrier = new CyclicBarrier(total);

            // Contendiente recuperacion.
            {
                GatewayLocalDb helper = new GatewayLocalDb(tempContext);
                helpers.add(helper);
                GatewayDispatchCoordinator coordinator = GatewayFase5Support.newRecoveryCoordinator(
                        tempContext, new GatewayFase5Support.PlainReader(helper));
                AtomicReference<String> out = new AtomicReference<>("<unset>");
                AtomicReference<Throwable> err = new AtomicReference<>();
                outcomes.add(out);
                errors.add(err);
                Thread t = new Thread(() -> {
                    try {
                        barrier.await(10, TimeUnit.SECONDS);
                        GatewayDispatchCoordinator.D1RecoveryResult r =
                                GatewayFase5Support.recoverWithRetry(coordinator, uuid, 200000L, null, null);
                        out.set("REC=" + (r != null ? r.outcome : "<null>") + "/trans=" + (r != null && r.transitioned));
                    } catch (Throwable th) {
                        err.set(th);
                    }
                }, "E1-" + scenario + "-" + iter + "-REC");
                threads.add(t);
            }
            // Contendientes callback SENT (duplicados idempotentes entre si).
            for (int i = 0; i < callbackThreads; i++) {
                final int idx = i;
                GatewayLocalDb helper = new GatewayLocalDb(tempContext);
                helpers.add(helper);
                AtomicReference<String> out = new AtomicReference<>("<unset>");
                AtomicReference<Throwable> err = new AtomicReference<>();
                outcomes.add(out);
                errors.add(err);
                Thread t = new Thread(() -> {
                    try {
                        barrier.await(10, TimeUnit.SECONDS);
                        SmsCallbackHandler.HandlerResult r = null;
                        for (int attempt = 0; attempt < 50 && r == null; attempt++) {
                            r = SmsCallbackHandler.handle(tempContext, "SENT", "corr-" + uuid, 0,
                                    Activity.RESULT_OK, 200000L, helper);
                            if ("CALLBACK_HANDLER_ERROR".equals(r.code)) {
                                r = null;
                                Thread.yield();
                            }
                        }
                        out.set("CB" + idx + "=" + (r != null ? r.code : "<null>"));
                    } catch (Throwable th) {
                        err.set(th);
                    }
                }, "E1-" + scenario + "-" + iter + "-CB" + idx);
                threads.add(t);
            }
            for (Thread t : threads) t.start();
            for (Thread t : threads) GatewayFase5Support.joinOrFail(t);
            for (int i = 0; i < total; i++) {
                assertEquals("E1 iter=" + iter + " contendiente " + i + " lanzo: " + errors.get(i).get(),
                        null, errors.get(i).get());
            }

            GatewayLocalDb.DispatchRecord d = hMain.findDispatchRecord(uuid);
            assertNotNull(d);
            List<String> keys = GatewayFase5Support.outboxKeys(hMain, uuid);
            List<GatewayLocalDb.CallbackRecord> corrs = hMain.findCallbacksForMessage(uuid);
            assertEquals(1, corrs.size());
            assertEquals("SENT_OK", corrs.get(0).state);
            assertEquals(Integer.valueOf(Activity.RESULT_OK), corrs.get(0).sentResultCode);

            if ("SENT_OK".equals(d.state)) {
                winner = "CALLBACK_SENT";
                assertEquals(Collections.singletonList(uuid + ":ENVIADO"), keys);
            } else if ("UNCERTAIN_DISPATCH".equals(d.state)) {
                winner = "RECOVERY";
                assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"), keys);
            } else {
                throw new AssertionError("E1 estado final inesperado: " + d.state + " keys=" + keys);
            }
            assertEquals(1, hMain.findOutboxRecordsForMessage(uuid).size());
            StringBuilder sb = new StringBuilder();
            for (AtomicReference<String> o : outcomes) sb.append(o.get()).append(' ');
            rec.log("E1 iter scenario=" + scenario + " iter=" + iter + " contenders=" + total
                    + " winner=" + winner + " finalState=" + d.state
                    + " corr=" + corrs.get(0).state + " outboxN=1 outcomes=" + sb.toString().trim());
            // Resultado por participante coherente con el ganador.
            for (AtomicReference<String> o : outcomes) {
                String s = o.get();
                if (s.startsWith("REC=")) {
                    if ("RECOVERY".equals(winner)) {
                        assertTrue("REC ganador debe ser RECOVERED: " + s, s.contains("RECOVERED/trans=true"));
                    } else {
                        assertTrue("REC perdedor debe ser ALREADY_TERMINAL/RACE_LOST sin transicion: " + s,
                                (s.contains("ALREADY_TERMINAL") || s.contains("RACE_LOST")) && s.contains("trans=false"));
                    }
                } else {
                    assertTrue("CB outcome inesperado: " + s,
                            s.contains("SENT_OK") || s.contains("SENT_OK_DUPLICATE") || s.contains("ALREADY_RESOLVED"));
                }
            }
        } finally {
            for (Thread t : threads) t.join(10000);
            for (GatewayLocalDb h : helpers) GatewayFase5Support.closeQuietly(h);
            GatewayFase5Support.closeQuietly(hMain);
        }

        // Reapertura: el invariante por iteracion debe persistir.
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            GatewayLocalDb.DispatchRecord d = hAfter.findDispatchRecord(uuid);
            assertNotNull(d);
            List<String> keys = GatewayFase5Support.outboxKeys(hAfter, uuid);
            assertEquals(1, keys.size());
            if ("CALLBACK_SENT".equals(winner)) {
                assertEquals("SENT_OK", d.state);
                assertEquals(uuid + ":ENVIADO", keys.get(0));
            } else {
                assertEquals("UNCERTAIN_DISPATCH", d.state);
                assertEquals(uuid + ":UNCERTAIN_DISPATCH", keys.get(0));
            }
            assertEquals("SENT_OK", hAfter.findCallbacksForMessage(uuid).get(0).state);
            rec.log("E1 REOPEN scenario=" + scenario + " iter=" + iter + " winner=" + winner + " ok");
        } finally {
            hAfter.close();
        }
        return winner;
    }

    @Test
    public void e1_freeRace_twoContenders_repeated8() throws Exception {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F5E1A");
        int callbackWins = 0;
        int recoveryWins = 0;
        for (int iter = 0; iter < 8; iter++) {
            String winner = runIteration(rec, "2c", iter, 1);
            if ("CALLBACK_SENT".equals(winner)) callbackWins++; else recoveryWins++;
        }
        rec.log("E1 2c summary callbackWins=" + callbackWins + " recoveryWins=" + recoveryWins);
        assertTrue(callbackWins + recoveryWins == 8);
        rec.log("EVENTS " + rec.joined());
    }

    @Test
    public void e1_freeRace_fourContenders_repeated8() throws Exception {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F5E1B");
        int callbackWins = 0;
        int recoveryWins = 0;
        for (int iter = 0; iter < 8; iter++) {
            String winner = runIteration(rec, "4c", iter, 3);
            if ("CALLBACK_SENT".equals(winner)) callbackWins++; else recoveryWins++;
        }
        rec.log("E1 4c summary callbackWins=" + callbackWins + " recoveryWins=" + recoveryWins);
        assertTrue(callbackWins + recoveryWins == 8);
        rec.log("EVENTS " + rec.joined());
    }
}
