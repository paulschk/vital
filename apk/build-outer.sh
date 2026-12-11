#!/bin/bash
# Exécuté sur Lilith : lance le conteneur de build.
set -e
cd /opt/build-apk
docker container stop vital-build 2>/dev/null || true
docker container remove vital-build 2>/dev/null || true
docker run --name vital-build --volume /opt/build-apk:/app --workdir /app \
  vital-apk-builder bash /app/build-inner.sh
