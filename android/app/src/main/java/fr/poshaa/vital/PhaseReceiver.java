package fr.poshaa.vital;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Réveil au changement de phase : met à jour le libellé de la notification. */
public class PhaseReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        FastNotifier.refresh(context);
    }
}
