#!/bin/sh
# Écrit config.js à partir de GOOGLE_CLIENT_ID (exécuté par l'entrypoint officiel de nginx).
set -eu
ID="${GOOGLE_CLIENT_ID:-}"
case "$ID" in
  *[!A-Za-z0-9.-]*) echo "fredonne: GOOGLE_CLIENT_ID invalide, export Drive désactivé" >&2; ID="" ;;
esac
printf "window.FREDONNE_CONFIG = { googleClientId: '%s' };\n" "$ID" > /usr/share/nginx/html/config.js
if [ -n "$ID" ]; then echo "fredonne: export Google Drive activé"; else echo "fredonne: export Google Drive désactivé (GOOGLE_CLIENT_ID vide)"; fi
