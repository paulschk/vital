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
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.activity.ComponentActivity;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContract;
import androidx.health.connect.client.PermissionController;
import androidx.webkit.WebViewAssetLoader;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import android.widget.FrameLayout;
import android.Manifest;
import android.content.pm.PackageManager;

import org.json.JSONObject;

public class MainActivity extends ComponentActivity {

    public static final String CHANNEL_FAST = "vital_fast";
    public static final String PREFS = "vital";
    public static final String KEY_TARGET = "fast_target";
    public static final String KEY_TITLE = "fast_title";
    public static final String KEY_BODY = "fast_body";

    /** Action de l'appui sur la notification de jeûne, et onglet à ouvrir. */
    public static final String ACTION_OPEN_FAST = "fr.poshaa.vital.OPEN_FAST";
    public static final String EXTRA_VIEW = "vital_view";

    private WebView web;
    /** Onglet demandé avant que la page ne soit chargée (démarrage à froid). */
    private String pendingView;
    private boolean pageReady;

    /** Pont Santé Connect (magasin local à l'appareil). */
    private HealthBridge health;
    /**
     * Écran d'autorisation Santé Connect. L'activité dérive de `Activity` et non
     * de `ComponentActivity` : `registerForActivityResult` n'est pas disponible,
     * on pilote donc le contrat à la main avec `startActivityForResult`.
     */
    private ActivityResultContract<Set<String>, Set<String>> healthPermContract;
    /**
     * Écran d'autorisation Santé Connect, enregistré dans le registre de
     * l'activité : le résultat survit aux recréations, ce dont
     * `startActivityForResult` ne s'assure pas avec `launchMode=singleTask`.
     */
    private ActivityResultLauncher<Set<String>> healthPermLauncher;
    private static final int REQ_HEALTH = 8801;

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

        // Le rebond de défilement déplace la page entière, y compris ses barres
        // fixes. On le coupe côté vue.
        web.setOverScrollMode(WebView.OVER_SCROLL_NEVER);

        // La barre de défilement est un artefact de navigateur : on la retire au
        // niveau de la vue native. Le CSS seul ne suffit pas — un WebView peut
        // dessiner sa propre barre, indépendamment de celle du document.
        web.setVerticalScrollBarEnabled(false);
        web.setHorizontalScrollBarEnabled(false);

