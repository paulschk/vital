package fr.poshaa.vital;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;

import java.util.Calendar;

/**
 * Notification persistante du jeûne en cours.
 *
 * Le minuteur est rendu par le système (`setUsesChronometer` + `setWhen`) : il
 * avance sans réveiller l'app. Seul le libellé de phase change, aux frontières
 * 4 h / 12 h / 16 h / 24 h — quatre alarmes par jeûne, pas un service permanent.
 */
public final class FastNotifier {

    static final int ID = 1001;
    /* Nouvel identifiant de canal : l'importance d'un canal est figée à sa
       création, on ne peut pas promouvoir « fast_ongoing » en HIGH. */
    static final String CHANNEL = "fast_live";
    static final String P_START = "fast_notif_start";
    static final String P_TARGET = "fast_notif_target";

    private FastNotifier() { }

    static void ensureChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null) return;
        // Ancien canal (importance LOW), devenu inutile : on le retire pour ne pas
        // laisser deux réglages concurrents dans les paramètres système.
        if (nm.getNotificationChannel("fast_ongoing") != null) {
            nm.deleteNotificationChannel("fast_ongoing");
        }
        if (nm.getNotificationChannel(CHANNEL) != null) return;
        NotificationChannel ch = new NotificationChannel(
                CHANNEL, "Jeûne en cours", NotificationManager.IMPORTANCE_HIGH);
        ch.setDescription("Minuteur et phase du jeûne en cours");
        ch.setShowBadge(false);
        // Silencieux malgré l'importance haute : on veut le classement en tête,
        // pas une sonnerie à chaque changement de phase.
        ch.setSound(null, null);
        ch.enableVibration(false);
        ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(ch);
    }

    /** Les mêmes paliers que l'interface. */
    static String phaseFor(double hours) {
        if (hours < 4) return "Digestion";
        if (hours < 12) return "Post-absorptif";
        if (hours < 16) return "Lipolyse";
        if (hours < 24) return "Cétose";
        return "Jeûne prolongé";
    }

    static double nextBoundary(double hours) {
        double[] edges = {4, 12, 16, 24};
        for (double e : edges) if (e > hours) return e;
        return hours + 4;
    }

    static void show(Context ctx, long startMs, double targetHours) {
        SharedPreferences p = ctx.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE);
        p.edit().putLong(P_START, startMs).putFloat(P_TARGET, (float) targetHours).apply();

        double hours = Math.max(0, (System.currentTimeMillis() - startMs) / 3600000.0);
        String phase = phaseFor(hours);
        long endAt = startMs + (long) (targetHours * 3600000L);

        Calendar cal = Calendar.getInstance();
        cal.setTimeInMillis(endAt);
        String endLabel = String.format("%02d:%02d", cal.get(Calendar.HOUR_OF_DAY), cal.get(Calendar.MINUTE));

        ensureChannel(ctx);

        Intent open = new Intent(ctx, MainActivity.class);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(ctx, 3, open, flags);

        String title = "Jeûne — " + phase;
        String text = String.format("Objectif %s h · fin %s", trim(targetHours), endLabel);

        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(ctx, CHANNEL)
                : new Notification.Builder(ctx);

        b.setSmallIcon(android.R.drawable.ic_menu_recent_history)
                .setContentTitle(title)
                .setContentText(text)
                .setOnlyAlertOnce(true)
                .setOngoing(true)
                .setShowWhen(true)
                .setUsesChronometer(true)
                .setWhen(startMs)
                .setContentIntent(pi)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setCategory(Notification.CATEGORY_STOPWATCH);

        if (Build.VERSION.SDK_INT < 26) {
            b.setPriority(Notification.PRIORITY_MAX);
        }

        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(ID, b.build());

        scheduleNextBoundary(ctx, hours);
        scheduleMaintenance(ctx);
    }

    /**
     * Android 14 permet de balayer une notification « ongoing ». On reposte donc
     * périodiquement : si elle a été retirée par erreur, elle réapparaît seule en
     * moins de dix minutes ; sinon la mise à jour est silencieuse et invisible.
     */
    static void scheduleMaintenance(Context ctx) {
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        Intent i = new Intent(ctx, PhaseReceiver.class);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getBroadcast(ctx, 5, i, flags);
        long interval = 10 * 60 * 1000L;
        am.setInexactRepeating(AlarmManager.RTC, System.currentTimeMillis() + interval, interval, pi);
    }

    static String trim(double v) {
        return v == Math.rint(v) ? String.valueOf((long) v) : String.valueOf(v);
    }

    /** Réveille l'app au prochain palier de phase, puis au plus une fois par palier. */
    static void scheduleNextBoundary(Context ctx, double hours) {
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;

        long delay = (long) ((nextBoundary(hours) - hours) * 3600000L);

        Intent i = new Intent(ctx, PhaseReceiver.class);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getBroadcast(ctx, 4, i, flags);

        long at = System.currentTimeMillis() + Math.max(60000L, delay);
        try {
            if (Build.VERSION.SDK_INT >= 31 && !am.canScheduleExactAlarms()) {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            } else if (Build.VERSION.SDK_INT >= 23) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            } else {
                am.setExact(AlarmManager.RTC_WAKEUP, at, pi);
            }
        } catch (SecurityException e) {
            am.set(AlarmManager.RTC_WAKEUP, at, pi);
        }
    }

    static void refresh(Context ctx) {
        SharedPreferences p = ctx.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE);
        long start = p.getLong(P_START, 0L);
        if (start <= 0L) return;
        show(ctx, start, p.getFloat(P_TARGET, 16f));
    }

    static void cancel(Context ctx) {
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.cancel(ID);
        ctx.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE)
                .edit().remove(P_START).remove(P_TARGET).apply();

        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (am != null) {
            Intent i = new Intent(ctx, PhaseReceiver.class);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
            am.cancel(PendingIntent.getBroadcast(ctx, 4, i, flags));
            am.cancel(PendingIntent.getBroadcast(ctx, 5, i, flags));
        }
    }
}
