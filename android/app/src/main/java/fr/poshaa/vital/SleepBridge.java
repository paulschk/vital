package fr.poshaa.vital;

import android.content.Context;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.webkit.JavascriptInterface;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.util.zip.GZIPInputStream;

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
                JSONObject types = new JSONObject();
                row.put("start", start);
                row.put("to", end);

                putNumber(cursor, row, "quality", "quality");
                putNumber(cursor, row, "lenAdjust", "lenAdjust");
                putNumber(cursor, row, "framerate", "framerate");
                putNumber(cursor, row, "snore", "snore");
                putNumber(cursor, row, "noise", "noiseLevel");
                putNumber(cursor, row, "cycles", "cycles");
                putNumber(cursor, row, "rating", "rating");

                // Les phases : `events` porte les transitions, `recordData` /
                // `recordFullData` l'hypnogramme sérialisé (souvent un BLOB gzip).
                putColumn(cursor, row, "comment", "comment", types);
                putColumn(cursor, row, "timezone", "timezone", types);
                putColumn(cursor, row, "events", "events", types);
                putColumn(cursor, row, "eventLabels", "eventLabels", types);
                putColumn(cursor, row, "recordData", "recordData", types);
                putColumn(cursor, row, "recordFullData", "recordFullData", types);

                row.put("types", types);

                // Les phases sont un blob binaire : on le décode ici, où l'on a
                // les octets, plutôt que de faire deviner le format à JavaScript.
                int evIdx = cursor.getColumnIndex("events");
                if (evIdx >= 0 && !cursor.isNull(evIdx)) {
                    try {
                        byte[] raw = cursor.getType(evIdx) == Cursor.FIELD_TYPE_BLOB
                                ? cursor.getBlob(evIdx) : null;
                        if (raw != null) {
                            JSONArray parsed = parseEventsBlob(inflate(raw));
                            if (parsed.length() > 0) row.put("phaseEvents", parsed);
                        }
                    } catch (Exception ignored) { }
                }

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

    /**
     * Les colonnes de données ne sont pas forcément du texte : `recordData` et
     * `recordFullData` sont des BLOB. `getString()` sur un BLOB renvoie null ou
     * du bruit, ce qui faisait disparaître l'hypnogramme. On lit selon le type,
     * et on décompresse le gzip le cas échéant.
     */
    private static void putColumn(Cursor c, JSONObject row, String column, String key, JSONObject types) {
        int i = c.getColumnIndex(column);
        if (i < 0) return;
        try { types.put(key, typeName(c.getType(i))); } catch (Exception ignored) { }
        if (c.isNull(i)) return;
        try {
            int type = c.getType(i);
            String value;
            if (type == Cursor.FIELD_TYPE_BLOB) {
                value = decodeBlob(c.getBlob(i));
            } else {
                value = c.getString(i);
            }
            if (value == null) return;
            if (value.length() > MAX_TEXT) value = value.substring(0, MAX_TEXT);
            row.put(key, value);
        } catch (Exception ignored) { }
    }

    private static String typeName(int type) {
        switch (type) {
            case Cursor.FIELD_TYPE_NULL: return "null";
            case Cursor.FIELD_TYPE_INTEGER: return "int";
            case Cursor.FIELD_TYPE_FLOAT: return "float";
            case Cursor.FIELD_TYPE_STRING: return "text";
            case Cursor.FIELD_TYPE_BLOB: return "blob";
            default: return "?";
        }
    }

    private static String decodeBlob(byte[] raw) {
        if (raw == null) return null;
        byte[] bytes = raw;
        try {
            if (bytes.length > 2 && (bytes[0] & 0xff) == 0x1f && (bytes[1] & 0xff) == 0x8b) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                GZIPInputStream in = new GZIPInputStream(new ByteArrayInputStream(bytes));
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) > 0 && out.size() < MAX_TEXT) out.write(buf, 0, n);
                in.close();
                bytes = out.toByteArray();
            }
        } catch (Exception e) {
            return "blob(hex):" + hexHead(bytes, 48);
        }
        String s = new String(bytes, java.nio.charset.StandardCharsets.UTF_8);
        int step = Math.min(s.length(), 512);
        int printable = 0;
        for (int i = 0; i < step; i += 1) {
            char ch = s.charAt(i);
            if (ch >= 0x20 && ch < 0x7f) printable += 1;
        }
        if (step > 0 && printable * 10 < step * 8) {
            return "blob(hex):" + hexHead(bytes, 48);
        }
        return s;
    }

    private static String hexHead(byte[] bytes, int count) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < Math.min(bytes.length, count); i += 1) {
            sb.append(String.format("%02x", bytes[i]));
        }
        return sb + " (" + bytes.length + "o)";
    }

    /**
     * Décode la colonne `events`, un format binaire propre à Sleep as Android.
     *
     * Chaque événement est encodé :
     *   [horodatage 6 octets big-endian][3 octets indéterminés][longueur 1 o.]
     *   [étiquette ASCII][octet nul]
     *
     * Vérifié sur un blob réel : l'étiquette « LIGHT_START » est précédée de 0x0b
     * (sa longueur) et l'horodatage 01a26cf31c59 vaut 1 796 924 000 000 ms.
     */
    private static final String[] PHASE_LABELS = {
            "DEEP_START", "DEEP_END", "LIGHT_START", "LIGHT_END",
            "REM_START", "REM_END", "AWAKE_START", "AWAKE_END",
            "BROKEN_START", "BROKEN_END", "SNOOZE_START", "SNOOZE_END",
    };

    static JSONArray parseEventsBlob(byte[] raw) {
        JSONArray out = new JSONArray();
        if (raw == null || raw.length < 16) return out;
        try {
            for (String label : PHASE_LABELS) {
                byte[] want = label.getBytes(java.nio.charset.StandardCharsets.US_ASCII);
                for (int i = 10; i + 1 + want.length <= raw.length; i += 1) {
                    if ((raw[i] & 0xff) != want.length) continue;
                    boolean match = true;
                    for (int k = 0; k < want.length; k += 1) {
                        if (raw[i + 1 + k] != want[k]) { match = false; break; }
                    }
                    if (!match) continue;
                    long ts = 0L;
                    // Horodatage : 6 octets, immédiatement avant le quartet
                    // [3 octets][longueur] qui précède l'étiquette.
                    for (int k = i - 9; k <= i - 4; k += 1) {
                        ts = (ts << 8) | (raw[k] & 0xffL);
                    }
                    if (ts < 1_000_000_000_000L || ts > 2_500_000_000_000L) continue;
                    JSONObject ev = new JSONObject();
                    ev.put("label", label);
                    ev.put("t", ts);
                    out.put(ev);
                }
            }
        } catch (Exception ignored) { }
        return out;
    }

    /** Décompresse un blob gzip si c'en est un. */
    private static byte[] inflate(byte[] raw) {
        if (raw == null || raw.length < 2) return raw;
        if ((raw[0] & 0xff) != 0x1f || (raw[1] & 0xff) != 0x8b) return raw;
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            GZIPInputStream in = new GZIPInputStream(new ByteArrayInputStream(raw));
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            in.close();
            return out.toByteArray();
        } catch (Exception e) {
            return raw;
        }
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
