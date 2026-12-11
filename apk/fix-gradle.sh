#!/bin/bash
# Corrige le champ manquant injecté vide par Bubblewrap, puis compile.
set -e
docker exec vitalb sh -c '
sed -i "s/splashScreenFadeOutDuration: ,/splashScreenFadeOutDuration: 0,/" /app/app/build.gradle
echo "--- lignes 40-48 de app/build.gradle ---"
sed -n "40,48p" /app/app/build.gradle
'
echo "=== compilation ==="
docker exec vitalb bash -lc 'cd /app && ./gradlew assembleRelease --console=plain 2>&1 | tail -25'
echo "=== artefacts ==="
docker exec vitalb sh -c 'ls -la /app/app/build/outputs/apk/release/ 2>/dev/null || echo "aucune sortie"'
