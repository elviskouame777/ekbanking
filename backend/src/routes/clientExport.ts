import type { FastifyInstance } from "fastify";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { requireClient } from "../lib/auth.js";
import { getSiteSetting } from "../lib/siteConfig.js";
import { banqueDuClient, nomDeMarque } from "../lib/banques.js";
import { notify } from "../lib/notifications.js";
import { composerExportClient } from "../lib/exportDonnees.js";
import { formatCustomerNumber } from "../lib/identifiers.js";

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * EXPORT DES DONNÉES DU TITULAIRE — portabilité RGPD (article 20)
 *
 * UNE SEULE ROUTE : GET /api/client/export. Elle rend un fichier JSON — format
 * « structuré, couramment utilisé et lisible par machine », ce qu'exige le
 * texte et ce qu'un PDF seul ne satisfait pas. Les PDF existants (relevé,
 * attestation d'IBAN, avis de virement) ne sont pas recopiés dedans : ils
 * restent téléchargeables séparément, et le fichier renvoie vers eux.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CE QUI FAIT DE CETTE ROUTE AUTRE CHOSE QU'UNE FUITE
 *
 * Un export est, par construction, le point du produit qui concentre le plus de
 * données en une seule réponse. Quatre garde-fous, tous repris du patron déjà
 * éprouvé de routes/documents.ts et de routes/clientDocuments.ts :
 *
 *  1. PROPRIÉTÉ NON NÉGOCIABLE. Le dossier exporté est TOUJOURS celui de
 *     request.auth.sub. Cette route n'accepte AUCUN identifiant — ni dans
 *     l'URL, ni dans la chaîne de requête, ni dans le corps. Il n'y a donc
 *     littéralement pas de surface d'IDOR à protéger, plutôt qu'une surface
 *     protégée par un `where` qu'un remaniement futur pourrait oublier (même
 *     raisonnement que la messagerie, schema.prisma → Conversation).
 *
 *  2. PLAFOND. Règle « export-donnees » dans lib/authRateLimit.ts : 3 par
 *     heure, portée « utilisateur », comptage « tout ». Le détail du choix est
 *     écrit là-bas ; en un mot, c'est le SUCCÈS qui exfiltre, donc c'est le
 *     succès qu'il faut compter.
 *
 *  3. JOURNALISATION ET NOTIFICATION, ÉMISES AVANT L'ENVOI DU FICHIER. Une fois
 *     le flux parti, plus rien ne garantit qu'un travail asynchrone restant
 *     s'exécute — c'est la raison écrite au-dessus de notify() dans
 *     routes/documents.ts, et elle vaut davantage encore ici : un jeton volé
 *     qui exporte devient VISIBLE de la victime, dans sa boîte de
 *     notifications, avant même que l'attaquant n'ait reçu le fichier.
 *
 *  4. LE FICHIER N'EST JAMAIS ÉCRIT SUR LE DISQUE. Il est composé en mémoire et
 *     envoyé. Surtout pas dans UPLOADS_DIR, servi en statique par server.ts —
 *     un export déposé là serait lisible par quiconque devine une URL.
 *     `Cache-Control: no-store` évite en outre qu'il traîne dans le cache d'un
 *     poste partagé.
 *
 * Le TRI de ce qui entre dans le fichier — secrets écartés, données de tiers
 * masquées — est fait par lib/exportDonnees.ts, dont l'en-tête porte la
 * justification complète. Cette route ne fait que garder la porte.
 * ═══════════════════════════════════════════════════════════════════════════
 */

/** Nom de fichier sûr : pas de séparateur, pas d'accent, pas de guillemet.
 *  Identique à routes/documents.ts — le nom est COMPOSÉ PAR LE SERVEUR. */
function nomFichier(base: string): string {
  return base.replace(/[^A-Za-z0-9._-]/g, "-");
}

/** Action d'audit. Nom stable : c'est la clé de relecture du journal. */
const ACTION_EXPORT = "CLIENT_DATA_EXPORTED";

