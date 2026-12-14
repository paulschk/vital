# Ponts JavaScript : R8 renommerait les méthodes annotées et le WebView
# n'appellerait plus rien.
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class fr.poshaa.vital.MainActivity$NativeBridge { *; }
-keep class fr.poshaa.vital.SleepBridge { *; }
-keep class fr.poshaa.vital.HealthBridge { *; }
-keep class fr.poshaa.vital.UpdateInstaller { *; }
-keep class fr.poshaa.vital.FastAlarmReceiver { *; }
-keep class fr.poshaa.vital.PhaseReceiver { *; }
-keep class fr.poshaa.vital.FastNotifier { *; }
-keep class fr.poshaa.vital.BootReceiver { *; }
-keep class androidx.core.content.FileProvider { *; }

-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile
