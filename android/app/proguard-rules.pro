# Règles R8 pour la TWA Vital.
#
# androidbrowserhelper pilote l'activité depuis le manifeste Android et par
# réflexion : sans ces règles, R8 renomme ou supprime des classes que le système
# instancie par leur nom, et l'application se ferme au lancement.
-keep class com.google.androidbrowserhelper.** { *; }
-keep class androidx.browser.** { *; }
-keep class androidx.core.content.FileProvider { *; }

# Le manifeste référence ces activités par leur nom complet.
-keepnames class * extends android.app.Activity
-keepnames class * extends android.app.Service
-keepnames class * extends android.content.BroadcastReceiver

# Attributs utiles pour diagnostiquer une trace de pile en production.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile
