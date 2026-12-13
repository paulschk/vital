package fr.poshaa.vital;

import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.webkit.JavascriptInterface;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Lecture de l'historique Sleep as Android via son content provider.
 *
 * `content://com.urbandroid.sleep.history/records` est en lecture seule et exige
 * la permission `com.urbandroid.sleep.READ` déclarée dans le manifeste. Aucune
 * donnée ne quitte l'appareil : la requête est locale.
 */
public class SleepBridge {

    private final Context context;
    private static final String AUTHORITY = "content://com.urbandroid.sleep.history/records";

    public SleepBridge(Context context) {
        this.context = context;
    }

    @JavascriptInterface
    public String list(String sinceMs) {
        long since = 0L;
        try { since = Long.parseLong(sinceMs); } catch (NumberFormatException ignored) { }

        JSONArray out = new JSONArray();
        Cursor cursor = null;
        try {
            cursor = context.getContentResolver().query(
                    Uri.parse(AUTHORITY),
                    new String[]{"_id", "startTime", "toTime", "quality", "comment"},
                    null, null, "startTime ASC");
            if (cursor == null) return "[]";

            int idxStart = cursor.getColumnIndex("startTime");
            int idxEnd = cursor.getColumnIndex("toTime");
            int idxQuality = cursor.getColumnIndex("quality");
            int idxComment = cursor.getColumnIndex("comment");

            while (cursor.moveToNext()) {
                if (idxStart < 0 || idxEnd < 0) break;
                long start = cursor.getLong(idxStart);
                long end = cursor.getLong(idxEnd);
                if (start < since || end <= start) continue;

                JSONObject row = new JSONObject();
                row.put("start", start);
                row.put("to", end);
                if (idxQuality >= 0 && !cursor.isNull(idxQuality)) {
                    row.put("quality", cursor.getDouble(idxQuality));
                }
                if (idxComment >= 0 && !cursor.isNull(idxComment)) {
                    row.put("comment", cursor.getString(idxComment));
                }
                out.put(row);
            }
        } catch (Exception e) {
            // Provider absent (SAA non installé) ou permission refusée : silence.
            return "[]";
        } finally {
            if (cursor != null) cursor.close();
        }
        return out.toString();
    }
}
