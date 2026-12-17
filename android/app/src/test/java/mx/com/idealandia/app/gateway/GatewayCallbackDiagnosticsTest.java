package mx.com.idealandia.app.gateway;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class GatewayCallbackDiagnosticsTest {

    private static SmsCallbackHandler.HandlerResult result(boolean handled, String code, String uuid,
                                                           String state, String kind, Integer part,
                                                           int resultCode, boolean present, boolean recovered,
                                                           boolean persisted, boolean enqueued, String errorKind) {
        return new SmsCallbackHandler.HandlerResult(handled, code, uuid, state, kind, part, resultCode,
                present, recovered, persisted, enqueued, errorKind);
    }

    @Test
    public void diagnosticLineContainsWhitelistedFieldsOnly() {
        SmsCallbackHandler.HandlerResult r = result(true, "SENT_OK", "uuid-secreto-no-debe-salir", "SENT_OK",
                "SENT", 0, -1, true, true, true, true, "NONE");
        String line = SmsCallbackReceiver.formatDiagnostic(r);
        assertTrue(line.contains("gw_callback"));
        assertTrue(line.contains("kind=SENT"));
        assertTrue(line.contains("resultCode=-1"));
        assertTrue(line.contains("partIndex=0"));
        assertTrue(line.contains("correlationPresent=true"));
        assertTrue(line.contains("correlationRecovered=true"));
        assertTrue(line.contains("callbackPersisted=true"));
        assertTrue(line.contains("reportEnqueued=true"));
        assertTrue(line.contains("handled=true"));
        assertTrue(line.contains("code=SENT_OK"));
        assertTrue(line.contains("dispatchState=SENT_OK"));
        assertTrue(line.contains("errorKind=NONE"));
        assertFalse(line.contains("uuid-secreto-no-debe-salir"));
        assertFalse(line.contains("correlation_id"));
        assertFalse(line.contains("mensaje_uuid"));
    }

    @Test
    public void diagnosticLineDistinguishesDuplicateAndDelivered() {
        SmsCallbackHandler.HandlerResult dup = result(true, "SENT_OK_DUPLICATE", "uuid-x", "SENT_OK",
                "SENT", 1, -1, true, true, true, true, "DUPLICATE");
        String line = SmsCallbackReceiver.formatDiagnostic(dup);
        assertTrue(line.contains("code=SENT_OK_DUPLICATE"));
        assertTrue(line.contains("errorKind=DUPLICATE"));

        SmsCallbackHandler.HandlerResult delivered = result(true, "DELIVERED_OK", "uuid-y", "DELIVERED_OK",
                "DELIVERED", 0, -1, true, true, true, true, "NONE");
        String deliveredLine = SmsCallbackReceiver.formatDiagnostic(delivered);
        assertTrue(deliveredLine.contains("kind=DELIVERED"));
        assertTrue(deliveredLine.contains("code=DELIVERED_OK"));
    }

    @Test
    public void diagnosticLineBoundsPartIndexAndSanitizesFreeText() {
        SmsCallbackHandler.HandlerResult wild = result(false, "CODIGO;CON_PUNTOS", "uuid-z", "estado raro",
                "OTRO", 5000, -99, false, false, false, false, "error raro");
        String line = SmsCallbackReceiver.formatDiagnostic(wild);
        assertTrue(line.contains("kind=UNKNOWN"));
        assertTrue(line.contains("partIndex=-1"));
        assertTrue(line.contains("code=UNKNOWN_CODE"));
        assertTrue(line.contains("dispatchState=-"));
        assertTrue(line.contains("errorKind=NONE"));
        assertFalse(line.contains("uuid-z"));
        assertFalse(line.contains("5000"));
    }

    @Test
    public void diagnosticLineHandlesNullResult() {
        String line = SmsCallbackReceiver.formatDiagnostic(null);
        assertTrue(line.contains("code=NO_RESULT"));
        assertTrue(line.contains("errorKind=UNEXPECTED_ERROR"));
        assertTrue(line.contains("correlationPresent=false"));
    }

    @Test
    public void handlerWithoutContextReportsUnknownCorrelationDiagnostics() {
        SmsCallbackHandler.HandlerResult r = SmsCallbackHandler.handle(null, "SENT", "corr-1", 2, -1, 1000L);
        assertFalse(r.handled);
        assertEquals("UNKNOWN_CORRELATION", r.code);
        assertEquals("UNKNOWN_CORRELATION", r.errorKind);
        assertTrue(r.correlationPresent);
        assertFalse(r.correlationRecovered);
        assertFalse(r.callbackPersisted);
        String line = SmsCallbackReceiver.formatDiagnostic(r);
        assertFalse(line.contains("corr-1"));
        assertTrue(line.contains("partIndex=2"));
    }

    @Test
    public void handlerWithoutCorrelationReportsNotPresent() {
        SmsCallbackHandler.HandlerResult r = SmsCallbackHandler.handle(null, "DELIVERED", null, 0, -1, 1000L);
        assertFalse(r.handled);
        assertFalse(r.correlationPresent);
        assertEquals("UNKNOWN_CORRELATION", r.errorKind);
    }

    @Test
    public void errorClassificationDistinguishesPermissionAndUnexpected() {
        assertEquals("PERMISSION_ERROR", SmsCallbackHandler.classifyError(new SecurityException("denied")));
        assertEquals("PERMISSION_ERROR", SmsCallbackReceiver.classify(new SecurityException("denied")));
        assertEquals("UNEXPECTED_ERROR", SmsCallbackHandler.classifyError(new IllegalStateException("boom")));
        assertEquals("UNEXPECTED_ERROR", SmsCallbackReceiver.classify(new RuntimeException("boom")));
    }
}
