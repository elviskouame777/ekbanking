import { env } from "./env.js";

/**
 * Configuration du logger Pino pour OpenBanking.
 *
 * ─────────────────────────────────────────────────────────────────────
 * TROIS POINTS QUI COMPTENT ICI
 *
 * 1. FORMAT PAR ENVIRONNEMENT. En dev, pino-pretty rend des lignes
 *    lisibles à l'œil nu. En prod, JSON par ligne — c'est le seul
 *    format que ingère un collecteur (BetterStack, Logtail, Loki,
 *    CloudWatch…). Changer ce choix pour « pretty » en prod rend
 *    les logs INUTILISABLES par toute machine, y compris l'alerte
 *    automatique qui lit pour détecter les 5xx.
 *
 * 2. URL SANS QUERY STRING. La query d'un /verify?token=… porte un
 *    secret valide 24 h et REJOUABLE. Sans ce retrait, le token
 *    atterrissait dans les logs de Render en clair. Déjà corrigé
 *    dans server.ts via reqSansQuery — repris ici pour que toute
 *    future instance Fastify créée depuis le code (tests, worker)
 *    bénéficie de la même protection.
 *
 * 3. REDACTIONS. Pino rend accessibles les chemins dotés dans l'objet
 *    logué (`req.headers.authorization`, `req.headers.cookie`,
 *    `req.body.password`…). On les écrase par « [Redacted] ». C'est
 *    la défense en PROFONDEUR : même si une route oublie de masquer
 *    avant de passer un objet à log.info, les secrets ne sortent pas.
 *
 * ─────────────────────────────────────────────────────────────────────
 * NIVEAU DE LOG
 *
 * LOG_LEVEL depuis l'env (fatal | error | warn | info | debug | trace).
 * Défaut info — ni trop (debug noie), ni trop peu (warn perd les
 * accès réussis utiles au débogage post-mortem).
 */

/** Sérialiseur `req` qui coupe la query string et retient l'essentiel. */
export function reqSansQuery(req: {
  method?: string;
  url?: string;
  host?: string;
  ip?: string;
  socket?: { remoteAddress?: string; remotePort?: number };
  id?: string;
}) {
  return {
    method: req.method,
    url: (req.url ?? "").split("?")[0],
    host: req.host,
    remoteAddress: req.ip ?? req.socket?.remoteAddress,
    remotePort: req.socket?.remotePort,
    reqId: req.id,
  };
}

/**
 * Chemins dont la valeur doit être REMPLACÉE par « [Redacted] » dans
 * les logs. Pino accepte la syntaxe fast-redact (segment par point,
 * `*` pour wildcard d'index).
 *
 * Les motifs couvrent les emplacements OÙ les secrets voyagent dans
 * OpenBanking :
 *   - Bearer tokens : req.headers.authorization
 *   - Cookies de session : req.headers.cookie, res.headers.set-cookie
 *   - Sudo tokens : req.headers['x-admin-sudo']
 *   - CSRF : req.headers['x-csrf-token']
 *   - Corps de form : req.body.password, .mdp, .pin, .code, .otp
 *                     .motDePasse, .cvv, .pan, .cardNumber, .totpCode
 *                     .backupCode, .currentPassword, .newPassword
 *
 * Ajouter un motif ici dès qu'un nouveau champ secret apparaît dans
 * une route — c'est le filet de sécurité, l'encodage en API n'en est
 * pas un (une faute de frappe dans un log.info le met en clair).
 */
export const PINO_REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "req.headers['x-admin-sudo']",
  "req.headers['x-csrf-token']",
  "res.headers['set-cookie']",
  "req.body.password",
  "req.body.mdp",
  "req.body.motDePasse",
  "req.body.currentPassword",
  "req.body.newPassword",
  "req.body.pin",
  "req.body.code",
  "req.body.otp",
  "req.body.totpCode",
  "req.body.backupCode",
  "req.body.cvv",
  "req.body.pan",
  "req.body.cardNumber",
  /* Secrets stockés qu'un code mal écrit pourrait pousser dans un log
     via l'entité toute entière. Peu probable, mais sans coût. */
  "*.passwordHash",
  "*.totpSecretEncrypted",
  "*.totpBackupCodesHashed",
  "*.verificationTokenHash",
] as const;

/**
 * Options Pino factorisées pour Fastify. Pas de transport pretty en
 * prod — JSON par ligne, que les collecteurs savent lire.
 */
export function construireOptionsLogger() {
  const niveau = process.env.LOG_LEVEL ?? "info";

  const base = {
    level: niveau,
    serializers: { req: reqSansQuery },
    redact: {
      paths: [...PINO_REDACT_PATHS],
      censor: "[Redacted]",
    },
  };

  if (env.nodeEnv === "development") {
    return {
      ...base,
      transport: { target: "pino-pretty" },
    };
  }

  return base;
}
