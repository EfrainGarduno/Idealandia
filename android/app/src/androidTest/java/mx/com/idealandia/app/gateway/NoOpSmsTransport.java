package mx.com.idealandia.app.gateway;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Transporte SMS simulado exclusivo para androidTest.
 * Nunca importa ni invoca android.telephony.SmsManager.
 */
public class NoOpSmsTransport implements SequentialDispatchEngine.SmsTransport {

    public static class RecordedSend {
        public final int subId;
        public final String destinationE164;
        public final String body;

        public RecordedSend(int subId, String destinationE164, String body) {
            this.subId = subId;
            this.destinationE164 = destinationE164;
            this.body = body;
        }
    }

    private final List<RecordedSend> recorded = new ArrayList<>();
    private final boolean shouldFail;

    public NoOpSmsTransport(boolean shouldFail) {
        this.shouldFail = shouldFail;
    }

    @Override
    public synchronized void send(int subId, String destinationE164, String body) throws Exception {
        if (shouldFail) {
            throw new SequentialDispatchEngine.PreSendException(
                    "NOOP_SIMULATED_FAILURE",
                    "Fallo simulado de NoOpSmsTransport sin fallback a SmsManager",
                    false
            );
        }
        recorded.add(new RecordedSend(subId, destinationE164, body));
    }

    public synchronized List<RecordedSend> getRecorded() {
        return Collections.unmodifiableList(new ArrayList<>(recorded));
    }
}