        // getUserMedia (scan de code-barres) exige que le WebView accepte la
        // demande de permission média : sans ce client, la caméra est refusée
        // en silence et le scan reste noir.
        web.setWebChromeClient(new android.webkit.WebChromeClient() {
            @Override
            public void onPermissionRequest(final android.webkit.PermissionRequest request) {
                runOnUiThread(() -> {
                    boolean camera = false;
                    for (String res : request.getResources()) {
                        if (android.webkit.PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)) camera = true;
                    }
                    if (camera && checkSelfPermission(Manifest.permission.CAMERA)
                            == PackageManager.PERMISSION_GRANTED) {
                        request.grant(request.getResources());
                    } else {
                        request.deny();
                    }
                });
            }
        });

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

            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady = true;
                // Un onglet a pu être demandé avant que la page n'existe : on
                // l'applique maintenant, sinon l'appui resterait sans effet.
                if (pendingView != null) {
                    String v = pendingView;
                    pendingView = null;
                    openView(v);
                }
            }
        });
        web.setBackgroundColor(0xFF0B0C10);

        web.addJavascriptInterface(new SleepBridge(this), "VitalSaa");
        web.addJavascriptInterface(new NativeBridge(this), "VitalNative");

        // Santé Connect : lecture de l'activité, écriture des mesures. Aucun
        // réseau — le magasin est local à l'appareil.
        health = new HealthBridge(this, web);
        web.addJavascriptInterface(health, "VitalHealth");
        try {
            healthPermContract = PermissionController.createRequestPermissionResultContract();
            healthPermLauncher = registerForActivityResult(healthPermContract,
                granted -> {
                    if (health == null) return;
                    health.deliverPermissions(granted == null ? Collections.emptySet() : granted, "registre");
                });
        } catch (Throwable t) {
            // Module absent, ou registre indisponible : on retombe sur le
            // lancement manuel, et le pont rapportera l'échec s'il le faut.
            healthPermContract = null;
            healthPermLauncher = null;
        }

        /* Une notification posée par une version précédente garde son ancienne
           mise en page tant que rien ne la reconstruit : après une mise à jour,
           le volet continuerait d'afficher l'ancien format. On la rafraîchit à
           l'ouverture de l'application. */
        try { FastNotifier.refresh(this); } catch (Throwable ignored) { }

        FrameLayout root = new FrameLayout(this);
        root.addView(web, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        setContentView(root);

        // targetSdk 36 impose l'affichage bord a bord. On reserve l'espace des
        // barres sur la RACINE, pas sur la WebView : padding sur la racine =
        // la WebView est mesuree dans la zone utile, donc le viewport CSS est
        // correct (un padding sur la WebView ne reduit pas toujours celui-ci).
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        ViewCompat.setOnApplyWindowInsetsListener(root, (v, insets) -> {
            androidx.core.graphics.Insets bars = insets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.ime());
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(root);

        web.loadUrl("https://appassets.androidplatform.net/assets/index.html?local=1");

        openRequestedView(getIntent());
    }

    /** Lit l'onglet demandé par l'intent, s'il y en a un. */
    private void openRequestedView(Intent intent) {
        if (intent == null) return;
        String v = intent.getStringExtra(EXTRA_VIEW);
        if (v == null || v.isEmpty()) return;
        if (pageReady && web != null) openView(v);
        else pendingView = v;
    }

    /** Bascule la page sur un onglet (`fast`, `sleep`, `food`, `home`…). */
    private void openView(String view) {
        if (web == null) return;
        String safe = view.replaceAll("[^a-z]", "");
        web.evaluateJavascript("window.showView && showView('" + safe + "')", null);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        openRequestedView(intent);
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

        /** État réel des notifications : permission système et canal. */
        @JavascriptInterface
        public String cameraPermission() {
            if (Build.VERSION.SDK_INT < 23) return "granted";
            return ctx.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
                    ? "granted" : "denied";
        }

        @JavascriptInterface
        public void requestCamera() {
            act.runOnUiThread(() -> act.requestPermissions(new String[]{Manifest.permission.CAMERA}, 3));
        }

        @JavascriptInterface
        public String notificationState() {
            JSONObject o = new JSONObject();
            try {
                boolean granted = true;
                if (Build.VERSION.SDK_INT >= 33) {
                    granted = ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                            == PackageManager.PERMISSION_GRANTED;
                }
                NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
                boolean enabled = nm != null && nm.areNotificationsEnabled();
                NotificationChannel ch = nm != null ? nm.getNotificationChannel(FastNotifier.CHANNEL) : null;
                o.put("permission", granted);
                o.put("enabled", enabled);
                o.put("channel", ch != null);
                o.put("sdk", Build.VERSION.SDK_INT);
                o.put("channelImportance", ch != null ? ch.getImportance() : -1);
                /* Infos en direct (Android 16) : droit de publier, et promotion
                   réellement accordée par le système. */
                o.put("canPostLiveUpdate", FastNotifier.canPostPromoted(ctx));
                o.put("promoted", FastNotifier.isPromoted(ctx));
                o.put("promotable", FastNotifier.hasPromotable(ctx));
                /* Le service tourne-t-il ? Sans lui, la carte colorisée ne pèse
                   rien dans le classement. */
                o.put("service", FastService.isRunning());
            } catch (Exception ignored) { }
            return o.toString();
        }

        @JavascriptInterface
        public void requestNotificationPermission() {
            act.runOnUiThread(() -> {
                if (Build.VERSION.SDK_INT >= 33) {
                    act.requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1);
                } else {
                    // Refus définitif : seul l'écran système peut le rétablir.
                    try {
                        Intent i = new Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                        i.putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, ctx.getPackageName());
                        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        ctx.startActivity(i);
                    } catch (Exception ignored) { }
                }
            });
        }

        /** Notification de test immédiate, sans jeûne en cours. */
        @JavascriptInterface
        public void testNotification() {
            FastNotifier.ensureChannel(ctx);
            android.app.Notification.Builder b = Build.VERSION.SDK_INT >= 26
                    ? new Notification.Builder(ctx, FastNotifier.CHANNEL)
                    : new Notification.Builder(ctx);
            b.setSmallIcon(android.R.drawable.ic_menu_recent_history)
                    .setContentTitle("Vital — test")
                    .setContentText("Si tu lis ceci, les notifications fonctionnent.")
                    .setAutoCancel(true);
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(4242, b.build());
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

    /** Ouvre l'écran d'autorisation Santé Connect. */
    public void requestHealthPermissions(String[] permissions) {
        Set<String> wanted = new HashSet<>(Arrays.asList(permissions));
        if (healthPermLauncher != null) {
            // Les méthodes du pont JavaScript s'exécutent sur un fil de fond :
            // ouvrir un écran doit se faire sur le fil d'interface.
            runOnUiThread(() -> healthPermLauncher.launch(wanted));
            return;
        }
        // Repli : lancement manuel du même contrat.
        if (healthPermContract == null) {
            if (health != null) health.deliverPermissions(Collections.emptySet(), "pas d'ecran");
            return;
        }
        try {
            startActivityForResult(healthPermContract.createIntent(this, wanted), REQ_HEALTH);
        } catch (Exception e) {
            if (health != null) health.deliverPermissions(Collections.emptySet(), "lancement: " + e.getClass().getSimpleName());
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_HEALTH && healthPermContract != null && health != null) {
            Set<String> granted = healthPermContract.parseResult(resultCode, data);
            health.deliverPermissions(granted == null ? Collections.emptySet() : granted, "manuel");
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
