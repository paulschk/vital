package fr.poshaa.vital;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

/** Déclenche la notification de fin de jeûne. */
public class FastAlarmReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        String title = intent.getStringExtra(MainActivity.KEY_TITLE);
        String body = intent.getStringExtra(MainActivity.KEY_BODY);
        if (title == null || title.isEmpty()) title = "Jeûne terminé";
        if (body == null) body = "Ta fenêtre alimentaire est ouverte.";

        MainActivity.createChannel(context);

        Intent open = new Intent(context, MainActivity.class);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(context, 2, open, flags);

        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= 26) {
            b = new Notification.Builder(context, MainActivity.CHANNEL_FAST);
        } else {
            b = new Notification.Builder(context);
        }
        b.setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new Notification.BigTextStyle().bigText(body))
                .setAutoCancel(true)
                .setContentIntent(pi);

        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(101, b.build());

        // Le jeûne est terminé : la notification persistante n'a plus lieu d'être.
        FastNotifier.cancel(context);

        context.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE)
                .edit().remove(MainActivity.KEY_TARGET).apply();
    }
}
