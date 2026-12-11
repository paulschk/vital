#!/bin/bash
# Remet une version propre, recompile et resigne.
set -e
BT=/opt/android-sdk/build-tools/34.0.0
echo "--- version avant ---"
docker exec vitalb grep -nE "versionCode|versionName" /app/app/build.gradle
docker exec vitalb sh -c '
sed -i "s/versionCode [0-9]\+/versionCode 1/; s/versionName \"[^\"]*\"/versionName \"1.0.0\"/" /app/app/build.gradle
'
echo "--- version après ---"
docker exec vitalb grep -nE "versionCode|versionName" /app/app/build.gradle
echo "--- recompilation ---"
docker exec vitalb bash -lc 'cd /app && ./gradlew assembleRelease --console=plain 2>&1 | tail -4'
echo "--- signature ---"
docker exec vitalb sh -c "
cd /app/app/build/outputs/apk/release
$BT/zipalign -f 4 app-release-unsigned.apk /app/vital-aligned.apk
$BT/apksigner sign --ks /app/android.keystore --ks-key-alias android --ks-pass "pass:${KEYSTORE_PASS:?definir KEYSTORE_PASS}" --out /app/Vital.apk /app/vital-aligned.apk
$BT/apksigner verify /app/Vital.apk
$BT/aapt dump badging /app/Vital.apk | head -2
ls -la /app/Vital.apk
"
