package fr.poshaa.vital;

import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

/**
 * Service d'arrière-plan du jeûne en cours.
 *
 * Il ne fait rien : il porte la notification. Sa seule raison d'être est le
 * classement d'Android. Le comparateur du système place les notifications
 * colorisées avant la messagerie, les contacts et l'égalité d'importance — mais
 * il ne considère une carte colorisée que si l'application a un service au
 * premier plan (`isColorized()` exige le drapeau FGS ou une promotion active).
 * Sans ce service, demander une couleur ne changerait rien.
 *
 * Il ne réveille pas l'appareil : aucune alarme, aucun verrou, aucune boucle.
 * Le minuteur reste rendu par le système, et la page se rafraîchit sur ses
 * propres alarmes.
 */
public class FastService extends Service {

    static final String ACTION_START = "fr.poshaa.vital.FAST_SERVICE_START";
    static final String ACTION_STOP = "fr.poshaa.vital.FAST_SERVICE_STOP";

    private static boolean running;

    static boolean isRunning() {
        return running;
    }

    /**
     * Démarrage au mieux. Android refuse de lancer un service au premier plan
     * depuis l'arrière-plan : si c'est refusé, le minuteur continue simplement
     * sans le palier colorisé, ce qui n'a rien de bloquant.
     */
    static void start(Context ctx) {
        try {
            Intent i = new Intent(ctx, FastService.class).setAction(ACTION_START);
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i);
            else ctx.startService(i);
        } catch (Exception ignored) { }
    }

    static void stop(Context ctx) {
        try {
            ctx.stopService(new Intent(ctx, FastService.class));
        } catch (Exception ignored) { }
        running = false;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopForegroundCompat();
            stopSelf();
            running = false;
            return START_NOT_STICKY;
        }

        android.app.Notification n = FastNotifier.build(this);
        if (n == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        foreground(n);
        running = true;
        return START_STICKY;
    }

    /** `startForeground` exige un type déclaré à partir d'Android 10, et le bon. */
    private void foreground(android.app.Notification n) {
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(FastNotifier.ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else if (Build.VERSION.SDK_INT >= 29) {
                startForeground(FastNotifier.ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_NONE);
            } else {
                startForeground(FastNotifier.ID, n);
            }
        } catch (Exception e) {
            stopSelf();
        }
    }

    private void stopForegroundCompat() {
        try {
            if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE);
            else stopForeground(true);
        } catch (Exception ignored) { }
    }

    @Override
    public void onDestroy() {
        running = false;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
