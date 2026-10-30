# Fonctions communes aux scripts de base de données (macOS / Linux).
# Localise les binaires PostgreSQL (Homebrew keg-only inclus) et expose PGDATA / PGPORT.
# Ce fichier est « sourcé » par init-db.sh et start-db.sh — pas exécuté directement.

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PGDATA="$DIR/.localdb"
PGPORT=5434

find_pg_bin() {
  # 1) déjà dans le PATH
  if command -v initdb >/dev/null 2>&1; then
    PGBIN="$(cd "$(dirname "$(command -v initdb)")" && pwd)"
    return 0
  fi
  # 2) emplacements usuels (Homebrew Apple Silicon / Intel, Postgres.app)
  for d in \
    /opt/homebrew/opt/postgresql@*/bin \
    /opt/homebrew/bin \
    /usr/local/opt/postgresql@*/bin \
    /usr/local/bin \
    /Applications/Postgres.app/Contents/Versions/*/bin ; do
    if [ -x "$d/initdb" ]; then
      PGBIN="$d"
      return 0
    fi
  done
  echo "❌ PostgreSQL introuvable."
  echo "   Installe-le, par ex. :  brew install postgresql@16"
  return 1
}

pg_running() {
  "$PGBIN/pg_ctl" -D "$PGDATA" status >/dev/null 2>&1
}
