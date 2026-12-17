package mx.com.idealandia.app.gateway;

import android.app.Activity;
import android.app.PendingIntent;

import org.junit.Test;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import static org.junit.Assert.*;

public class AndroidSmsTransportTest {

    private static SimValidator.SimTelemetry baitPhysical(int subId) {
        SimValidator.SimTelemetry s = new SimValidator.SimTelemetry();
        s.slotIndex = 0;
        s.carrierId = 2476;
        s.subId = subId;
        s.cardId = 10;
        s.mccMnc = "334140";
        s.isEmbedded = false;
        s.loaded = true;
        return s;
    }

    private static SimValidator.SimTelemetry ganeEsim(int subId) {
        SimValidator.SimTelemetry s = new SimValidator.SimTelemetry();
        s.slotIndex = 1;
        s.carrierId = 9999;
        s.subId = subId;
        s.cardId = 0;
        s.mccMnc = "334020";
        s.isEmbedded = true;
        s.loaded = true;
        return s;
    }

    private static SimValidator.AuthorizedSimProfile authorizedProfile() {
        SimValidator.AuthorizedSimProfile p = new SimValidator.AuthorizedSimProfile();
        p.identityMode = "CARD_ID";
        p.cardId = 10;
        p.isEmbedded = false;
        p.carrierId = 2476;
        p.mcc = "334";
        p.mnc = "140";
        p.mccMnc = "334140";
        p.slotIndex = 0;
        p.simIdentityEpoch = 7;
        p.subId = -1;
        p.requiresRevalidation = false;
        return p;
    }

    private static class MockSmsSender implements AndroidSmsTransport.SmsSender {
        int singleCalls = 0;
        int multipartCalls = 0;
        int lastSubId = -1;
        boolean throwOnSend = false;

        @Override
        public ArrayList<String> divideMessage(String body) {
            if (body.length() > 160) {
                return new ArrayList<>(Arrays.asList(body.substring(0, 160), body.substring(160)));
            }
            return new ArrayList<>(Collections.singletonList(body));
        }

        @Override
        public void sendSingle(int subId, String destinationE164, String body, PendingIntent sentIntent, PendingIntent deliveredIntent) {
            if (throwOnSend) throw new RuntimeException("SMS_MANAGER_ERROR");
            singleCalls++;
            lastSubId = subId;
        }

        @Override
        public void sendMultipart(int subId, String destinationE164, ArrayList<String> parts, ArrayList<PendingIntent> sentIntents, ArrayList<PendingIntent> deliveredIntents) {
            if (throwOnSend) throw new RuntimeException("SMS_MANAGER_MULTIPART_ERROR");
            multipartCalls++;
            lastSubId = subId;
        }
    }

    private static class RecordingCorrelationStore implements AndroidSmsTransport.CorrelationStore {
        final List<String> created = new ArrayList<>();
        boolean result = true;

        @Override
        public boolean createCorrelation(String correlationId, String mensajeUuid, int partIndex, int totalParts,
                                         String leaseToken, int subIdUsado, long nowMs) {
            created.add(correlationId + ":" + mensajeUuid + ":" + partIndex + "/" + totalParts + ":" + leaseToken + ":" + subIdUsado);
            return result;
        }
    }

    @Test
    public void testPhysicalBaitSelectedAndSingleSent() throws Exception {
        MockSmsSender sender = new MockSmsSender();
        List<SimValidator.SimTelemetry> sims = Arrays.asList(ganeEsim(14), baitPhysical(13));
        AndroidSmsTransport transport = new AndroidSmsTransport(null, () -> true, () -> sims, sender);

        transport.sendForMessage(13, "+525500000099", "Mensaje de prueba", authorizedProfile(), "msg-uuid-1", "lease-1");
        assertEquals(1, sender.singleCalls);
        assertEquals(0, sender.multipartCalls);
        assertEquals(13, sender.lastSubId);
    }

