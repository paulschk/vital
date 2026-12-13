package fr.poshaa.vital;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

/** Après un redémarrage, les alarmes exactes sont perdues : on les repose. */
public class BootReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        if (!Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) return;
        SharedPreferences p = context.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE);
        long target = p.getLong(MainActivity.KEY_TARGET, 0L);
        if (target <= System.currentTimeMillis()) return;
        MainActivity.schedule(context, target,
                p.getString(MainActivity.KEY_TITLE, "Jeûne terminé"),
                p.getString(MainActivity.KEY_BODY, "Ta fenêtre alimentaire est ouverte."));
        // La notification persistante a perdu son réveil de palier : on la repose.
        FastNotifier.refresh(context);
    }
}
