package fr.poshaa.vital;

import android.app.Activity;
import android.app.AlarmManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.webkit.WebViewAssetLoader;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import android.widget.FrameLayout;
import android.Manifest;
import android.content.pm.PackageManager;

public class MainActivity extends Activity {

    public static final String CHANNEL_FAST = "vital_fast";
    public static final String PREFS = "vital";
    public static final String KEY_TARGET = "fast_target";
    public static final String KEY_TITLE = "fast_title";
    public static final String KEY_BODY = "fast_body";

    private WebView web;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        createChannel(this);

        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1);
        }

        // `com.urbandroid.sleep.READ` est une permission dangereuse : sans demande
        // explicite, le content provider refuse l'accès et l'app ne voit aucune nuit.
        if (Build.VERSION.SDK_INT >= 23 && !SleepBridge.granted(this) && SleepBridge.installed(this)) {
            requestPermissions(new String[]{SleepBridge.PERMISSION}, 2);
        }

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);

        // Les assets sont servis sur une origine https locale : IndexedDB et
        // localStorage y sont fiables, contrairement à file://.
        final WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return loader.shouldInterceptRequest(request.getUrl());
            }
        });
        web.setBackgroundColor(0xFF0B0C10);

        web.addJavascriptInterface(new SleepBridge(this), "VitalSaa");
        web.addJavascriptInterface(new NativeBridge(this), "VitalNative");

        FrameLayout root = new FrameLayout(this);
        root.addView(web, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        setContentView(root);

        // targetSdk 36 impose l'affichage bord à bord. On le declare explicitement,
        // puis on reserve l'espace des barres systeme sur la WebView : sans cela,
        // l'en-tete passe sous la barre d'etat et la barre d'onglets sous la barre
        // de navigation.
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        ViewCompat.setOnApplyWindowInsetsListener(root, (v, insets) -> {
            androidx.core.graphics.Insets bars = insets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.ime());
            web.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(root);

        web.loadUrl("https://appassets.androidplatform.net/assets/index.html?local=1");
    }

    static void createChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null) return;
        if (nm.getNotificationChannel(CHANNEL_FAST) != null) return;
        NotificationChannel ch = new NotificationChannel(
                CHANNEL_FAST, "Suivi du jeûne", NotificationManager.IMPORTANCE_DEFAULT);
        ch.setDescription("Fin de jeûne et fenêtre alimentaire");
        nm.createNotificationChannel(ch);
    }

    /** Programme l'alarme de fin de jeûne et mémorise l'état pour le redémarrage. */
    static void schedule(Context ctx, long targetMs, String title, String body) {
        SharedPreferences p = ctx.getSharedPreferences(PREFS, MODE_PRIVATE);
        p.edit().putLong(KEY_TARGET, targetMs)
                .putString(KEY_TITLE, title)
                .putString(KEY_BODY, body).apply();

        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        PendingIntent pi = pending(ctx, title, body);
        try {
            if (Build.VERSION.SDK_INT >= 31 && !am.canScheduleExactAlarms()) {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, targetMs, pi);
            } else if (Build.VERSION.SDK_INT >= 23) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, targetMs, pi);
            } else {
                am.setExact(AlarmManager.RTC_WAKEUP, targetMs, pi);
            }
        } catch (SecurityException e) {
            am.set(AlarmManager.RTC_WAKEUP, targetMs, pi);
        }
    }

    static PendingIntent pending(Context ctx, String title, String body) {
        Intent i = new Intent(ctx, FastAlarmReceiver.class)
                .putExtra(KEY_TITLE, title)
                .putExtra(KEY_BODY, body);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getBroadcast(ctx, 1, i, flags);
    }

    static void cancel(Context ctx) {
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (am != null) am.cancel(pending(ctx, "", ""));
        ctx.getSharedPreferences(PREFS, MODE_PRIVATE).edit().remove(KEY_TARGET).apply();
    }

    /** Pont exposé à la page sous le nom `VitalNative`. */
    static class NativeBridge {
        private final MainActivity act;
        private final Context ctx;

        NativeBridge(MainActivity act) {
            this.act = act;
            this.ctx = act;
        }

        @JavascriptInterface
        public String sleepPermission() {
            if (!SleepBridge.installed(ctx)) return "missing";
            return SleepBridge.granted(ctx) ? "granted" : "denied";
        }

        @JavascriptInterface
        public void requestSleepPermission() {
            act.runOnUiThread(() ->
                    act.requestPermissions(new String[]{SleepBridge.PERMISSION}, 2));
        }

        @JavascriptInterface
        public String appVersion() {
            try {
                return ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0).versionName;
            } catch (Exception e) {
                return "0";
            }
        }

        @JavascriptInterface
        public void scheduleFast(String t, String title, String body) {
            long when;
            try { when = Long.parseLong(t); } catch (NumberFormatException e) { return; }
            if (when <= System.currentTimeMillis()) { cancel(ctx); return; }
            schedule(ctx, when, title, body);
        }

        /** Notification persistante : minuteur système + phase courante. */
        @JavascriptInterface
        public void fastStart(String startMs, String protocolHours) {
            long start;
            double target = 16;
            try { start = Long.parseLong(startMs); } catch (NumberFormatException e) { return; }
            try { target = Double.parseDouble(protocolHours); } catch (NumberFormatException ignored) { }
            FastNotifier.show(ctx, start, target);
        }

        @JavascriptInterface
        public void fastStop() {
            FastNotifier.cancel(ctx);
            cancel(ctx);
        }

        @JavascriptInterface
        public void cancelFast() { cancel(ctx); }

        @JavascriptInterface
        public void openUrl(String url) {
            try {
                Intent i = new Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url));
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(i);
            } catch (Exception ignored) { }
        }

        @JavascriptInterface
        public void installUpdate(String url) {
            UpdateInstaller.downloadAndInstall(ctx, url);
        }
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        super.onRequestPermissionsResult(code, perms, results);
        if (code == 2 && web != null) {
            boolean granted = SleepBridge.granted(this);
            web.evaluateJavascript(
                "window.__sleepPermissionChanged && window.__sleepPermissionChanged(" + granted + ")",
                null);
        }
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        if (web != null) web.destroy();
        super.onDestroy();
    }
}
