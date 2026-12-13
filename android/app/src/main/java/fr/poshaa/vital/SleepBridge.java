package fr.poshaa.vital;

import android.content.Context;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.webkit.JavascriptInterface;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Lecture de l'historique Sleep as Android via son content provider.
 *
 * `content://com.urbandroid.sleep.history/records` est en lecture seule.
 * ATTENTION : `com.urbandroid.sleep.READ` est une permission **dangereuse** —
 * la déclarer dans le manifeste ne suffit pas, il faut la demander à l'exécution
 * (voir MainActivity). Sans elle, le provider lève SecurityException.
 *
 * Toutes les colonnes sont lues : les phases de sommeil ne sont ni dans
 * `startTime`/`toTime`, ni dans `quality`, mais dans la colonne `events`
 * (événements DEEP_START / LIGHT_END / REM_START / AWAKE_START, horodatés).
 * Le décodage se fait côté JavaScript.
 *
 * Le résultat est toujours un JSON :
 *   - tableau de nuits en cas de succès ;
 *   - {"error": "...", "detail": "..."} en cas d'échec, pour que l'interface dise
 *     ce qui bloque au lieu d'afficher « aucune nuit ».
 */
public class SleepBridge {

    public static final String PERMISSION = "com.urbandroid.sleep.READ";
    private static final String HISTORY_URI = "content://com.urbandroid.sleep.history/records";
    private static final int MAX_TEXT = 400_000;

    private final Context context;

    public SleepBridge(Context context) {
        this.context = context;
    }

    public static boolean granted(Context ctx) {
        if (Build.VERSION.SDK_INT < 23) return true;
        return ctx.checkSelfPermission(PERMISSION) == PackageManager.PERMISSION_GRANTED;
    }

    public static boolean installed(Context ctx) {
        try {
            ctx.getPackageManager().getPackageInfo("com.urbandroid.sleep", 0);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    @JavascriptInterface
    public String list(String sinceMs) {
        if (!installed(context)) return error("missing", "Sleep as Android n'est pas installé.");
        if (!granted(context)) return error("permission", "Accès aux données Sleep as Android non accordé.");

        long since = 0L;
        try { since = Long.parseLong(sinceMs); } catch (NumberFormatException ignored) { }

        JSONArray out = new JSONArray();
        Cursor cursor = null;
        try {
            // Projection nulle : on lit toutes les colonnes exposées, puis par nom.
            // Demander une colonne absente d'une version de SAA fait échouer la
            // requête entière.
            cursor = context.getContentResolver().query(
                    Uri.parse(HISTORY_URI), null, null, null, "startTime ASC");
            if (cursor == null) return error("empty", "Le provider n'a rien renvoyé.");

            int idxStart = cursor.getColumnIndex("startTime");
            int idxEnd = cursor.getColumnIndex("toTime");
            if (idxStart < 0 || idxEnd < 0) {
                return error("columns", "Colonnes startTime/toTime absentes du provider.");
            }

            while (cursor.moveToNext()) {
                long start = cursor.getLong(idxStart);
                long end = cursor.getLong(idxEnd);
                if (start < since || end <= start) continue;

                JSONObject row = new JSONObject();
                row.put("start", start);
                row.put("to", end);

                putNumber(cursor, row, "quality", "quality");
                putNumber(cursor, row, "lenAdjust", "lenAdjust");
                putNumber(cursor, row, "framerate", "framerate");
                putNumber(cursor, row, "snore", "snore");
                putNumber(cursor, row, "noise", "noiseLevel");
                putNumber(cursor, row, "cycles", "cycles");
                putNumber(cursor, row, "rating", "rating");
                putText(cursor, row, "comment", "comment");
                putText(cursor, row, "timezone", "timezone");

                // Les phases : `events` porte les transitions, `eventLabels` la
                // table des libellés dans certaines versions.
                putText(cursor, row, "events", "events");
                putText(cursor, row, "eventLabels", "eventLabels");
                putText(cursor, row, "recordData", "recordData");
                putText(cursor, row, "recordFullData", "recordFullData");

                out.put(row);
            }
            return out.toString();
        } catch (SecurityException e) {
            return error("permission", String.valueOf(e.getMessage()));
        } catch (Exception e) {
            return error("query", e.getClass().getSimpleName() + ": " + e.getMessage());
        } finally {
            if (cursor != null) cursor.close();
        }
    }

    private static void putNumber(Cursor c, JSONObject row, String column, String key) {
        int i = c.getColumnIndex(column);
        if (i < 0 || c.isNull(i)) return;
        try { row.put(key, c.getDouble(i)); } catch (Exception ignored) { }
    }

    private static void putText(Cursor c, JSONObject row, String column, String key) {
        int i = c.getColumnIndex(column);
        if (i < 0 || c.isNull(i)) return;
        try {
            String v = c.getString(i);
            if (v == null) return;
            if (v.length() > MAX_TEXT) v = v.substring(0, MAX_TEXT);
            row.put(key, v);
        } catch (Exception ignored) { }
    }

    /** Sonde utilisée par la page de réglages : permissions et colonnes exposées. */
    @JavascriptInterface
    public String status() {
        JSONObject o = new JSONObject();
        try {
            o.put("installed", installed(context));
            o.put("granted", granted(context));
            o.put("permission", PERMISSION);
            JSONArray cols = new JSONArray();
            if (granted(context)) {
                Cursor c = null;
                try {
                    c = context.getContentResolver().query(Uri.parse(HISTORY_URI), null, null, null, null);
                    if (c != null) for (String name : c.getColumnNames()) cols.put(name);
                } catch (Exception ignored) {
                } finally {
                    if (c != null) c.close();
                }
            }
            o.put("columns", cols);
        } catch (Exception ignored) { }
        return o.toString();
    }

    private static String error(String code, String detail) {
        JSONObject o = new JSONObject();
        try {
            o.put("error", code);
            o.put("detail", detail == null ? "" : detail);
        } catch (Exception ignored) { }
        return o.toString();
    }
}
