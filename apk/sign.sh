#!/bin/bash
# Signature de l'APK et extraction de l'empreinte du certificat.
set -e
BT=/opt/android-sdk/build-tools/34.0.0
docker exec vitalb sh -c "
set -e
cd /app/app/build/outputs/apk/release
$BT/zipaligner 2>/dev/null || true
$BT/zipalign -f 4 app-unsigned.apk /app/vital-aligned.apk 2>/dev/null || \
  $BT/zipalign -f 4 app-release-unsigned.apk /app/vital-aligned.apk
$BT/apksigner sign --ks /app/android.keystore --ks-key-alias android --ks-pass "pass:${KEYSTORE_PASS:?definir KEYSTORE_PASS}" --out /app/Vital.apk /app/vital-aligned.apk
echo '--- empreinte du certificat ---'
keytool -list -v -keystore /app/android.keystore -alias android -storepass "${KEYSTORE_PASS}" 2>/dev/null | grep 'SHA256:'
echo '--- verification ---'
$BT/apksigner verify --print-certs /app/Vital.apk 2>&1 | head -8
echo '--- badging ---'
$BT/aapt dump badging /app/Vital.apk 2>/dev/null | head -6
ls -la /app/Vital.apk
"