export async function clientExportRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireClient);

  /**
   * ⚠️ CE QUI SE PASSE APRÈS UNE CLÔTURE — au présent, l'état CLOSED existe.
   *
   * Clôturer un COMPTE ne ferme pas l'espace : le titulaire reste ACTIVE et
   * cette route continue de lui rendre son dossier. C'est la fenêtre voulue par
   * routes/closure.ts, et la notification de clôture l'y renvoie nommément.
   *
   * Clôturer la RELATION, en revanche, met User.status à CLOSED : requireClient
   * répond alors 401, ici comme partout ailleurs, et c'est VOULU — l'espace est
   * fermé. Ce commentaire a longtemps annoncé le contraire (« cette route doit
   * rester ouverte au titulaire clos »), ce que le code ne faisait pas.
   * L'arbitrage est désormais tranché et écrit : on n'assouplit PAS
   * requireClient, qui gouverne aussi les virements, les cartes et la sécurité ;
   * c'est la BANQUE qui délivre le dossier d'un titulaire clos, par
   * GET /api/admin/users/:id/export (routes/documents.ts, sous requireAdmin et
   * journalisée). Le titulaire n'y perd rien, et le refus de connexion
   * (routes/auth.ts) dit vrai quand il l'invite à contacter son conseiller.
   *
   * `exposeHeadRoute: false` : Fastify dérive sinon une route HEAD de ce GET.
   * Elle ne transmet aucun corps mais compose tout de même le dossier entier,
   * dépose une ligne d'audit, envoie une notification et publie la taille du
   * fichier dans Content-Length. Le plafond la compte désormais
   * (lib/authRateLimit.ts), mais elle n'a aucune raison d'exister : un export se
   * télécharge, il ne se sonde pas. HEAD → 404.
   */
  app.get("/api/client/export", { exposeHeadRoute: false }, async (request, reply) => {
    const userId = request.auth!.sub;

    const [reglages, precedents] = await Promise.all([
      getSiteSetting(),
      /* Exports déjà faits par ce titulaire — relus dans le journal d'audit,
         donc sans colonne ni migration. Portés dans l'en-tête du fichier :
         celui qui découvre un export qu'il n'a pas demandé voit du même coup
         ceux qui l'ont précédé. */
      prisma.auditLog.findMany({
        where: {
          actorType: "SYSTEM",
          entityType: "User",
          entityId: userId,
          action: ACTION_EXPORT,
        },
        orderBy: { createdAt: "desc" },
        take: 10,
        select: { createdAt: true },
      }),
    ]);

    const banque = await banqueDuClient(userId);
    const donnees = await composerExportClient(userId, {
      nomBanque: banque
        ? nomDeMarque(banque).full
        : `${reglages.brandPrefix}${reglages.brandSuffix}`,
      contactEmail: banque ? null : (reglages.contactEmail ?? null),
      exportsPrecedents: precedents.map((p) => p.createdAt),
    });

    /* requireClient a déjà relu l'utilisateur : ce cas ne survient qu'entre les
       deux lectures. On refuse plutôt que de rendre un fichier vide. */
    if (!donnees) {
      return reply.code(401).send({ error: "Session expirée ou compte inactif" });
    }

    const corps = Buffer.from(JSON.stringify(donnees, null, 2), "utf8");

    const jour = new Date().toISOString().slice(0, 10);
    const numero = (formatCustomerNumber(donnees.titulaire.numeroClient) ?? "client").replace(
      /\s+/g,
      ""
    );
    const fichier = nomFichier(`export-donnees-${numero}-${jour}.json`);

    /* ── Traces, ÉMISES AVANT L'ENVOI (voir le point 3 de l'en-tête) ────────
       La journalisation est défensive comme partout ailleurs : elle ne doit
       jamais faire échouer l'exercice d'un droit. Mais elle est TENTÉE la
       première, parce que c'est elle qui rend un export volé constatable. */
    try {
      await prisma.auditLog.create({
        data: {
          actorType: "SYSTEM",
          action: ACTION_EXPORT,
          entityType: "User",
          entityId: userId,
          /* Ni le contenu ni un résumé nominatif : un journal d'audit n'est pas
             un second exemplaire du fichier. On garde de quoi reconnaître un
             export anormal — sa taille, d'où il a été demandé, avec quoi. */
          meta: {
            ip: request.ip,
            appareil: String(request.headers["user-agent"] ?? "").slice(0, 300),
            octets: corps.length,
          } as Prisma.InputJsonValue,
        },
      });
    } catch (err) {
      app.log.error({ err, userId }, "Journalisation de l'export de données impossible");
    }

    await notify(
      userId,
      "SECURITY",
      "Export de vos données personnelles",
      "Une copie de vos données personnelles vient d'être téléchargée depuis votre espace client. " +
        "Si vous n'êtes pas à l'origine de cette demande, changez votre mot de passe sans attendre — " +
        "cela déconnectera toutes les autres sessions — puis contactez votre conseiller.",
      "/app/profile.html"
    );

    return (
      reply
        .header("Content-Type", "application/json; charset=utf-8")
        .header(
          "Content-Disposition",
          `attachment; filename="${fichier}"; filename*=UTF-8''${encodeURIComponent(fichier)}`
        )
        .header("Content-Length", String(corps.length))
        .header("Cache-Control", "no-store")
        // Même durcissement que le téléchargement d'une pièce du dossier
        // (routes/clientDocuments.ts) : ce fichier ne s'exécute nulle part.
        .header("Content-Security-Policy", "default-src 'none'; sandbox")
        .header("X-Content-Type-Options", "nosniff")
        .send(corps)
    );
  });
}
