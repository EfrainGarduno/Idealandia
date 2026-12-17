package mx.com.idealandia.app.gateway;

import org.junit.Test;

import java.util.Arrays;
import java.util.Collections;

import static org.junit.Assert.*;

public class SimValidatorTest {

    private SimValidator.AuthorizedSimProfile buildBaitProfile() {
        SimValidator.AuthorizedSimProfile p = new SimValidator.AuthorizedSimProfile();
        p.identityMode = "CARD_ID";
        p.simIdentityEpoch = 1;
        p.cardId = 10;
        p.isEmbedded = false;
        p.carrierId = 2476;
        p.mcc = "334";
        p.mnc = "140";
        p.mccMnc = "334140";
        p.slotIndex = 0;
        p.subId = 13;
        p.requiresRevalidation = false;
        return p;
    }

    private SimValidator.SimTelemetry buildBaitTelemetry() {
        SimValidator.SimTelemetry t = new SimValidator.SimTelemetry();
        t.slotIndex = 0;
        t.carrierId = 2476;
        t.subId = 13;
        t.cardId = 10;
        t.carrier = "BAIT";
        t.mcc = "334";
        t.mnc = "140";
        t.mccMnc = "334140";
        t.isEmbedded = false;
        t.loaded = true;
        t.simState = "READY";
        return t;
    }

    private SimValidator.SimTelemetry buildGaneEsim() {
        SimValidator.SimTelemetry t = new SimValidator.SimTelemetry();
        t.slotIndex = 1;
        t.carrierId = 2469;
        t.subId = 2;
        t.cardId = 0;
        t.carrier = "GANE";
        t.mcc = "334";
        t.mnc = "140";
        t.mccMnc = "334140";
        t.isEmbedded = true;
        t.loaded = true;
        t.simState = "READY";
        return t;
    }

    @Test
    public void identifiesAuthorizedPhysicalBait() {
        SimValidator.ValidationResult r = SimValidator.resolveAndVerify(
                Arrays.asList(buildBaitTelemetry(), buildGaneEsim()),
                buildBaitProfile(),
                1
        );
        assertTrue(r.ok);
        assertEquals("OK", r.code);
        assertNotNull(r.matchedSim);
        assertEquals(10, r.matchedSim.cardId);
    }

    @Test
    public void rejectsGaneEsimWithoutFallback() {
        SimValidator.ValidationResult r = SimValidator.resolveAndVerify(
                Collections.singletonList(buildGaneEsim()),
                buildBaitProfile(),
                1
        );
        assertFalse(r.ok);
        assertEquals("SIM_EMBEDDED_REJECTED", r.code);
    }

    @Test
    public void rejectsDifferentPhysicalSimByCardId() {
        SimValidator.SimTelemetry secondBait = buildBaitTelemetry();
        secondBait.cardId = 11;
        secondBait.subId = 14;
        SimValidator.ValidationResult r = SimValidator.resolveAndVerify(
                Collections.singletonList(secondBait),
                buildBaitProfile(),
                1
        );
        assertFalse(r.ok);
        assertEquals("SIM_CARD_ID_MISMATCH", r.code);
    }

    @Test
    public void rejectsUnverifiedAndRevalidationRequired() {
        SimValidator.AuthorizedSimProfile unv = buildBaitProfile();
        unv.identityMode = "UNVERIFIED";
        SimValidator.ValidationResult r1 = SimValidator.resolveAndVerify(
                Collections.singletonList(buildBaitTelemetry()),
                unv,
                1
        );
        assertFalse(r1.ok);
        assertEquals("SIM_IDENTITY_UNVERIFIED", r1.code);

        SimValidator.AuthorizedSimProfile reval = buildBaitProfile();
        reval.requiresRevalidation = true;
        SimValidator.ValidationResult r2 = SimValidator.resolveAndVerify(
                Collections.singletonList(buildBaitTelemetry()),
                reval,
                1
        );
        assertFalse(r2.ok);
        assertEquals("SIM_REVALIDATION_REQUIRED", r2.code);
    }

    @Test
    public void acceptsSameCardIdWithDifferentSubIdAndResolvesCurrentSubId() {
        SimValidator.SimTelemetry changedSub = buildBaitTelemetry();
        changedSub.subId = 14;
        SimValidator.ValidationResult r = SimValidator.resolveAndVerify(
                Collections.singletonList(changedSub),
                buildBaitProfile(),
                1
        );
        assertTrue(r.ok);
        assertEquals("OK_SUB_ID_UPDATED", r.code);
        assertNotNull(r.matchedSim);
        assertEquals(14, r.matchedSim.subId);
        assertEquals(10, r.matchedSim.cardId);
    }

    @Test
    public void rejectsEpochMismatch() {
        SimValidator.ValidationResult r = SimValidator.resolveAndVerify(
                Collections.singletonList(buildBaitTelemetry()),
                buildBaitProfile(),
                2
        );
        assertFalse(r.ok);
        assertEquals("SIM_EPOCH_MISMATCH", r.code);
    }

    @Test
    public void sanitizesSecretsFromErrors() {
        RuntimeException ex = new RuntimeException("Fallo con Bearer gw1_secretToken123456 y gwe_enroll987654");
        String safe = GatewayConfigStore.sanitizeErrorMessage(ex);
        assertFalse(safe.contains("gw1_secretToken123456"));
        assertFalse(safe.contains("gwe_enroll987654"));
        assertTrue(safe.contains("[REDACTED]"));
    }
}
