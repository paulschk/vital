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

        /* Une information par ligne, et une seule taille de texte par ligne.
           Le titre porte l'ÉTAT du jeûne (le compteur vivant de l'en-tête donne la
           durée) ; la deuxième ligne porte la PHASE physiologique. Les deux étaient
           mêlés — « Digestion — 3 h 40 » — et la durée se répétait dans le titre et
           dans le compteur, à deux tailles différentes. */
        String state;
        String goalLine;
        if (startMs > now) {
            state = "Départ programmé";
            goalLine = String.format("Objectif %s h · départ dans %s", trim(targetHours), shortSpan(startMs - now));
        } else if (now < endAt) {
            state = "En cours";
            goalLine = String.format("Objectif %s h · fin %s", trim(targetHours), endLabel);
        } else if (targetHours >= 24) {
            state = "Objectif atteint";
            goalLine = "Jeûne de 24 h : pas de fenêtre de repas";
        } else if (now < windowEnd) {
            state = "Objectif atteint";
            goalLine = String.format("Fenêtre jusqu’à %s · %s h pour manger", hhmm(windowEnd), trim(24 - targetHours));
        } else {
            state = "Fenêtre close";
            goalLine = "Période d’alimentation terminée";
        }
        String phaseLine = startMs > now ? "Le jeûne n’a pas encore commencé" : phase;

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

        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(ctx, CHANNEL)
                : new Notification.Builder(ctx);

        b.setSmallIcon(android.R.drawable.ic_menu_recent_history)
                .setContentTitle(state)
                /* Ligne 2 : la phase. La fenêtre de repas passe en sous-titre,
                   où elle reste lisible sous toutes les mises en forme — c'est
                   l'information qu'il ne faut jamais aller chercher. */
                .setContentText(phaseLine)
                .setSubText(windowLine)
                .setOnlyAlertOnce(true)
                .setOngoing(true)
                .setShowWhen(true)
                /* Minuteur rendu par le système : il avance sans réveiller l'app.
                   `when` étant l'heure de début, le plancton du classement nous
                   pénalise — d'où la demande de promotion juste en dessous. */
                .setUsesChronometer(true)
                .setWhen(startMs)
                .setContentIntent(pi)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setCategory(Notification.CATEGORY_STOPWATCH)
                /* Teinte de l'icône et du nom : autorisée. C'est `setColorized`
                   — la carte entièrement peinte — qui disqualifie. */
                .setColor(NOTIF_COLOR);

        /* Pas de RemoteViews, pas de carte colorisée : les deux sont
           incompatibles avec la mise en avant Android 16, et c'est elle qui
           place la notification en tête. Une horloge à la taille du titre
           coûtait cette place — la durée reste dans le titre, rafraîchie à la
           minute, et le chronomètre de l'en-tête avance entre deux réveils. */

        /* La barre de progression est la forme recommandée par la documentation
           pour un suivi en cours, et elle reste éligible à la mise en avant. Sur
           un système plus ancien, la mise en avant n'existe pas : le texte
           enrichi y garde les trois lignes. */
        if (Build.VERSION.SDK_INT >= 36) {
            b.setStyle(progressStyle(ctx, startMs, targetHours));
        } else {
            b.setStyle(new Notification.BigTextStyle()
                    .bigText(phaseLine + "\n" + goalLine + "\n" + windowLine));
        }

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
           — style Standard/BigText, ongoing, titre présent, pas de RemoteViews,
           pas de group summary, PAS de setColorized, canal non MIN. L'un des deux
           étages y renonce : la carte colorisée a été retirée au profit de la
           promotion, sinon la notification descend au fil des nouvelles. */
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

    /* Couleurs des segments, alignées sur celles de l'app. */
    private static final int SEG_DIGESTION = 0xFF60A5FA;
    private static final int SEG_ABSORPTION = 0xFF3B82F6;
    private static final int SEG_LIPOLYSE = 0xFFA78BFA;
    private static final int SEG_CETOSE = 0xFF22C55E;

    /**
     * La barre couvre 24 h : quatre segments aux frontières des phases
     * physiologiques (4 h, 12 h, 16 h, 24 h), l'icône de suivi à la position
     * courante, et un point à l'objectif du protocole. Sous « stylé par la
     * progression », ce qui est devant la position reste vide : on lit d'un coup
     * d'œil et le chemin parcouru et ce qu'il reste.
     */
    private static Notification.Style progressStyle(Context ctx, long startMs, double targetHours) {
        long elapsedMs = Math.max(0L, System.currentTimeMillis() - startMs);
        int minutes = (int) Math.min(24 * 60, elapsedMs / 60000L);
        int goal = (int) Math.min(24 * 60, Math.round(targetHours * 60));

        Notification.ProgressStyle ps = new Notification.ProgressStyle()
                .setStyledByProgress(true)
                .setProgress(minutes)
                .addProgressSegment(new Notification.ProgressStyle.Segment(4 * 60).setColor(SEG_DIGESTION))
                .addProgressSegment(new Notification.ProgressStyle.Segment(8 * 60).setColor(SEG_ABSORPTION))
                .addProgressSegment(new Notification.ProgressStyle.Segment(4 * 60).setColor(SEG_LIPOLYSE))
                .addProgressSegment(new Notification.ProgressStyle.Segment(8 * 60).setColor(SEG_CETOSE));
        if (goal > 0 && goal < 24 * 60) {
            ps.addProgressPoint(new Notification.ProgressStyle.Point(goal).setColor(0xFFFFFFFF));
        }
        ps.setProgressTrackerIcon(
                android.graphics.drawable.Icon.createWithResource(ctx, R.drawable.ic_fast_tracker));
        return ps;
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

    /**
     * Android 16 : la notification publiée réunit-elle les critères STRUCTURELS de
     * promotion ? À ne pas confondre avec canPostPromoted, qui dit seulement si
     * l'app en a le droit. Les deux ensemble expliquent une place en tête absente :
     * conforme + droit accordé + non promue = c'est l'utilisateur qui l'a refusée.
     */
    static String hasPromotable(Context ctx) {
        if (Build.VERSION.SDK_INT < 23) return "n/a";
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return "n/a";
            for (StatusBarNotification s : nm.getActiveNotifications()) {
                if (s.getId() == ID) {
                    Object r = Notification.class.getMethod("hasPromotableCharacteristics")
                            .invoke(s.getNotification());
                    return String.valueOf(r);
                }
            }
            return "absente";
        } catch (Throwable t) {
            return "n/a";
        }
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
