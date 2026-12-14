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
import android.service.notification.StatusBarNotification;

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

    /* Android 16 « infos en direct » : le système épingle la notification en haut
       du volet et sur l'écran de verrouillage. Clé de l'extra
       `NotificationCompat.EXTRA_REQUEST_PROMOTED_ONGOING` — recopiée en clair car
       la version d'androidx.core du projet (1.13) est antérieure à l'API. */
    static final String EXTRA_PROMOTED = "android.requestPromotedOngoing";
    /** FLAG_PROMOTED_ONGOING : positionné par le système, jamais par l'app. */
    static final int FLAG_PROMOTED = 0x00040000;

    /** Fond de la carte colorisée — le bleu nuit de l'interface. */
    static final int NOTIF_COLOR = 0xFF111827;

    /** Renvoyé par le système quand l'utilisateur retire la notification. */
    static final String ACTION_RESTORE = "fr.poshaa.vital.NOTIF_RESTORE";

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

    /** Écrit l'état du jeûne, publie la notification, (re)lance le service. */
    static void show(Context ctx, long startMs, double targetHours) {
        ctx.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE)
                .edit().putLong(P_START, startMs).putFloat(P_TARGET, (float) targetHours).apply();

        ensureChannel(ctx);
        Notification n = build(ctx, startMs, targetHours);
        if (n == null) return;

        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(ID, n);

        // Au mieux : le service ouvre le palier « carte colorisée » du classement.
        FastService.start(ctx);

        double hours = Math.max(0, (System.currentTimeMillis() - startMs) / 3600000.0);
        scheduleNextBoundary(ctx, hours);
        scheduleMaintenance(ctx);
    }

    /** Construit la notification depuis l'état enregistré, ou null sans jeûne. */
    static Notification build(Context ctx) {
        SharedPreferences p = ctx.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE);
        long start = p.getLong(P_START, 0L);
        if (start <= 0L) return null;
        return build(ctx, start, p.getFloat(P_TARGET, 16f));
    }

    static Notification build(Context ctx, long startMs, double targetHours) {
        long now = System.currentTimeMillis();
        double hours = Math.max(0, (now - startMs) / 3600000.0);
        String phase = phaseFor(hours);
        long endAt = startMs + (long) (targetHours * 3600000L);
        // La période d'alimentation occupe le reste des 24 h : elle commence à
        // l'objectif et se termine 24 h après le départ.
        long windowEnd = startMs + 24L * 3600000L;
        String endLabel = hhmm(endAt);

        ensureChannel(ctx);

        Intent open = new Intent(ctx, MainActivity.class);
        // L'appui ouvre directement l'onglet Jeûne : l'activité lit l'extra et
        // appelle showView('fast') dès que la page est prête.
        open.setAction(MainActivity.ACTION_OPEN_FAST);
        open.putExtra(MainActivity.EXTRA_VIEW, "fast");
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP
                | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(ctx, 3, open, flags);

        /* Première ligne : la phase, un tiret, puis le minuteur vivant — rendu par
           la vue personnalisée ci-dessous, à la taille du titre. Le titre et le
           texte standards restent renseignés pour l'accessibilité, la montre et
           les affichages embarqués, qui ne savent pas lire une vue personnalisée. */
        /* Trois régimes, trois messages. Pendant le jeûne : l'objectif et l'heure de
           fin. Une fois l'objectif atteint : le temps qu'il reste pour manger, qui
           est alors la seule chose utile. Après la fenêtre : plus rien à attendre. */
        String phaseText;
        String text;
        if (now < endAt) {
            phaseText = phase;
            text = String.format("Objectif %s h · fin %s", trim(targetHours), endLabel);
        } else if (targetHours >= 24) {
            phaseText = "Repas";
            text = "Jeûne de 24 h : pas de fenêtre de repas";
        } else if (now < windowEnd) {
            phaseText = "Repas · " + shortSpan(windowEnd - now);
            text = String.format("Fenêtre jusqu’à %s · %s h pour manger", hhmm(windowEnd), trim(24 - targetHours));
        } else {
            phaseText = "Fenêtre close";
            text = "Période d’alimentation terminée";
        }

        /* Fenêtre d'alimentation, toujours affichée : ses bornes pendant le
           jeûne, le temps restant dès qu'elle est ouverte. */
        String windowLine;
        if (targetHours >= 24) {
            windowLine = "Repas : aucune fenêtre sur un jeûne de 24 h";
        } else if (now < endAt) {
            windowLine = String.format("Fenêtre repas %s → %s", hhmm(endAt), hhmm(windowEnd));
        } else if (now < windowEnd) {
            windowLine = String.format("Fenêtre repas · reste %s · jusqu’à %s",
                    shortSpan(windowEnd - now), hhmm(windowEnd));
        } else {
            windowLine = String.format("Fenêtre repas terminée à %s", hhmm(windowEnd));
        }

        String title = phaseText + " — " + elapsedLabel(now - startMs);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(ctx, CHANNEL)
                : new Notification.Builder(ctx);

        b.setSmallIcon(android.R.drawable.ic_menu_recent_history)
                .setContentTitle(title)
                .setContentText(text + " · " + windowLine)
                .setOnlyAlertOnce(true)
                .setOngoing(true)
                .setShowWhen(false)
                .setWhen(startMs)
                .setContentIntent(pi)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setCategory(Notification.CATEGORY_STOPWATCH)
                /* Carte colorisée : le comparateur d'Android place cet étage avant
                   la messagerie, les contacts et l'égalité d'importance. Encore
                   faut-il un service au premier plan pour qu'il compte — c'est le
                   rôle de FastService. Couleur sombre, cohérente avec l'app. */
                .setColor(NOTIF_COLOR)
                .setColorized(true);

        /* Minuteur vivant à la taille du titre : la vue standard ne sait pas le
           redimensionner, elle le relègue dans l'en-tête. Ici il prend la place
           du texte « 3 h 40 », qui n'est rafraîchi qu'à la minute.

           Chronometer mesure l'écart à une base *monotone*
           (`SystemClock.elapsedRealtime`), jamais à une heure murale : lui passer
           l'heure de début du jeûne le fait compter depuis 1970. On translate donc
           le début dans la même horloge que lui. */
        long elapsedMs = System.currentTimeMillis() - startMs;
        if (startMs < 1_600_000_000_000L || elapsedMs < 0L) {
            elapsedMs = 0L;   // horodatage aberrant : on affiche zéro, pas 57 ans
        }
        long monoBase = android.os.SystemClock.elapsedRealtime() - elapsedMs;
        android.widget.RemoteViews views =
                new android.widget.RemoteViews(ctx.getPackageName(), R.layout.notif_fast);
        views.setTextViewText(R.id.notif_phase, phaseText + " —");
        views.setChronometer(R.id.notif_timer, monoBase, "%s", true);
        views.setTextViewText(R.id.notif_line2, text);
        views.setTextViewText(R.id.notif_line3, windowLine);
        views.setOnClickPendingIntent(R.id.notif_root, pi);
        b.setCustomContentView(views);

        /* Si l'utilisateur retire la notification, elle doit revenir d'elle-même :
           le retrait est souvent un geste de nettoyage, pas une décision. */
        Intent restore = new Intent(ctx, PhaseReceiver.class).setAction(ACTION_RESTORE);
        int rflags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) rflags |= PendingIntent.FLAG_IMMUTABLE;
        b.setDeleteIntent(PendingIntent.getBroadcast(ctx, 7, restore, rflags));

        /* Priorité héritée (API 26 et antérieures) : le comparateur la lit
           toujours, avant la date. Sans elle, une app qui la renseigne nous
           devance à égalité d'importance. */
        b.setPriority(Notification.PRIORITY_MAX);

        Notification built = b.build();
        /* Demande de promotion : le système décide. Critères de la doc Android 16
           (tous respectés ici) — style standard, ongoing, titre présent, pas de
           RemoteViews, pas de group summary, pas de setColorized, canal non MIN.
           L'utilisateur garde la main : il peut rétrograder la notification en
           notification normale depuis les réglages système. */
        if (Build.VERSION.SDK_INT >= 36) {
            built.extras.putBoolean(EXTRA_PROMOTED, true);
        }
        return built;
    }

    /**
     * Rafraîchit la notification chaque minute : la première ligne porte le temps
     * écoulé, elle doit rester juste. Le système regroupe et diffère ces alarmes
     * en mode Doze — d'où le chronomètre conservé dans l'en-tête, qui avance, lui,
     * sans réveil. Le même réveil réaffiche la notification si elle a été retirée :
     * on ne reposte pas une info en direct balayée par l'utilisateur.
     */
    static void scheduleMaintenance(Context ctx) {
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        Intent i = new Intent(ctx, PhaseReceiver.class);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getBroadcast(ctx, 5, i, flags);
        long interval = 60 * 1000L;
        am.setInexactRepeating(AlarmManager.RTC, System.currentTimeMillis() + interval, interval, pi);
    }

    static String trim(double v) {
        return v == Math.rint(v) ? String.valueOf((long) v) : String.valueOf(v);
    }

    /** Heure murale « 20:30 ». */
    static String hhmm(long ms) {
        Calendar c = Calendar.getInstance();
        c.setTimeInMillis(ms);
        return String.format("%02d:%02d", c.get(Calendar.HOUR_OF_DAY), c.get(Calendar.MINUTE));
    }

    /** Durée courte, pour une ligne de notification : « 45 min », « 4 h 10 ». */
    static String shortSpan(long ms) {
        long mins = Math.max(0L, ms) / 60000L;
        long h = mins / 60;
        long m = mins % 60;
        if (h == 0) return m + " min";
        if (m == 0) return h + " h";
        return String.format("%d h %02d", h, m);
    }

    /** Temps écoulé, lisible d'un coup d'œil : « 37 min », « 16 h 42 », « 1 j 4 h ». */
    static String elapsedLabel(long ms) {
        long mins = Math.max(0L, ms) / 60000L;
        long h = mins / 60;
        long m = mins % 60;
        if (h == 0) return m + " min";
        if (h < 24) return String.format("%d h %02d", h, m);
        return String.format("%d j %d h", h / 24, h % 24);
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
        FastService.stop(ctx);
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

    /** Vrai si le système a effectivement promu la notification du jeûne. */
    static boolean isPromoted(Context ctx) {
        if (Build.VERSION.SDK_INT < 23) return false;
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return false;
            for (StatusBarNotification s : nm.getActiveNotifications()) {
                if (s.getId() == ID) return (s.getNotification().flags & FLAG_PROMOTED) != 0;
            }
        } catch (Exception ignored) { }
        return false;
    }

    /** Android 16 : l'app a-t-elle le droit de publier des « infos en direct » ?
        Méthode publique mais absente des stubs du SDK utilisé à la compilation :
        on l'appelle par réflexion, et « n/a » signifie simplement « système plus
        ancien ». */
    static String canPostPromoted(Context ctx) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return "n/a";
            Object r = NotificationManager.class.getMethod("canPostPromotedNotifications").invoke(nm);
            return String.valueOf(r);
        } catch (Throwable t) {
            return "n/a";
        }
    }
}
