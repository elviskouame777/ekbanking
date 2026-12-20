#!/usr/bin/env node
/**
 * Génère un secret JWT robuste (32 octets, base hex = 64 caractères),
 * à copier dans JWT_SECRET_CURRENT du .env de production.
 *
 * Utilisation :
 *   node backend/scripts/generate-jwt-secret.mjs
 *
 * Pourquoi 32 octets ? HS256 (algo par défaut de jsonwebtoken) utilise
 * HMAC-SHA256, dont la clé de sortie fait 32 octets. Prendre plus long
 * n'ajoute rien à la sécurité (la bibliothèque hache les clés plus
 * longues au premier bloc) ; prendre moins divise la marge.
 *
 * Note : ne pas committer la sortie, ne pas la coller dans un Slack ou
 * un canal de chat. Elle entre DIRECTEMENT dans le .env du serveur de
 * production. La rotation documentée dans backend/README.md décrit la
 * procédure complète.
 */
import crypto from "node:crypto";

const secret = crypto.randomBytes(32).toString("hex");
process.stdout.write(secret + "\n");
