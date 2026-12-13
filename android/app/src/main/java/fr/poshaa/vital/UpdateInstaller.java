package fr.poshaa.vital;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.widget.Toast;

import androidx.core.content.FileProvider;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * Mise à jour : télécharge l'APK puis ouvre l'installeur système.
 *
 * Android ne permet pas d'installer silencieusement hors Play Store ; l'utilisateur
 * confirme donc l'installation. Le fichier est téléchargé dans le stockage privé de
 * l'app et exposé via FileProvider.
 */
public final class UpdateInstaller {

    private UpdateInstaller() { }

    public static void downloadAndInstall(final Context ctx, final String url) {
        Toast.makeText(ctx, "Téléchargement de la mise à jour…", Toast.LENGTH_SHORT).show();
        new Thread(() -> {
            File apk = null;
            try {
                apk = fetch(ctx, url);
                if (apk != null) install(ctx, apk);
            } catch (Exception e) {
                final String msg = "Échec du téléchargement : " + e.getMessage();
                post(ctx, msg);
            }
        }).start();
    }

    private static File fetch(Context ctx, String url) throws Exception {
        File dir = new File(ctx.getExternalFilesDir(null), "apk");
        if (!dir.exists() && !dir.mkdirs()) throw new Exception("dossier indisponible");
        File out = new File(dir, "Vital-update.apk");

        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setInstanceFollowRedirects(true);
        conn.setConnectTimeout(20000);
        conn.setReadTimeout(60000);
        conn.connect();
        if (conn.getResponseCode() / 100 != 2) {
            throw new Exception("HTTP " + conn.getResponseCode());
        }
        try (InputStream in = conn.getInputStream();
             FileOutputStream fos = new FileOutputStream(out)) {
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) fos.write(buf, 0, n);
        } finally {
            conn.disconnect();
        }
        if (out.length() < 1024) throw new Exception("fichier vide");
        return out;
    }

    private static void install(Context ctx, File apk) {
        Uri uri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".files", apk);
        Intent i = new Intent(Intent.ACTION_VIEW);
        i.setDataAndType(uri, "application/vnd.android.package-archive");
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        ctx.startActivity(i);
    }

    private static void post(Context ctx, String msg) {
        if (Build.VERSION.SDK_INT >= 28) { }
        android.os.Handler h = new android.os.Handler(ctx.getMainLooper());
        h.post(() -> Toast.makeText(ctx, msg, Toast.LENGTH_LONG).show());
    }
}
