# EKBANKING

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

## Démarrage (première fois)

```bash
cd backend
npm install
./init-db.ps1          # crée le cluster Postgres local dédié (port 5434)
npm run prisma:migrate
npm run seed            # crée l'admin par défaut (voir .env)
npm run dev
```

Puis ouvrir :
- Site vitrine : http://localhost:4100/
- Espace client : http://localhost:4100/app/login.html
- Admin : http://localhost:4100/admin/login.html (identifiants dans `backend/.env`, `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`)

## Démarrages suivants

```bash
cd backend
./start-db.ps1
npm run dev
```

## Flux principal

1. Un client s'inscrit (`/app/register.html`) → statut `PENDING`, aucun compte créé.
2. L'admin approuve (`/admin/dashboard.html`) → un compte EKBANKING est créé (numéro `EK...`), le client peut se connecter.
3. Le client demande un virement ou une carte → statut `PENDING`.
4. L'admin approuve (exécute le virement / active la carte), rejette, ou bloque (virements) — tout est tracé dans le registre (`LedgerEntry`) et le journal d'audit (`AuditLog`).
5. L'admin peut aussi créditer/débiter un compte manuellement depuis la fiche client (dépôt/retrait simulé, raison obligatoire).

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
