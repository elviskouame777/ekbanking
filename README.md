[![CI](https://github.com/elviskouame777/ekbanking/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/elviskouame777/ekbanking/actions/workflows/ci.yml)

# OpenBanking

Plateforme de gestion de comptes bancaires à **validation manuelle admin** :
pas de licence bancaire, pas de connexion à un réseau réel (SWIFT, Visa/Mastercard...).
Chaque inscription, virement et demande de carte passe par une file d'attente que
l'administrateur approuve, rejette ou bloque à la main.

## Structure

```
ekbanking/
  backend/       API Node + TypeScript + Fastify + Prisma + Postgres
  public-site/   Page vitrine (/)
  client-app/    Espace client (/app/)
  admin-panel/   Back-office admin (/admin/)
```

Les 3 frontends sont du HTML/CSS/JS statique (pas de build) servis directement
par le backend Fastify — un seul serveur à lancer en dev.

## Prérequis

- **Node.js ≥ 20** et **npm**
- **PostgreSQL 16+** (binaires `initdb` / `pg_ctl` / `createdb`) — les scripts gèrent un cluster local dédié sur le port `5434`, indépendant de tout service système.
  - **Windows** : [PostgreSQL officiel](https://www.postgresql.org/download/windows/) (les scripts `.ps1` pointent vers `C:\Program Files\PostgreSQL\16\bin`).
  - **macOS** : [Postgres.app](https://postgresapp.com) ou `brew install postgresql@16` — les scripts `.sh` détectent automatiquement les binaires.
  - **Linux** : paquet `postgresql` de la distribution.

## Démarrage (première fois)

**macOS / Linux :**

```bash
cd backend
npm install
./init-db.sh           # crée le cluster Postgres local dédié (port 5434)
npm run prisma:migrate
npm run seed            # crée l'admin par défaut (voir .env)
npm run dev
```

**Windows (PowerShell)** — mêmes étapes avec `./init-db.ps1` à la place de `./init-db.sh`.

Puis ouvrir :
- Site vitrine : http://localhost:4100/
- Espace client : http://localhost:4100/app/login.html
- Admin : http://localhost:4100/admin/login.html (identifiants dans `backend/.env`, `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`)

## Démarrages suivants

**macOS / Linux :**

```bash
cd backend
./start-db.sh          # démarre la base (./stop-db.sh pour l'arrêter)
npm run dev
```

**Windows (PowerShell)** — `./start-db.ps1` à la place de `./start-db.sh`.

## Tests

```bash
cd backend
npm test           # une passe, exit code pour CI
npm run test:watch # mode veille, relance sur chaque modification
```

### Intégration continue

Chaque **push sur main** et chaque **pull request** déclenche
`.github/workflows/ci.yml`, qui lance successivement :
`npx prisma generate`, `npm run typecheck`, `npm run build`, `npm test`.
Un échec bloque la PR (une fois la protection de branche activée dans
*Settings → Branches*). Le workflow tourne sur Node 22 LTS avec cache
npm actif — la CI complète prend ~1 min.

Le workflow de publication Docker (`docker-publish.yml`) tourne
séparément, seulement sur `push main` + tags `v*.*.*`.

## Rotation du secret JWT (opération DevOps)

Le JWT est signé avec un secret serveur stocké dans le `.env` de prod
(`JWT_SECRET_CURRENT`). Si vous suspectez une fuite — ou simplement par
hygiène périodique —, voici la marche à suivre pour le changer **sans
déconnecter tout le monde** :

1. Générer un nouveau secret :
```bash
cd backend
npm run jwt:generate
```

2. Dans le `.env` de production, mettre les **deux** secrets en
   parallèle (le `.env` reste la source de vérité, la DB ne stocke
   jamais les secrets eux-mêmes) :
   ```
   JWT_SECRET_CURRENT=<nouveau secret généré>
   JWT_SECRET_PREVIOUS=<ancienne valeur de JWT_SECRET_CURRENT>
   ```

3. Redémarrer le serveur. Les sessions existantes continuent de
   marcher : elles ont été signées avec `PREVIOUS`, qui est encore
   accepté.

4. Dans le back-office : **Sécurité → Démarrer la rotation (12 h)**.
   Cela pose dans la base la fenêtre d'acceptation du secret
   PREVIOUS (12 h, durée légèrement supérieure au TTL d'un JWT).

5. Après 12 h : retirer `JWT_SECRET_PREVIOUS` du `.env` et redémarrer.
   Toute session encore signée avec l'ancien secret est désormais
   refusée — mais dans la pratique elles ont toutes expiré.

**Kill-switch d'urgence.** Si vous ne pouvez pas attendre 12 h (secret
clairement compromis), la section **Sécurité → Kill-switch global**
coupe toutes les sessions d'un rôle en 30 s. Les utilisateurs devront
se reconnecter. Réservé aux SUPERADMIN, avec motif obligatoire traçable
dans AuditLog.

## Sauvegardes DB (opération DevOps)

**Pourquoi.** Une erreur SQL humaine (`DELETE FROM users WHERE ...` malheureux)
ou un bug applicatif qui écrit en boucle peuvent corrompre la base en
quelques secondes. Sans sauvegarde datée, aucune récupération possible —
même la rotation JWT et les logs n'y changent rien.

**Script fourni.** [`backend/scripts/backup-db.sh`](backend/scripts/backup-db.sh)
fait un `pg_dump --format=custom` daté dans `/var/backups/ekbanking/` et
tourne une rotation à 30 jours. Il lit `DATABASE_URL` depuis
l'environnement ou depuis `backend/.env` par défaut.

**Mise en place** (sur le VPS, après `install.sh`) :

```bash
# Ligne de cron à poser dans /etc/cron.d/ekbanking-backup (root)
0 2 * * * root /opt/ekbanking/backend/scripts/backup-db.sh >> /var/log/ekbanking-backup.log 2>&1
```

Chaque nuit à 2h, un dump nommé `ekbanking-YYYYMMDD-HHMM.dump` s'écrit,
et les dumps de plus de 30 jours sont supprimés.

**Protection OFF-SITE (recommandée).** La sauvegarde locale protège contre
l'erreur humaine et le bug applicatif, pas contre la perte de disque.
Pour parer la perte du VPS lui-même, ajouter en fin de script un
`rclone` vers un stockage distant :

```bash
rclone copy /var/backups/ekbanking b2:ekbanking-backups --max-age 24h
```

(Backblaze B2, Hetzner Storage Box, S3, etc. — tous coûtent < 1 € / mois
pour quelques Go.)

**Restauration.**

```bash
pg_restore --clean --if-exists -d "$DATABASE_URL" \
  /var/backups/ekbanking/ekbanking-YYYYMMDD-HHMM.dump
```

`--clean --if-exists` rend la restauration idempotente — purge les
objets existants avant de les recréer, utile même sur une base déjà
peuplée.

## Logs et alertes

**Format.** En développement, Pino rend des lignes lisibles à l'œil nu
(`pino-pretty`). En production, JSON par ligne — c'est le seul format
qu'un collecteur (BetterStack, Logtail, Loki, CloudWatch…) sait
ingérer. Variable d'env `LOG_LEVEL` (défaut `info`) pour ajuster la
verbosité.

**Request-id.** Chaque requête reçoit un UUID posé dans tous ses logs
sous `reqId` et renvoyé au client dans le header `x-request-id`. Un
utilisateur qui copie la réponse à l'équipe support permet de retrouver
la ligne exacte dans les logs — sans croisement par timestamp et IP.

**Redactions.** Les champs sensibles (mots de passe, tokens, cookies,
PAN, CVV, PIN, codes OTP, secrets TOTP) sont remplacés par
`[Redacted]` dans les logs. C'est la défense en profondeur : même si
une route oublie de masquer avant `log.info({...})`, le secret ne sort
pas. Voir `backend/src/lib/logger.ts` pour la liste des motifs.

**Alertes 5xx automatiques.** Toute réponse 500+ (handler qui throw ou
`reply.code(5xx)` nu) déclenche un signalement Telegram sur le canal
`securite`. Anti-spam : une seule alerte par motif URL + statut +
nom d'erreur toutes les 5 minutes. Le signalement contient
l'identifiant de requête, le statut et un extrait du stack. Voir
`backend/src/lib/httpErrorAlerting.ts`.

Les tests vivent dans `backend/test/` (hors de `src/`, exclus du build
de production). Ils sont posés par la PR « setup vitest » et couvrent
pour l'instant les fonctions pures des correctifs de l'audit sécurité :
récurrence de virement sur le 31 du mois, montant de parrainage par
devise, défense CSRF double-submit. Les tests d'intégration (Fastify +
Prisma + DB réelle) viendront quand le besoin se présentera — ils
nécessiteront un `test/setup.ts` qui bootstrappe une DB de test.

## Flux principal

1. Un client s'inscrit (`/app/register.html`) → statut `PENDING`, aucun compte créé.
2. L'admin approuve (`/admin/dashboard.html`) → un compte OpenBanking est créé (numéro `EK...`), le client peut se connecter.
3. Le client demande un virement ou une carte → statut `PENDING`.
4. L'admin approuve (exécute le virement / active la carte), rejette, ou bloque (virements) — tout est tracé dans le registre (`LedgerEntry`) et le journal d'audit (`AuditLog`).
5. L'admin peut aussi créditer/débiter un compte manuellement depuis la fiche client (dépôt/retrait simulé, raison obligatoire).

## Déploiement via EKPANEL (appli Docker en un clic)

Si votre VPS tourne déjà **[EKPANEL](https://github.com/elviskouame777/CloudHostPro)**
(le panel d'hébergement ElvisHostCloud), OpenBanking apparaît dans la bibliothèque
Docker à partir de la version 1.52.0 : **Applis → Docker → OpenBanking →
Installer**, saisir l'e-mail et le mot de passe admin, et EKPANEL s'occupe du
reste (compose, Postgres 16 bundlé, volume persistant, reverse proxy Caddy TLS
vers un domaine).

L'image est publiée sur GHCR par ce dépôt :
`ghcr.io/elviskouame777/ekbanking:latest` (`linux/amd64` et `linux/arm64`).

## Déploiement sur un VPS Debian/Ubuntu (une commande)

Pour un VPS **sans** EKPANEL (Debian 11+ / Ubuntu 22.04+, root requis) :

```bash
curl -fsSL https://raw.githubusercontent.com/elviskouame777/ekbanking/main/install.sh | sudo bash
```

Le script [`install.sh`](install.sh) :

1. installe Node 20, PostgreSQL et les paquets manquants (`apt-get`),
2. crée l'utilisateur système `ekbanking`, la base, le rôle PostgreSQL,
3. clone le dépôt dans `/opt/ekbanking` (ou le met à jour s'il est déjà là),
4. génère `/opt/ekbanking/backend/.env` avec des secrets aléatoires (JWT, clés
   de chiffrement cartes et documents, mot de passe DB, mot de passe admin),
5. installe les dépendances, applique les migrations, compile, exécute le seed,
6. déploie une unité systemd `ekbanking.service` et la démarre,
7. affiche l'URL, l'e-mail et le mot de passe admin à utiliser pour la
   première connexion.

Il est **idempotent** : relancer la commande met à jour le code, rejoue les
migrations et redémarre le service, sans toucher aux secrets ni au mot de passe
admin.

Par défaut il écoute sur **127.0.0.1:4100** — mettez un reverse proxy
(nginx, Caddy, Cloudflare Tunnel) devant pour servir en HTTPS. Pour écouter sur
toutes les interfaces à la place, relancer avec `EKB_HOST=0.0.0.0`.

Les variables suivantes surchargent les défauts (toutes optionnelles) :

| Variable          | Défaut                                          |
| ----------------- | ----------------------------------------------- |
| `EKB_REPO_URL`    | `https://github.com/elviskouame777/ekbanking.git` |
| `EKB_BRANCH`      | `main`                                          |
| `EKB_INSTALL_DIR` | `/opt/ekbanking`                                |
| `EKB_PORT`        | `4100`                                          |
| `EKB_HOST`        | `127.0.0.1`                                     |
| `EKB_ADMIN_EMAIL` | `admin@ekbanking.local`                         |
| `EKB_PUBLIC_URL`  | *(vide)* — URL publique pour les liens dans les e-mails |

## Déploiement (Render)

Le dépôt contient un Blueprint Render prêt à l'emploi : **[`render.yaml`](render.yaml)**
(un service web + une base Postgres + un disque persistant).

👉 **Guide pas à pas : [DEPLOIEMENT-RENDER.md](DEPLOIEMENT-RENDER.md)**

En résumé :

```bash
cd backend
npm ci --include=dev && npm run build   # prisma generate + tsc → backend/dist/
npm run start:prod                      # migrate deploy + seed + node dist/server.js
```

⚠️ **Le disque de Render est éphémère.** Sans le disque persistant monté sur `/var/data`
et la variable `STORAGE_DIR=/var/data`, les logos du site **et les justificatifs des
clients** disparaissent à chaque déploiement. C'est le point à ne pas rater — il est
détaillé en tête du guide.

Deux variables sont à saisir à la main dans Render : `SEED_ADMIN_EMAIL` et
`SEED_ADMIN_PASSWORD`. Toutes les autres sont posées par le Blueprint ou générées par
Render.

## Notes de conception

- **Numéro de compte** : format interne `EK` + 10 chiffres — ce n'est pas une IBAN.
- **Carte virtuelle** : numéro interne (préfixe `993`, hors plages Visa/Mastercard réelles), CVV non stocké en clair (affiché une seule fois à l'activation).
- **Grand livre en partie double** : chaque mouvement de solde crée une `LedgerEntry` immuable avec le solde après opération, pour un audit fiable.
- **Chemins de fichiers** : `backend/src/lib/storage.ts` expose `CODE_ROOT` (racine du dépôt, déduite de l'emplacement du code) et `STORAGE_ROOT` (piloté par `STORAGE_DIR`). Aucun chemin ne dépend de `process.cwd()` : le serveur démarre depuis n'importe quel dossier de travail, en `src/` comme en `dist/`.
