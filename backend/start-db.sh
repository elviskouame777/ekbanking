#!/usr/bin/env bash
# Démarre la base PostgreSQL locale d'OpenBanking (port 5434, sans service système).
# Équivalent macOS/Linux de start-db.ps1. À relancer après un redémarrage. Puis : npm run dev
set -euo pipefail

SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=db-common.sh
source "$SELF/db-common.sh"

find_pg_bin || exit 1

if [ ! -d "$PGDATA" ]; then
  echo "❌ Cluster introuvable ($PGDATA). Lance d'abord : ./init-db.sh"
  exit 1
fi

if pg_running; then
  echo "✅ PostgreSQL déjà en écoute sur le port $PGPORT."
  exit 0
fi

"$PGBIN/pg_ctl" -D "$PGDATA" -o "-p $PGPORT" -l "$PGDATA/server.log" start
sleep 2
if pg_running; then
  echo "✅ PostgreSQL démarré sur le port $PGPORT. Base : ekbanking"
else
  echo "❌ Échec du démarrage. Voir $PGDATA/server.log"
  exit 1
fi
