#!/usr/bin/env bash
# =============================================================================
# OpenBanking — installeur VPS Debian/Ubuntu
#
# UNE COMMANDE, à lancer en root sur un VPS fraîchement démarré :
#
#     curl -fsSL https://raw.githubusercontent.com/elviskouame777/ekbanking/main/install.sh \
#       | sudo bash
#
# Ou, si le dépôt est déjà cloné quelque part et que vous êtes dedans :
#
#     sudo bash install.sh
#
# Ce que fait le script, dans l'ordre :
#   1. Vérifie Debian/Ubuntu avec systemd et sort proprement sinon
#   2. Installe curl, git, openssl, PostgreSQL, Node 20 (si absents)
#   3. Crée l'utilisateur système ekbanking (non-login)
#   4. Clone ou met à jour le dépôt dans /opt/ekbanking
#   5. Crée la base PostgreSQL et son utilisateur si absents
#   6. Génère /opt/ekbanking/backend/.env avec des secrets aléatoires
#      (JWT, CARD_ENCRYPTION_KEY, DOCUMENT_ENCRYPTION_KEY, mot de passe DB,
#       mot de passe admin) — mode 600, propriétaire ekbanking
#   7. Installe les dépendances, génère le client Prisma, applique les
#      migrations, compile le TypeScript et crée l'administrateur initial
#   8. Déploie l'unité systemd ekbanking.service et la démarre
#   9. Écrit à l'écran les identifiants admin et l'URL d'accès
#
# IDEMPOTENT : relancer le script met à jour le code (git pull), rejoue les
# migrations et redémarre le service. Il NE RÉGÉNÈRE PAS les secrets ni le mot
# de passe admin : une installation déjà en place reste utilisable. Pour
# repartir à zéro, supprimer /opt/ekbanking et la base ekbanking à la main.
#
# N'INSTALLE PAS de reverse proxy ni de TLS : le service écoute sur
# 127.0.0.1:4100 par défaut. À vous d'ajouter un nginx/Caddy/Cloudflare devant.
# =============================================================================

set -euo pipefail

# ─── Paramètres (surchargables par variables d'environnement) ────────────────
REPO_URL="${EKB_REPO_URL:-https://github.com/elviskouame777/ekbanking.git}"
BRANCH="${EKB_BRANCH:-main}"
INSTALL_DIR="${EKB_INSTALL_DIR:-/opt/ekbanking}"
SERVICE_USER="${EKB_SERVICE_USER:-ekbanking}"
SERVICE_NAME="${EKB_SERVICE_NAME:-ekbanking}"
APP_PORT="${EKB_PORT:-4100}"
BIND_HOST="${EKB_HOST:-127.0.0.1}"  # 0.0.0.0 pour écouter publiquement
DB_NAME="${EKB_DB_NAME:-ekbanking}"
DB_USER="${EKB_DB_USER:-ekbanking}"
NODE_MAJOR="20"
ADMIN_EMAIL="${EKB_ADMIN_EMAIL:-admin@ekbanking.local}"
ADMIN_NAME="${EKB_ADMIN_NAME:-}"
# Domaine pointé sur le serveur : EKB_DOMAIN=banque.exemple.com
# (ou l'adresse complète : EKB_PUBLIC_URL=https://banque.exemple.com).
PUBLIC_BASE_URL="${EKB_PUBLIC_URL:-${EKB_DOMAIN:+https://${EKB_DOMAIN}}}"
PUBLIC_BASE_URL="${PUBLIC_BASE_URL%/}"

# ─── Couleurs et aides d'affichage ────────────────────────────────────────────
C_OK=$'\033[0;32m'; C_WARN=$'\033[0;33m'; C_ERR=$'\033[0;31m'; C_DIM=$'\033[0;90m'; C_RST=$'\033[0m'
log()   { printf "${C_OK}➜${C_RST} %s\n" "$*"; }
warn()  { printf "${C_WARN}⚠${C_RST}  %s\n" "$*"; }
err()   { printf "${C_ERR}✗${C_RST} %s\n" "$*" >&2; }
dim()   { printf "${C_DIM}%s${C_RST}\n" "$*"; }
step()  { printf "\n${C_OK}━━ %s${C_RST}\n" "$*"; }

