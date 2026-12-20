#!/usr/bin/env bash
# Arrête la base PostgreSQL locale d'OpenBanking.
set -euo pipefail

SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=db-common.sh
source "$SELF/db-common.sh"

find_pg_bin || exit 1

if pg_running; then
  "$PGBIN/pg_ctl" -D "$PGDATA" stop
  echo "✅ PostgreSQL arrêté."
else
  echo "ℹ️  PostgreSQL n'était pas démarré."
fi
