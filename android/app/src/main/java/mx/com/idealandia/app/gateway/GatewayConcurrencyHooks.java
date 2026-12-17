package mx.com.idealandia.app.gateway;

final class GatewayConcurrencyHooks {

    interface Listener {
        default void afterRecordCallback() {
        }

        default void beforeStateCas() {
        }

        default void beforeEnqueueInsert() {
        }
    }

    private static volatile Listener listener;

    private GatewayConcurrencyHooks() {
    }

    static void setListener(Listener newListener) {
        listener = newListener;
    }

    static boolean isHookInstalled() {
        return listener != null;
    }

    static void afterRecordCallback() {
        Listener current = listener;
        if (current != null) {
            current.afterRecordCallback();
        }
    }

    static void beforeStateCas() {
        Listener current = listener;
        if (current != null) {
            current.beforeStateCas();
        }
    }

    static void beforeEnqueueInsert() {
        Listener current = listener;
        if (current != null) {
            current.beforeEnqueueInsert();
        }
    }
}