    @Test
    public void testRejectsEsimAndOtherSimWithoutFallback() {
        MockSmsSender sender = new MockSmsSender();
        List<SimValidator.SimTelemetry> sims = Collections.singletonList(ganeEsim(14));
        AndroidSmsTransport transport = new AndroidSmsTransport(null, () -> true, () -> sims, sender);

        try {
            transport.sendForMessage(14, "+525500000099", "Hola", authorizedProfile(), "msg-uuid-2", "lease-2");
            fail("Debe rechazar eSIM");
        } catch (SequentialDispatchEngine.PreSendException e) {
            assertEquals("SIM_EMBEDDED_REJECTED", e.errorCode);
            assertFalse(e.retryable);
        } catch (Exception e) {
            fail("Excepción inesperada: " + e);
        }
        assertEquals(0, sender.singleCalls);
    }

    @Test
    public void testRejectsMissingSubId() {
        MockSmsSender sender = new MockSmsSender();
        AndroidSmsTransport transport = new AndroidSmsTransport(null, () -> true, () -> Collections.singletonList(baitPhysical(13)), sender);
        try {
            transport.sendForMessage(0, "+525500000099", "Hola", authorizedProfile(), "msg-uuid-3", "lease-3");
            fail("Debe rechazar subId <= 0");
        } catch (SequentialDispatchEngine.PreSendException e) {
            assertEquals("INVALID_SUB_ID", e.errorCode);
        } catch (Exception e) {
            fail("Excepción inesperada: " + e);
        }
    }

    @Test
    public void testRejectsDeniedPermission() {
        MockSmsSender sender = new MockSmsSender();
        AndroidSmsTransport transport = new AndroidSmsTransport(null, () -> false, () -> Collections.singletonList(baitPhysical(13)), sender);
        try {
            transport.sendForMessage(13, "+525500000099", "Hola", authorizedProfile(), "msg-uuid-4", "lease-4");
            fail("Debe rechazar permiso SEND_SMS denegado");
        } catch (SequentialDispatchEngine.PreSendException e) {
            assertEquals("SMS_PERMISSION_DENIED", e.errorCode);
        } catch (Exception e) {
            fail("Excepción inesperada: " + e);
        }
    }

    @Test
    public void testMultipartMessage() throws Exception {
        MockSmsSender sender = new MockSmsSender();
        AndroidSmsTransport transport = new AndroidSmsTransport(null, () -> true, () -> Collections.singletonList(baitPhysical(13)), sender);
        String longBody = new String(new char[200]).replace('\0', 'A');
        transport.sendForMessage(13, "+525500000099", longBody, authorizedProfile(), "msg-uuid-5", "lease-5");
        assertEquals(0, sender.singleCalls);
        assertEquals(1, sender.multipartCalls);
    }

    @Test
    public void testSmsManagerErrorPropagates() {
        MockSmsSender sender = new MockSmsSender();
        sender.throwOnSend = true;
        AndroidSmsTransport transport = new AndroidSmsTransport(null, () -> true, () -> Collections.singletonList(baitPhysical(13)), sender);
        try {
            transport.sendForMessage(13, "+525500000099", "Hola", authorizedProfile(), "msg-uuid-6", "lease-6");
            fail("Debe propagar error de SmsManager");
        } catch (Exception e) {
            assertTrue(e.getMessage().contains("SMS_MANAGER_ERROR"));
        }
    }

    @Test
    public void testSentAndDeliveredCallbacks() {
        assertEquals(AndroidSmsTransport.CallbackOutcome.SENT_OK, AndroidSmsTransport.evaluateSentCallback(Activity.RESULT_OK));
        assertEquals(AndroidSmsTransport.CallbackOutcome.SENT_FAILED, AndroidSmsTransport.evaluateSentCallback(Activity.RESULT_CANCELED));
        assertEquals(AndroidSmsTransport.CallbackOutcome.DELIVERED_OK, AndroidSmsTransport.evaluateDeliveredCallback(Activity.RESULT_OK));
        assertEquals(AndroidSmsTransport.CallbackOutcome.DELIVERED_FAILED, AndroidSmsTransport.evaluateDeliveredCallback(Activity.RESULT_CANCELED));
        assertEquals(AndroidSmsTransport.CallbackOutcome.UNCERTAIN_CALLBACK_TIMEOUT, AndroidSmsTransport.evaluateDeliveredCallback(null));
    }

