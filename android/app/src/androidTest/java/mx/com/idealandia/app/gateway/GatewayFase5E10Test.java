package mx.com.idealandia.app.gateway;

import android.content.Context;

import androidx.test.core.app.ApplicationProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.util.Collections;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

/**
 * Fase 5-E (E10): limites temporales exactos D1 con reloj inyectado (nowMs).
 * PREPARING_SEND: 14999 no vence, 15000 vence. SENT_INVOKED: 109999 no, 110000 si.
 */
@RunWith(AndroidJUnit4.class)
public class GatewayFase5E10Test {

    private Context baseContext;
    private File tempDbFile;
    private GatewayFase5Support.TempDbContext tempContext;

    @Before
    public void setUp() {
        baseContext = ApplicationProvider.getApplicationContext();
        tempDbFile = new File(baseContext.getCacheDir(), "gw-f5e10-test.db");
        GatewayFase5Support.deleteDbFiles(tempDbFile);
        tempContext = new GatewayFase5Support.TempDbContext(baseContext, tempDbFile);
    }

    @After
    public void tearDown() {
        GatewayFase5Support.deleteDbFiles(tempDbFile);
    }

    private void assertReopen(GatewayLocalDb db, String uuid, String expectedState, int expectedOutboxRows) {
        GatewayLocalDb.DispatchRecord d = db.findDispatchRecord(uuid);
        assertNotNull(d);
        assertEquals(expectedState, d.state);
        assertEquals(expectedOutboxRows, db.findOutboxRecordsForMessage(uuid).size());
        if (expectedOutboxRows > 0) {
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"),
                    GatewayFase5Support.outboxKeys(db, uuid));
        }
    }

    @Test
    public void e10_preparingBoundaries_14999notStale_15000stale() {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F5E10A");
        String uuid = "uuid-f5e10-prep";
        long t0 = 1000L;
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        GatewayLocalDb hRec = new GatewayLocalDb(tempContext);
        try {
            GatewayFase5Support.seedPreparing(hMain, uuid, t0);
            GatewayDispatchCoordinator coordinator = GatewayFase5Support.newRecoveryCoordinator(
                    tempContext, new GatewayFase5Support.PlainReader(hRec));

            GatewayDispatchCoordinator.D1RecoveryResult r1 = coordinator.recoverStaleDispatchIfExpired(uuid, t0 + 14999L);
            rec.log("E10 PREPARING age=14999 outcome=" + r1.outcome);
            assertEquals("NOT_STALE", r1.outcome);
            assertFalse(r1.transitioned);
            assertEquals("PREPARING_SEND", hMain.findDispatchRecord(uuid).state);
            assertEquals(0, hMain.findOutboxRecordsForMessage(uuid).size());

            GatewayDispatchCoordinator.D1RecoveryResult r2 = coordinator.recoverStaleDispatchIfExpired(uuid, t0 + 15000L);
            rec.log("E10 PREPARING age=15000 outcome=" + r2.outcome + " transitioned=" + r2.transitioned
                    + " enqueued=" + r2.reportEnqueued);
            assertEquals("RECOVERED", r2.outcome);
            assertTrue(r2.transitioned);
            assertTrue(r2.reportEnqueued);
            assertTrue(r2.stale);
            assertEquals("UNCERTAIN_DISPATCH", hMain.findDispatchRecord(uuid).state);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"),
                    GatewayFase5Support.outboxKeys(hMain, uuid));

            // Segunda recuperacion: idempotente, sin transicion ni filas nuevas.
            GatewayDispatchCoordinator.D1RecoveryResult r3 = coordinator.recoverStaleDispatchIfExpired(uuid, t0 + 16000L);
            rec.log("E10 PREPARING second outcome=" + r3.outcome);
            assertEquals("ALREADY_TERMINAL", r3.outcome);
            assertFalse(r3.transitioned);
            assertEquals(1, hMain.findOutboxRecordsForMessage(uuid).size());
        } finally {
            GatewayFase5Support.closeQuietly(hRec);
            GatewayFase5Support.closeQuietly(hMain);
        }
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            assertReopen(hAfter, uuid, "UNCERTAIN_DISPATCH", 1);
            rec.log("E10 PREPARING REOPEN ok");
        } finally {
            hAfter.close();
        }
        rec.log("E10A EVENTS " + rec.joined());
    }

    @Test
    public void e10_sentInvokedBoundaries_109999notStale_110000stale() {
        GatewayFase5Support.Recorder rec = new GatewayFase5Support.Recorder("F5E10B");
        String uuid = "uuid-f5e10-sent";
        long t0 = 1100L; // updated_at de SENT_INVOKED en seedSentInvoked
        GatewayLocalDb hMain = new GatewayLocalDb(tempContext);
        GatewayLocalDb hRec = new GatewayLocalDb(tempContext);
        try {
            GatewayFase5Support.seedSentInvoked(hMain, uuid, t0);
            GatewayDispatchCoordinator coordinator = GatewayFase5Support.newRecoveryCoordinator(
                    tempContext, new GatewayFase5Support.PlainReader(hRec));

            GatewayDispatchCoordinator.D1RecoveryResult r1 = coordinator.recoverStaleDispatchIfExpired(uuid, t0 + 109999L);
            rec.log("E10 SENT_INVOKED age=109999 outcome=" + r1.outcome);
            assertEquals("NOT_STALE", r1.outcome);
            assertFalse(r1.transitioned);
            assertEquals("SENT_INVOKED", hMain.findDispatchRecord(uuid).state);
            assertEquals(0, hMain.findOutboxRecordsForMessage(uuid).size());

            GatewayDispatchCoordinator.D1RecoveryResult r2 = coordinator.recoverStaleDispatchIfExpired(uuid, t0 + 110000L);
            rec.log("E10 SENT_INVOKED age=110000 outcome=" + r2.outcome + " transitioned=" + r2.transitioned
                    + " enqueued=" + r2.reportEnqueued);
            assertEquals("RECOVERED", r2.outcome);
            assertTrue(r2.transitioned);
            assertTrue(r2.reportEnqueued);
            assertEquals("UNCERTAIN_DISPATCH", hMain.findDispatchRecord(uuid).state);
            assertEquals(Collections.singletonList(uuid + ":UNCERTAIN_DISPATCH"),
                    GatewayFase5Support.outboxKeys(hMain, uuid));

            GatewayDispatchCoordinator.D1RecoveryResult r3 = coordinator.recoverStaleDispatchIfExpired(uuid, t0 + 111000L);
            rec.log("E10 SENT_INVOKED second outcome=" + r3.outcome);
            assertEquals("ALREADY_TERMINAL", r3.outcome);
            assertFalse(r3.transitioned);
            assertEquals(1, hMain.findOutboxRecordsForMessage(uuid).size());
        } finally {
            GatewayFase5Support.closeQuietly(hRec);
            GatewayFase5Support.closeQuietly(hMain);
        }
        GatewayLocalDb hAfter = new GatewayLocalDb(tempContext);
        try {
            assertReopen(hAfter, uuid, "UNCERTAIN_DISPATCH", 1);
            rec.log("E10 SENT_INVOKED REOPEN ok");
        } finally {
            hAfter.close();
        }
        rec.log("E10B EVENTS " + rec.joined());
    }

    @Test
    public void e10_thresholdConstantsAndStaticBoundaries() {
        assertEquals(15000L, GatewayDispatchCoordinator.D1_PREPARING_TIMEOUT_MS);
        assertEquals(110000L, GatewayDispatchCoordinator.D1_TIMEOUT_MS);
        assertEquals(15000L, GatewayDispatchCoordinator.d1ThresholdMs("PREPARING_SEND"));
        assertEquals(110000L, GatewayDispatchCoordinator.d1ThresholdMs("SENT_INVOKED"));

        GatewayLocalDb.DispatchRecord prep = new GatewayLocalDb.DispatchRecord();
        prep.state = "PREPARING_SEND";
        prep.updatedAtMs = 1000L;
        assertFalse(GatewayDispatchCoordinator.isStaleForD1(prep, 1000L + 14999L));
        assertTrue(GatewayDispatchCoordinator.isStaleForD1(prep, 1000L + 15000L));
        assertEquals(16000L, GatewayDispatchCoordinator.d1DeadlineMs(prep));

        GatewayLocalDb.DispatchRecord sent = new GatewayLocalDb.DispatchRecord();
        sent.state = "SENT_INVOKED";
        sent.updatedAtMs = 1100L;
        assertFalse(GatewayDispatchCoordinator.isStaleForD1(sent, 1100L + 109999L));
        assertTrue(GatewayDispatchCoordinator.isStaleForD1(sent, 1100L + 110000L));
        assertEquals(111100L, GatewayDispatchCoordinator.d1DeadlineMs(sent));
    }
}
