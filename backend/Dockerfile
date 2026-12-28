# =============================================================================
# EKBANKING — image Docker production, construite en deux étapes.
#
# Étape 1 (builder) : image Node complète, installe les dépendances de dev,
# génère le client Prisma et compile le TypeScript vers dist/.
# Étape 2 (runtime) : image Node alpine minimale, copie uniquement dist/, les
# dépendances de prod, le schéma Prisma et ses migrations, puis lance
# `npm run start:prod` qui applique les migrations, exécute le seed et démarre
# le serveur Fastify.
#
# Les frontends statiques (public-site/, client-app/, admin-panel/) et le
# dossier shared/ sont copiés depuis la RACINE du dépôt — pas depuis backend/.
# Le build doit donc être lancé depuis la racine, avec `-f backend/Dockerfile .`.
# C'est aussi ce que fait .github/workflows/docker-publish.yml.
#
# L'image ne bundle PAS PostgreSQL : le compose EKPANEL lance un service DB à
# côté (comme Umami/Directus). Le .env donne DATABASE_URL pointant sur ce
# service via le réseau Docker interne.
# =============================================================================

# ─── Étape 1 : build ────────────────────────────────────────────────────────
FROM node:20-bookworm-slim AS builder
WORKDIR /app

# OpenSSL : Prisma en a besoin pour générer son client (sinon avertissement
# runtime « Prisma failed to detect the libssl/openssl version »).
RUN apt-get update && apt-get install -y --no-install-recommends openssl \
 && rm -rf /var/lib/apt/lists/*

# Dépendances d'abord (couche cache réutilisée tant que package*.json ne bouge pas)
COPY backend/package*.json backend/prisma ./backend/
WORKDIR /app/backend
RUN npm ci --no-audit --no-fund

# Code source backend
COPY backend/src ./src
COPY backend/tsconfig.json ./

# Les trois frontends statiques et shared/ : nécessaires au build (chemins
# calculés) et au runtime (servis en statique par Fastify).
COPY public-site /app/public-site
COPY client-app /app/client-app
COPY admin-panel /app/admin-panel
COPY shared /app/shared

RUN npm run build

# ─── Étape 2 : runtime ──────────────────────────────────────────────────────
FROM node:20-bookworm-slim AS runtime
WORKDIR /app

# openssl : idem étape 1, Prisma en a besoin à l'exécution.
# curl : pour le HEALTHCHECK plus bas (Alpine n'a ni l'un ni l'autre par défaut).
RUN apt-get update && apt-get install -y --no-install-recommends openssl curl \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd -r ekbanking && useradd -r -g ekbanking -d /app ekbanking

# Dépendances de prod uniquement (prisma client inclus)
COPY backend/package*.json ./backend/
WORKDIR /app/backend
RUN npm ci --omit=dev --no-audit --no-fund

# Artefacts de build
COPY --from=builder /app/backend/dist ./dist
COPY --from=builder /app/backend/node_modules/.prisma ./node_modules/.prisma
COPY backend/prisma ./prisma
# Polices des documents PDF en grec et en arabe.
COPY backend/assets ./assets

# Frontends et assets partagés (servis en statique par Fastify)
COPY --from=builder /app/public-site /app/public-site
COPY --from=builder /app/client-app /app/client-app
COPY --from=builder /app/admin-panel /app/admin-panel
COPY --from=builder /app/shared /app/shared

# Dossier de données : /data est monté comme volume par le compose.
# STORAGE_DIR y pointe, donc uploads/ et private-uploads/ y vivent et
# survivent aux redéploiements.
RUN mkdir -p /data/uploads /data/private-uploads && chown -R ekbanking:ekbanking /data /app
ENV STORAGE_DIR=/data \
    NODE_ENV=production \
    PORT=4100 \
    HOST=0.0.0.0

USER ekbanking
EXPOSE 4100

# /api/site-config est public, léger, et ne nécessite pas de DB prête : parfait
# pour que Docker sache quand le service est utilisable.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD curl -fsS http://127.0.0.1:4100/api/site-config >/dev/null || exit 1

# start:prod enchaîne : prisma migrate deploy && node dist/seed.js && node dist/server.js
# L'ordre est important : seed après migrations, serveur en dernier.
CMD ["npm", "run", "start:prod"]
