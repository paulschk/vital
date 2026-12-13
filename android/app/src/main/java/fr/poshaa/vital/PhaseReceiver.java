package fr.poshaa.vital;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Réveils du minuteur : frontière de phase, rafraîchissement chaque minute, et
 * remise en place de la notification si elle a été retirée à la main.
 */
public class PhaseReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent != null ? intent.getAction() : null;

        if (FastNotifier.ACTION_RESTORE.equals(action)) {
            /* La notification a été balayée. À partir d'Android 14, une
               notification de service au premier plan peut être retirée : le
               service tourne toujours, mais plus rien ne l'affiche. On la
               republie, et on rend au service sa notification — c'est elle qui
               ouvre le palier colorisé du classement. */
            FastNotifier.refresh(context);
            FastService.start(context);
            return;
        }

        FastNotifier.refresh(context);
    }
}
