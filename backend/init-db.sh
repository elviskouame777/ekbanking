#!/usr/bin/env bash
# Initialise le cluster PostgreSQL local dédié à OpenBanking (port 5434, sans service système).
# Équivalent macOS/Linux de init-db.ps1. À lancer UNE SEULE FOIS.
# Ensuite : ./start-db.sh  puis  npm run prisma:migrate
set -euo pipefail

SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=db-common.sh
source "$SELF/db-common.sh"

find_pg_bin || exit 1
echo "➡️  PostgreSQL : $PGBIN"

if [ -d "$PGDATA" ]; then
  echo "⚠️  Cluster déjà présent ($PGDATA)."
  echo "   S'il a été créé sous Windows, supprime-le d'abord :  rm -rf '$PGDATA'"
  exit 0
fi

"$PGBIN/initdb" -D "$PGDATA" -U postgres --auth=trust --encoding=UTF8 >/dev/null
"$PGBIN/pg_ctl" -D "$PGDATA" -o "-p $PGPORT" -l "$PGDATA/server.log" start
sleep 2
"$PGBIN/createdb" -h localhost -p "$PGPORT" -U postgres ekbanking

echo "✅ Cluster initialisé et base 'ekbanking' créée sur le port $PGPORT."