    @Test
    public void testCorrelationPersistFailureBlocksBeforeSmsManager() {
        MockSmsSender sender = new MockSmsSender();
        RecordingCorrelationStore store = new RecordingCorrelationStore();
        store.result = false;
        AndroidSmsTransport transport = new AndroidSmsTransport(null, () -> true,
                () -> Collections.singletonList(baitPhysical(13)), sender, store);
        try {
            transport.sendForMessage(13, "+525500000099", "Hola", authorizedProfile(), "msg-uuid-7", "lease-7");
            fail("Debe bloquear si no persiste la correlación");
        } catch (SequentialDispatchEngine.PreSendException e) {
            assertEquals("CORRELATION_PERSIST_FAILED", e.errorCode);
            assertFalse(e.retryable);
        } catch (Exception e) {
            fail("Excepción inesperada: " + e);
        }
        assertEquals(0, sender.singleCalls);
        assertEquals(0, sender.multipartCalls);
        assertEquals(1, store.created.size());
    }

    @Test
    public void testCorrelationCreatedForEveryMultipartPart() throws Exception {
        MockSmsSender sender = new MockSmsSender();
        RecordingCorrelationStore store = new RecordingCorrelationStore();
        AndroidSmsTransport transport = new AndroidSmsTransport(null, () -> true,
                () -> Collections.singletonList(baitPhysical(13)), sender, store);
        String longBody = new String(new char[200]).replace('\0', 'B');
        transport.sendForMessage(13, "+525500000099", longBody, authorizedProfile(), "msg-uuid-8", "lease-8");
        assertEquals(1, sender.multipartCalls);
        assertEquals(2, store.created.size());
        assertTrue(store.created.get(0).contains("msg-uuid-8:0/2:lease-8:13"));
        assertTrue(store.created.get(1).contains("msg-uuid-8:1/2:lease-8:13"));
        assertEquals(store.created.get(0).split(":")[0], store.created.get(1).split(":")[0]);
    }

    @Test
    public void testAuthorizedProfileMismatchRejectedWithoutFallback() {
        MockSmsSender sender = new MockSmsSender();
        AndroidSmsTransport transport = new AndroidSmsTransport(null, () -> true,
                () -> Collections.singletonList(baitPhysical(13)), sender);
        SimValidator.AuthorizedSimProfile otherProfile = authorizedProfile();
        otherProfile.cardId = 999;
        try {
            transport.sendForMessage(13, "+525500000099", "Hola", otherProfile, "msg-uuid-9", "lease-9");
            fail("Debe rechazar perfil distinto al observado");
        } catch (SequentialDispatchEngine.PreSendException e) {
            assertEquals("SIM_CARD_ID_MISMATCH", e.errorCode);
        } catch (Exception e) {
            fail("Excepción inesperada: " + e);
        }
        assertEquals(0, sender.singleCalls);
    }

    @Test
    public void testLegacySendWithoutProfileRejected() {
        MockSmsSender sender = new MockSmsSender();
        AndroidSmsTransport transport = new AndroidSmsTransport(null, () -> true,
                () -> Collections.singletonList(baitPhysical(13)), sender);
        try {
            transport.send(13, "+525500000099", "Hola");
            fail("El envío sin perfil autorizado debe rechazarse");
        } catch (SequentialDispatchEngine.PreSendException e) {
            assertEquals("AUTHORIZED_SIM_PROFILE_REQUIRED", e.errorCode);
        } catch (Exception e) {
            fail("Excepción inesperada: " + e);
        }
        assertEquals(0, sender.singleCalls);
    }
}