# ─── Vérifications préalables ────────────────────────────────────────────────
if [[ -n "$PUBLIC_BASE_URL" && ! "$PUBLIC_BASE_URL" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]+)?$ ]]; then
  err "Domaine ou adresse publique invalide : ${PUBLIC_BASE_URL}"
  dim "Exemple : EKB_DOMAIN=banque.exemple.com"
  exit 1
fi

if [[ $EUID -ne 0 ]]; then
  err "Ce script doit être exécuté en root."
  dim "Essayez : sudo bash install.sh"
  exit 1
fi

if ! command -v apt-get >/dev/null 2>&1; then
  err "Distribution non supportée. Ce script cible Debian/Ubuntu (apt-get requis)."
  exit 1
fi

if ! command -v systemctl >/dev/null 2>&1; then
  err "systemd est requis (pas trouvé)."
  exit 1
fi

# ─── Paquets système ────────────────────────────────────────────────────────
step "Installation des paquets système"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y >/dev/null
apt-get install -y curl git ca-certificates gnupg openssl postgresql postgresql-contrib build-essential >/dev/null
log "Paquets de base installés."

# ─── Node.js 20 (NodeSource si absent ou trop vieux) ─────────────────────────
need_node=1
if command -v node >/dev/null 2>&1; then
  current_major=$(node -v | sed 's/^v//' | cut -d. -f1)
  if [[ "$current_major" =~ ^[0-9]+$ ]] && (( current_major >= NODE_MAJOR )); then
    need_node=0
    log "Node.js $(node -v) déjà présent."
  fi
fi
if (( need_node )); then
  step "Installation de Node.js ${NODE_MAJOR}"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - >/dev/null
  apt-get install -y nodejs >/dev/null
  log "Node.js $(node -v) installé."
fi

# ─── PostgreSQL ──────────────────────────────────────────────────────────────
step "Configuration de PostgreSQL"
systemctl enable --now postgresql >/dev/null
# Mot de passe DB : généré UNE FOIS puis conservé dans le .env. Le code plus
# bas (étape .env) relit l'existant et ne régénère pas sur un relancement.
DB_PASSWORD_NEW="$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-32)"

