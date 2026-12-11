#!/bin/bash
# Exécuté DANS le conteneur vital-apk-builder.
set -e
cd /app

mkdir -p /root/.bubblewrap
cat > /root/.bubblewrap/config.json <<'JSON'
{"jdkPath":"/usr/lib/jvm/java-17-openjdk-amd64","androidSdkPath":"/opt/android-sdk"}
JSON

if [ ! -f /app/android.keystore ]; then
  keytool -genkeypair -keystore /app/android.keystore -alias android \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass "${KEYSTORE_PASS:?definir KEYSTORE_PASS}" -keypass "${KEYSTORE_PASS}" \
    -dname "CN=Vital, O=Poshaa, C=FR"
  echo "keystore créé"
fi

echo "=== bubblewrap build ==="
{ printf 'n\n'; sleep 8; printf '%s\n' "${KEYSTORE_PASS:?definir KEYSTORE_PASS}"; sleep 4; printf '%s\n' "${KEYSTORE_PASS}"; sleep 120; } | script -qec "bubblewrap build --skipPwaValidation" /dev/null 2>&1 | tail -25 || echo "build rc=$?"

echo "=== artefacts ==="
ls -1 /app/*.apk 2>/dev/null || echo "aucun apk"
