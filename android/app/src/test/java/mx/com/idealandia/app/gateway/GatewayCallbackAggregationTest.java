package mx.com.idealandia.app.gateway;

import org.junit.Test;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import static org.junit.Assert.assertEquals;

public class GatewayCallbackAggregationTest {

    private static GatewayLocalDb.CallbackRecord part(String state) {
        GatewayLocalDb.CallbackRecord r = new GatewayLocalDb.CallbackRecord();
        r.state = state;
        return r;
    }

    private static List<GatewayLocalDb.CallbackRecord> parts(String... states) {
        java.util.List<GatewayLocalDb.CallbackRecord> out = new java.util.ArrayList<>();
        for (String s : states) out.add(part(s));
        return out;
    }

    @Test
    public void allPartsSentOk_aggregatesSentOk() {
        assertEquals(SmsCallbackHandler.AggregateOutcome.SENT_OK_ALL,
                SmsCallbackHandler.evaluateAggregate(parts("SENT_OK", "SENT_OK")));
    }

    @Test
    public void onePartSentFailed_aggregatesSentFailed() {
        assertEquals(SmsCallbackHandler.AggregateOutcome.SENT_FAILED_ANY,
                SmsCallbackHandler.evaluateAggregate(parts("SENT_OK", "SENT_FAILED")));
    }

    @Test
    public void allPartsDeliveredOk_aggregatesDeliveredOk() {
        assertEquals(SmsCallbackHandler.AggregateOutcome.DELIVERED_OK_ALL,
                SmsCallbackHandler.evaluateAggregate(parts("DELIVERED_OK", "DELIVERED_OK")));
    }

    @Test
    public void deliveredFailedAfterSent_aggregatesDeliveredFailed() {
        assertEquals(SmsCallbackHandler.AggregateOutcome.DELIVERED_FAILED_ANY,
                SmsCallbackHandler.evaluateAggregate(parts("DELIVERED_FAILED", "SENT_OK")));
    }

    @Test
    public void pendingPart_waits() {
        assertEquals(SmsCallbackHandler.AggregateOutcome.WAITING,
                SmsCallbackHandler.evaluateAggregate(parts("SENT_OK", "PENDING_SENT")));
    }

    @Test
    public void emptyOrNull_waits() {
        assertEquals(SmsCallbackHandler.AggregateOutcome.WAITING,
                SmsCallbackHandler.evaluateAggregate(Collections.<GatewayLocalDb.CallbackRecord>emptyList()));
        assertEquals(SmsCallbackHandler.AggregateOutcome.WAITING,
                SmsCallbackHandler.evaluateAggregate(null));
    }

    @Test
    public void singlePartSentOk_aggregatesSentOk() {
        assertEquals(SmsCallbackHandler.AggregateOutcome.SENT_OK_ALL,
                SmsCallbackHandler.evaluateAggregate(parts("SENT_OK")));
    }
}
