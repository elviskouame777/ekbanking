#!/usr/bin/env bash
#
# Sauvegarde PostgreSQL OpenBanking — à lancer en cron sur le VPS.
#
# POURQUOI CE SCRIPT (plutôt qu'un paquet cloud)
#
#   Le projet n'a pas de budget cloud dédié : on reste sur une sauvegarde
#   LOCALE au serveur, dans un dossier dédié, avec rotation. C'est le niveau
#   minimum qui protège contre :
#     · une erreur SQL humaine (suppression accidentelle) → restauration
#       sur la sauvegarde d'hier
#     · une corruption applicative (bug qui écrit en boucle) → restauration
#       sur une sauvegarde antérieure au déploiement
#
#   Ça ne protège PAS contre la perte de disque. Si le VPS s'enflamme, la
#   dernière sauvegarde part avec. Pour cela il faut un `rsync` ou `rclone`
#   vers un stockage distant (B2, S3, Hetzner Storage Box) — voir le README
#   pour le one-liner à ajouter au bas de ce script.
#
# UTILISATION
#
#   DATABASE_URL="postgresql://user:pwd@host:5432/db" \
#   BACKUP_DIR="/var/backups/ekbanking" \
#   bash backup-db.sh
#
#   Si BACKUP_DIR est absent → /var/backups/ekbanking par défaut.
#   Si DATABASE_URL est absent → lit backend/.env (le même qu'utilise le serveur).
#
# CRON (ligne à poser sur le VPS, 2h du matin heure locale)
#
#   0 2 * * * /opt/ekbanking/backend/scripts/backup-db.sh >> /var/log/ekbanking-backup.log 2>&1
#
# RESTAURATION
#
#   pg_restore --clean --if-exists -d "$DATABASE_URL" /var/backups/ekbanking/ekbanking-YYYYMMDD-HHMM.dump
#
#   --clean --if-exists : purge les objets existants avant de les recréer, pour
#   que la restauration soit idempotente même sur une base déjà peuplée.

set -euo pipefail

# ─── Charger DATABASE_URL depuis .env si absent de l'environnement ────
if [ -z "${DATABASE_URL:-}" ]; then
  ENV_FILE="$(cd "$(dirname "$0")/.." && pwd)/.env"
  if [ -f "$ENV_FILE" ]; then
    # shellcheck disable=SC1090
    set -a; source "$ENV_FILE"; set +a
  fi
fi

if [ -z "${DATABASE_URL:-}" ]; then
  echo "ERREUR: DATABASE_URL n'est pas posée et aucun .env lisible trouvé." >&2
  exit 1
fi

BACKUP_DIR="${BACKUP_DIR:-/var/backups/ekbanking}"
RETENTION_DAYS="${RETENTION_DAYS:-30}"

mkdir -p "$BACKUP_DIR"

TIMESTAMP="$(date '+%Y%m%d-%H%M')"
DUMP_FILE="$BACKUP_DIR/ekbanking-$TIMESTAMP.dump"

# ─── Dump au format custom ────────────────────────────────────────────
# --format=custom produit un fichier compressé que pg_restore sait lire
# sélectivement (un seul schéma, une seule table…). Plus pratique que
# plain SQL pour les restaurations partielles.
# --no-owner / --no-acl : la sauvegarde reste restaurable même si l'user
# PostgreSQL change de nom sur la cible (migration de VPS, par exemple).
echo "[$(date -Iseconds)] Dump de la base vers $DUMP_FILE"
pg_dump \
  --format=custom \
  --no-owner \
  --no-acl \
  --dbname="$DATABASE_URL" \
  --file="$DUMP_FILE"

SIZE="$(du -h "$DUMP_FILE" | cut -f1)"
echo "[$(date -Iseconds)] OK — $DUMP_FILE ($SIZE)"

# ─── Rotation : supprimer les dumps plus vieux que RETENTION_DAYS ─────
# Par défaut on garde 30 jours. Ajuster via RETENTION_DAYS si besoin.
# find -mtime +N trouve les fichiers modifiés il y a STRICTEMENT plus de
# N jours — ce qu'on veut.
echo "[$(date -Iseconds)] Rotation : suppression des dumps > $RETENTION_DAYS jours"
find "$BACKUP_DIR" -maxdepth 1 -name 'ekbanking-*.dump' -type f -mtime "+$RETENTION_DAYS" -print -delete

# ─── Résumé ───────────────────────────────────────────────────────────
echo "[$(date -Iseconds)] Dumps actuels dans $BACKUP_DIR :"
ls -1t "$BACKUP_DIR"/ekbanking-*.dump 2>/dev/null | head -10 || echo "  (aucun)"
