#!/bin/bash
# Remplace le lien /opt/android-sdk/bin par un vrai dossier contenant un lanceur
# qui délègue au sdkmanager réel (le script résout alors correctement son classpath).
set -e
docker exec vitalb bash -lc '
set -e
if [ -L /opt/android-sdk/bin ]; then unlink /opt/android-sdk/bin; fi
mkdir -p /opt/android-sdk/bin
cat > /opt/android-sdk/bin/sdkmanager <<"WRAP"
#!/bin/sh
exec /opt/android-sdk/cmdline-tools/latest/bin/sdkmanager "$@"
WRAP
chmod 755 /opt/android-sdk/bin/sdkmanager
echo "--- test du lanceur ---"
/opt/android-sdk/bin/sdkmanager --version
'
