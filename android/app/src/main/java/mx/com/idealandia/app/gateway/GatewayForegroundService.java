package mx.com.idealandia.app.gateway;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import androidx.core.app.NotificationCompat;

public class GatewayForegroundService extends Service {

    public static final String ACTION_START = "mx.com.idealandia.app.gateway.START_AUTONOMOUS";
    public static final String ACTION_STOP = "mx.com.idealandia.app.gateway.STOP_AUTONOMOUS";
    public static final String CHANNEL_ID = "gateway_sms_autonomous";
    private static final int NOTIFICATION_ID = 4101;

    private GatewayDispatchCoordinator coordinator;

    public static Intent createStartIntent(Context context) {
        Intent intent = new Intent(context, GatewayForegroundService.class);
        intent.setAction(ACTION_START);
        return intent;
    }

    public static Intent createStopIntent(Context context) {
        Intent intent = new Intent(context, GatewayForegroundService.class);
        intent.setAction(ACTION_STOP);
        return intent;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        coordinator = GatewayDispatchCoordinator.getInstance(this);
        createNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            if (coordinator != null) {
                coordinator.stopAutonomousService();
            }
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }
        startForegroundWithNotification();
        if (!isAutonomousEnabled()) {
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }
        GatewayDispatchCoordinator.Snapshot snapshot = coordinator != null
                ? coordinator.startAutonomousService()
                : null;
        if (snapshot == null || !snapshot.enabled) {
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        if (coordinator != null) {
            coordinator.stopAutonomousLoopInstance();
            // Cierre del propietario: detiene el loop, espera operaciones en curso
            // y cierra la instancia SQLite compartida solo si es seguro. Si hay una
            // operacion atascada, close() aborta sin cerrar (la BD sigue abierta).
            coordinator.close();
        }
        super.onDestroy();
    }

    private boolean isAutonomousEnabled() {
        try {
            return new GatewayConfigStore(this).isGatewayServiceEnabled();
        } catch (RuntimeException e) {
            return false;
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void startForegroundWithNotification() {
        Notification notification = buildNotification();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private Notification buildNotification() {
        String text = "Servicio autónomo Gateway SMS en ejecución.";
        try {
            if (coordinator != null) {
                GatewayDispatchCoordinator.Snapshot snapshot = coordinator.getSnapshot();
                if (snapshot != null && snapshot.state != null && !snapshot.state.isEmpty()) {
                    text = "Gateway SMS autónomo: " + snapshot.state;
                }
            }
        } catch (RuntimeException ignored) {
        }
        int smallIcon = getApplicationInfo().icon != 0
                ? getApplicationInfo().icon
                : android.R.drawable.ic_dialog_info;
        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(smallIcon)
                .setContentTitle("Idealandia Gateway SMS")
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .build();
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null || manager.getNotificationChannel(CHANNEL_ID) != null) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Gateway SMS autónomo",
                NotificationManager.IMPORTANCE_LOW
        );
        channel.setDescription("Mantiene activo el servicio autónomo de despacho SMS de Idealandia.");
        channel.setSound(null, null);
        manager.createNotificationChannel(channel);
    }
}