# Utilisateur et base : création idempotente. On passe par psql en tant que
# postgres (peer auth par défaut sur Debian/Ubuntu).
USER_EXISTS=$(sudo -u postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='${DB_USER}'" || true)
if [[ "$USER_EXISTS" != "1" ]]; then
  sudo -u postgres psql -c "CREATE USER \"${DB_USER}\" WITH PASSWORD '${DB_PASSWORD_NEW}';" >/dev/null
  log "Utilisateur DB « ${DB_USER} » créé."
else
  log "Utilisateur DB « ${DB_USER} » déjà présent (mot de passe inchangé)."
fi

DB_EXISTS=$(sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='${DB_NAME}'" || true)
if [[ "$DB_EXISTS" != "1" ]]; then
  sudo -u postgres psql -c "CREATE DATABASE \"${DB_NAME}\" OWNER \"${DB_USER}\";" >/dev/null
  log "Base « ${DB_NAME} » créée."
else
  log "Base « ${DB_NAME} » déjà présente."
fi

# ─── Utilisateur système ─────────────────────────────────────────────────────
step "Utilisateur système « ${SERVICE_USER} »"
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "$INSTALL_DIR" --shell /bin/bash "$SERVICE_USER"
  log "Utilisateur ${SERVICE_USER} créé (home : $INSTALL_DIR)."
else
  log "Utilisateur ${SERVICE_USER} déjà présent."
  # S'assurer que son home est bien INSTALL_DIR (utile si installé ailleurs auparavant)
  usermod -d "$INSTALL_DIR" "$SERVICE_USER" 2>/dev/null || true
fi

# ─── Clone ou mise à jour du dépôt ───────────────────────────────────────────
step "Code source dans ${INSTALL_DIR}"
if [[ -d "$INSTALL_DIR/.git" ]]; then
  cd "$INSTALL_DIR"
  # Marque le dossier comme sûr : git refuserait de l'opérer sinon quand root
  # écrit dans un dossier appartenant à ekbanking.
  git config --global --add safe.directory "$INSTALL_DIR" 2>/dev/null || true
  sudo -u "$SERVICE_USER" git fetch --prune origin >/dev/null
  sudo -u "$SERVICE_USER" git checkout "$BRANCH" >/dev/null 2>&1
  sudo -u "$SERVICE_USER" git reset --hard "origin/$BRANCH" >/dev/null
  log "Dépôt mis à jour (branche $BRANCH)."
else
  # Le dossier peut exister vide (home créé par useradd). git clone refuse un
  # dossier non vide, donc on clone à côté puis on déplace.
  if [[ -d "$INSTALL_DIR" ]] && [[ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null)" ]]; then
    err "$INSTALL_DIR existe et n'est pas vide, sans dépôt git. Videz-le ou pointez EKB_INSTALL_DIR ailleurs."
    exit 1
  fi
  rm -rf "$INSTALL_DIR"
  sudo -u "$SERVICE_USER" git clone --branch "$BRANCH" --depth 1 "$REPO_URL" "$INSTALL_DIR" >/dev/null
  git config --global --add safe.directory "$INSTALL_DIR" 2>/dev/null || true
  log "Dépôt cloné."
fi

# ─── Fichier .env ────────────────────────────────────────────────────────────
step "Configuration (.env)"
ENV_FILE="$INSTALL_DIR/backend/.env"
if [[ -f "$ENV_FILE" ]]; then
  log "Fichier .env existant conservé (secrets et mot de passe admin inchangés)."
  # Cas courant : on installe d'abord, on pointe le domaine ensuite. Un domaine
  # fourni à la relance est donc enregistré ; sinon on reprend celui du .env.
  if [[ -n "$PUBLIC_BASE_URL" ]]; then
    if grep -q '^PUBLIC_BASE_URL=' "$ENV_FILE"; then
      sed -i "s|^PUBLIC_BASE_URL=.*|PUBLIC_BASE_URL=\"${PUBLIC_BASE_URL}\"|" "$ENV_FILE"
    else
      printf 'PUBLIC_BASE_URL="%s"\n' "$PUBLIC_BASE_URL" >> "$ENV_FILE"
    fi
    log "Adresse publique enregistrée : ${PUBLIC_BASE_URL}"
  else
    PUBLIC_BASE_URL="$(grep -E '^PUBLIC_BASE_URL=' "$ENV_FILE" | tail -1 | cut -d= -f2- | tr -d '"' || true)"
    PUBLIC_BASE_URL="${PUBLIC_BASE_URL%/}"
  fi
  # On relit le mot de passe DB pour l'afficher à la fin.
  DB_PASSWORD="$(grep -E '^DATABASE_URL=' "$ENV_FILE" | sed -E 's|.*://[^:]+:([^@]+)@.*|\1|')"
  ADMIN_PASSWORD="$(grep -E '^SEED_ADMIN_PASSWORD=' "$ENV_FILE" | cut -d'"' -f2)"
  ADMIN_EMAIL="$(grep -E '^SEED_ADMIN_EMAIL=' "$ENV_FILE" | cut -d'"' -f2 || echo "$ADMIN_EMAIL")"
else
  # Le mot de passe DB du .env et celui réellement posé en base doivent
  # coïncider. Au premier run, on vient de poser DB_PASSWORD_NEW ci-dessus,
  # donc on le retient. Si un ancien utilisateur existait sans .env, le script
  # a affiché « déjà présent » et on n'a PAS son mot de passe : on le réaligne.
  if [[ "$USER_EXISTS" == "1" ]] && [[ ! -f "$ENV_FILE" ]]; then
    warn "Utilisateur DB existait sans .env — réalignement de son mot de passe."
    sudo -u postgres psql -c "ALTER USER \"${DB_USER}\" WITH PASSWORD '${DB_PASSWORD_NEW}';" >/dev/null
  fi
  DB_PASSWORD="$DB_PASSWORD_NEW"

  JWT_SECRET="$(openssl rand -base64 48 | tr -d '\n')"
  CARD_KEY="$(openssl rand -base64 48 | tr -d '\n')"
  DOC_KEY="$(openssl rand -base64 48 | tr -d '\n')"
  ADMIN_PASSWORD="$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-20)"

  cat > "$ENV_FILE" <<EOF
# Généré par install.sh le $(date -u +'%Y-%m-%d %H:%M:%SZ'). NE PAS COMMITER.

NODE_ENV=production
PORT=${APP_PORT}
HOST=${BIND_HOST}

DATABASE_URL="postgresql://${DB_USER}:${DB_PASSWORD}@localhost:5432/${DB_NAME}?schema=public"

# Secrets — régénérables à l'init, JAMAIS après (les sessions existantes
# tomberaient et les cartes/documents existants deviendraient illisibles).
JWT_SECRET="${JWT_SECRET}"
CARD_ENCRYPTION_KEY="${CARD_KEY}"
DOCUMENT_ENCRYPTION_KEY="${DOC_KEY}"

# Administrateur initial. Si l'e-mail existe déjà en base, le seed sort sans
# toucher au compte (voir backend/src/seed.ts) — modifier ces lignes ne changera
# donc rien. Changer le mot de passe se fait depuis le back-office.
SEED_ADMIN_EMAIL="${ADMIN_EMAIL}"
SEED_ADMIN_PASSWORD="${ADMIN_PASSWORD}"
SEED_ADMIN_NAME="${ADMIN_NAME}"

# Vide ⇒ les liens repartent du Host de la requête. Renseignez si un reverse
# proxy sert le site sur un domaine public — sinon les e-mails de confirmation
# et les QR codes pointeront vers l'adresse IP interne.
PUBLIC_BASE_URL="${PUBLIC_BASE_URL}"
EOF
  chown "$SERVICE_USER":"$SERVICE_USER" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  log ".env créé (mode 600)."
fi

# ─── Dépendances, build, migrations, seed ───────────────────────────────────
step "Dépendances et compilation"
cd "$INSTALL_DIR/backend"
sudo -u "$SERVICE_USER" npm ci --no-audit --no-fund >/dev/null
log "Dépendances installées."

sudo -u "$SERVICE_USER" npx prisma generate >/dev/null
sudo -u "$SERVICE_USER" npx prisma migrate deploy
log "Migrations appliquées."

sudo -u "$SERVICE_USER" npm run build >/dev/null 2>&1 || {
  err "Compilation échouée. Lancez manuellement : cd $INSTALL_DIR/backend && npm run build"
  exit 1
}
log "Compilation réussie."

sudo -u "$SERVICE_USER" node dist/seed.js
log "Seed exécuté."

# ─── Unité systemd ──────────────────────────────────────────────────────────
step "Service systemd « ${SERVICE_NAME} »"
UNIT_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
cat > "$UNIT_FILE" <<EOF
[Unit]
Description=OpenBanking backend (Fastify + Prisma)
Documentation=https://github.com/elviskouame777/ekbanking
After=network-online.target postgresql.service
Wants=network-online.target
Requires=postgresql.service

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${INSTALL_DIR}/backend
EnvironmentFile=${INSTALL_DIR}/backend/.env
ExecStart=/usr/bin/node dist/server.js
Restart=on-failure
RestartSec=3

# Durcissement léger : le service n'écrit QUE dans son home et dans
# /opt/ekbanking/backend/uploads (créé au premier téléversement).
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${INSTALL_DIR}
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "${SERVICE_NAME}" >/dev/null
systemctl restart "${SERVICE_NAME}"
log "Service ${SERVICE_NAME} démarré."

# ─── Attente et vérification santé ──────────────────────────────────────────
sleep 3
if ! systemctl is-active --quiet "${SERVICE_NAME}"; then
  err "Le service n'est pas actif. Voir : journalctl -u ${SERVICE_NAME} -n 50"
  exit 1
fi

# Test HTTP rapide sur l'endpoint public /api/site-config
if curl -fsS "http://${BIND_HOST}:${APP_PORT}/api/site-config" >/dev/null 2>&1; then
  log "API répond sur http://${BIND_HOST}:${APP_PORT}/."
else
  warn "API lancée mais /api/site-config ne répond pas encore. Patientez ou vérifiez les logs."
fi

# ─── Récapitulatif ──────────────────────────────────────────────────────────
# Ce qu'il reste à faire pour atteindre le super admin depuis son ordinateur.
aide_acces() {
  if [[ -n "$PUBLIC_BASE_URL" ]]; then
    [[ "$BIND_HOST" == "127.0.0.1" ]] || return 0
    cat <<AIDE
Si ${PUBLIC_BASE_URL} ne répond pas encore : le domaine doit pointer sur
ce serveur, avec un serveur HTTPS devant l'application. Avec Caddy, ajoutez à
/etc/caddy/Caddyfile puis « systemctl reload caddy » :

  ${PUBLIC_BASE_URL#*://} {
    reverse_proxy 127.0.0.1:${APP_PORT}
  }
AIDE
  else
    cat <<AIDE
Cette adresse ne marche que depuis le serveur lui-même. Deux solutions :
  • un domaine pointé sur le serveur, puis relancez :
      sudo EKB_DOMAIN=banque.exemple.com bash ${INSTALL_DIR}/install.sh
  • ou un tunnel depuis votre ordinateur, puis ouvrez la même adresse :
      ssh -L ${APP_PORT}:127.0.0.1:${APP_PORT} root@IP-DU-SERVEUR
AIDE
  fi
}

PUBLIC_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"

cat <<EOF

${C_OK}╔══════════════════════════════════════════════════════════╗
║              OpenBanking installé et démarré               ║
╚══════════════════════════════════════════════════════════╝${C_RST}

  URL interne   : http://${BIND_HOST}:${APP_PORT}/
EOF
if [[ "$BIND_HOST" == "127.0.0.1" ]]; then
  echo "  (BIND_HOST=127.0.0.1 — invisible depuis l'extérieur. Mettez un reverse"
  echo "  proxy devant, ou relancez avec EKB_HOST=0.0.0.0 pour écouter partout.)"
fi
if [[ -n "$PUBLIC_IP" ]]; then
  echo "  IP de la machine : ${PUBLIC_IP}"
fi
cat <<EOF

  Super admin  : ${PUBLIC_BASE_URL:-http://${BIND_HOST}:${APP_PORT}}/admin/login.html
  E-mail       : ${ADMIN_EMAIL}
  Mot de passe : ${ADMIN_PASSWORD}
  (Changez-le dès la première connexion.)

$(aide_acces)

${C_DIM}Logs       :${C_RST} journalctl -u ${SERVICE_NAME} -f
${C_DIM}Statut     :${C_RST} systemctl status ${SERVICE_NAME}
${C_DIM}Redémarrer :${C_RST} systemctl restart ${SERVICE_NAME}
${C_DIM}Config     :${C_RST} ${ENV_FILE}
${C_DIM}Mise à jour:${C_RST} sudo bash ${INSTALL_DIR}/install.sh

EOF
