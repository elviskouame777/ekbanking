import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requireClient, requireAdmin } from "../lib/auth.js";
import { scopeWhereUser } from "../lib/scopeUtilisateurs.js";
import { logAdminAction } from "../lib/audit.js";
import { notify } from "../lib/notifications.js";
import {
  storePrivateDocument,
  readPrivateDocument,
  deletePrivateDocument,
  nomDeTelechargement,
  normaliserNomDepose,
  PrivateFileError,
  MAX_DOCUMENT_BYTES,
} from "../lib/privateFiles.js";

/**
 * DOSSIER CLIENT — les pièces justificatives du titulaire.
 *
 * Le client dépose sa carte d'identité, son justificatif de domicile, etc. ;
 * il les revoit et les remplace ; un administrateur les consulte et les valide.
 *
 * ⚠️ CE FICHIER MANIPULE LES DONNÉES LES PLUS SENSIBLES DE L'APPLICATION.
 * Une carte d'identité ne se change pas comme un mot de passe : une fuite est
 * définitive. Quatre règles gouvernent tout ce qui suit, aucune n'est
 * négociable :
 *
 *  1. LE FICHIER NE SORT JAMAIS DU DOSSIER PRIVÉ. storePrivateDocument écrit
 *     dans PRIVATE_DIR (lib/storage.ts), qui n'est enregistré dans AUCUN
 *     fastifyStatic. Aucune URL publique n'est jamais fabriquée.
 *  2. LA PROPRIÉTÉ SE VÉRIFIE PAR LE COUPLE (id de la pièce, porteur du jeton).
 *     Côté client, TOUTES les lectures passent par un where qui contient
 *     `userId: request.auth!.sub` — jamais par un identifiant de pièce seul.
 *     Une pièce d'autrui est indiscernable d'une pièce inexistante : 404.
 *  3. `storedName` N'EST JAMAIS RENVOYÉ. Les projections vueClient() et
 *     vueAdmin() l'omettent explicitement ; ajouter un champ à l'une d'elles
 *     demande de vérifier qu'on ne le laisse pas passer.
 *  4. LA CONSULTATION PAR UN ADMINISTRATEUR EST TRACÉE. Ouvrir la pièce
 *     d'identité d'un client est un acte, pas une évidence : il est journalisé
 *     comme l'est déjà le téléchargement d'un justificatif de virement.
 */

/* ─────────────────────────────────────────────────────────────
   CATALOGUE DES TYPES DE PIÈCES

   Vit ICI et nulle part ailleurs : il est servi aux deux frontends par
   GET /api/client/documents et GET /api/admin/users/:id/documents, qui
   renvoient tous deux `types`. Sans cela, les libellés seraient recopiés dans
   client-app ET dans admin-panel, et le jour où un type est ajouté l'un des
   deux écrans afficherait un code technique brut.

   `kind` est une colonne String (et non un enum Postgres) : ajouter une entrée
   ci-dessous suffit, aucune migration n'est nécessaire.
   ───────────────────────────────────────────────────────────── */

export interface TypePiece {
  code: string;
  libelle: string;
  /** Ce que la banque attend exactement — affiché sous le champ de dépôt. */
  precision: string;
  /** Pièce attendue de tout titulaire (le dossier est incomplet sans elle). */
  requis: boolean;
}

export const TYPES_PIECES: TypePiece[] = [
  {
    code: "ID_CARD",
    libelle: "Carte nationale d'identité",
    precision:
      "Recto et verso dans un même fichier, en cours de validité. À défaut, fournissez un passeport ou un titre de séjour.",
    requis: true,
  },
  {
    code: "PASSPORT",
    libelle: "Passeport",
    precision: "Page portant la photographie et l'état civil, en cours de validité.",
    requis: false,
  },
  {
    code: "RESIDENCE_PERMIT",
    libelle: "Titre de séjour",
    precision:
      "Recto et verso, en cours de validité. Pour les titulaires non ressortissants du pays de résidence.",
    requis: false,
  },
  {
    code: "PROOF_OF_ADDRESS",
    libelle: "Justificatif de domicile",
    precision:
      "Facture d'électricité, d'eau, de téléphone fixe ou quittance de loyer de moins de trois mois, à votre nom et à votre adresse.",
    requis: true,
  },
  {
    code: "INCOME_PROOF",
    libelle: "Justificatif de revenus",
    precision:
      "Trois derniers bulletins de salaire, ou attestation de revenus si vous êtes non salarié.",
    requis: false,
  },
  {
    code: "TAX_NOTICE",
    libelle: "Avis d'imposition",
    precision: "Dernier avis d'imposition ou de non-imposition complet.",
    requis: false,
  },
  {
    code: "EXTERNAL_BANK_DETAILS",
    libelle: "Relevé d'identité bancaire externe",
    precision:
      "RIB d'un compte ouvert à votre nom dans un autre établissement, si un virement externe l'exige.",
    requis: false,
  },
  {
    code: "OTHER",
    libelle: "Autre pièce",
    precision:
      "Toute pièce demandée par votre conseiller et qui n'entre dans aucune des catégories ci-dessus.",
    requis: false,
  },
];

const CODES_PIECES = TYPES_PIECES.map((t) => t.code);

function libellePiece(code: string): string {
  return TYPES_PIECES.find((t) => t.code === code)?.libelle ?? code;
}

const idSchema = z.string().uuid();

/** Statuts d'examen. Miroir exact du commentaire de ClientDocument.status. */
const STATUT_ATTENTE = "PENDING";
const STATUT_VALIDE = "APPROVED";
const STATUT_REFUSE = "REJECTED";

/* ─────────────────────────────────────────────────────────────
   PROJECTIONS

   AUCUNE ne contient storedName : le nom sur le disque ne quitte jamais le
   serveur. Une pièce ne s'obtient que par sa route de téléchargement, qui
   revérifie l'identité du demandeur.
   ───────────────────────────────────────────────────────────── */

type LignePiece = {
  id: string;
  kind: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  status: string;
  uploadedAt: Date;
  reviewedAt: Date | null;
  reviewNote: string | null;
  expiresAt: Date | null;
};

/** Ce que le TITULAIRE voit de sa propre pièce. */
function vueClient(d: LignePiece) {
  return {
    id: d.id,
    kind: d.kind,
    libelle: libellePiece(d.kind),
    originalName: d.originalName,
    mimeType: d.mimeType,
    sizeBytes: d.sizeBytes,
    status: d.status,
    uploadedAt: d.uploadedAt,
    reviewedAt: d.reviewedAt,
    // Le motif de refus est destiné au client : sans lui, il redéposerait la
    // même pièce sans savoir ce qui cloche.
    reviewNote: d.reviewNote,
    expiresAt: d.expiresAt,
  };
}

/** En-têtes de téléchargement d'une pièce. JAMAIS rendue en ligne.
 *
 * ⚠️ LE NOM RENDU EST COMPOSÉ PAR LE SERVEUR, PAS PAR LE DÉPOSANT.
 * `originalName` reste en base et s'affiche à l'écran — il dit au conseiller
 * sous quel nom le client a envoyé sa pièce —, mais il ne devient JAMAIS le
 * nom du fichier écrit sur le poste de qui télécharge. Le nom et l'extension
 * sont deux chaînes que le client choisit librement : « attestation.hta »
 * annoncée « image/png » était acceptée, puis déposée telle quelle dans le
 * dossier « Téléchargements » d'un employé, sur un bouton libellé « Ouvrir la
 * pièce ». Les en-têtes `attachment`, `nosniff` et `sandbox` n'y pouvaient
 * rien : ils gouvernent une navigation, pas un fetch() suivi d'un a.download.
 * Le nom vient donc du LIBELLÉ de la pièce et de l'extension RÉELLE, celle que
 * les octets ont prouvée au dépôt (lib/privateFiles.ts).
 */
function envoyerPiece(
  reply: FastifyReply,
  piece: { kind: string; mimeType: string },
  buffer: Buffer
) {
  const nom = nomDeTelechargement(libellePiece(piece.kind), piece.mimeType);
  reply.header("Content-Type", piece.mimeType || "application/octet-stream");
  // Le nom composé est déjà en ASCII sans guillemet (slug + extension) : les
  // deux formes du paramètre disent donc strictement la même chose.
  reply.header(
    "Content-Disposition",
    `attachment; filename="${nom}"; filename*=UTF-8''${encodeURIComponent(nom)}`
  );
  reply.header("Content-Security-Policy", "default-src 'none'; sandbox");
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("Content-Length", String(buffer.length));
  reply.header("Cache-Control", "no-store");
  return reply.send(buffer);
}

/* ═════════════════════════════════════════════════════════════
   ROUTES CLIENT
   ═════════════════════════════════════════════════════════════ */

async function clientDocumentRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireClient);

  /** Le dossier du titulaire : le catalogue attendu et ce qu'il a déjà déposé. */
  app.get("/api/client/documents", async (request) => {
    const pieces = await prisma.clientDocument.findMany({
      where: { userId: request.auth!.sub },
      orderBy: { uploadedAt: "desc" },
      // select EXPLICITE : storedName n'a aucune raison de traverser le réseau.
      select: {
        id: true,
        kind: true,
        originalName: true,
        mimeType: true,
        sizeBytes: true,
        status: true,
        uploadedAt: true,
        reviewedAt: true,
        reviewNote: true,
        expiresAt: true,
      },
    });

    const parType = new Map(pieces.map((p) => [p.kind, p]));
    const manquantes = TYPES_PIECES.filter((t) => t.requis && !parType.has(t.code)).map(
      (t) => t.libelle
    );

    return {
      types: TYPES_PIECES,
      documents: pieces.map(vueClient),
      /** Le dossier est complet quand toutes les pièces requises sont VALIDÉES. */
      complet:
        manquantes.length === 0 &&
        TYPES_PIECES.filter((t) => t.requis).every(
          (t) => parType.get(t.code)?.status === STATUT_VALIDE
        ),
      manquantes,
      maxBytes: MAX_DOCUMENT_BYTES,
    };
  });

  /**
   * Dépôt (ou remplacement) d'une pièce.
   *
   * Une seule pièce par type : la contrainte @@unique([userId, kind]) du schéma
   * l'impose en base, et l'ancien fichier quitte le disque AVANT l'écriture —
   * même ordre que le justificatif de virement (routes/transfers.ts), pour ne
   * jamais laisser d'orphelin dans PRIVATE_DIR.
   */
  app.post("/api/client/documents/:kind", async (request, reply) => {
    const { kind } = request.params as { kind: string };
    if (!CODES_PIECES.includes(kind)) {
      return reply.code(400).send({ error: "Type de pièce inconnu." });
    }
    if (!request.isMultipart()) {
      return reply.code(400).send({ error: "Envoi multipart attendu (champ « file »)." });
    }

    /* La limite globale du serveur est à 4 Mo (server.ts) : on la relève
       explicitement à 5 Mo pour les pièces, ET on vérifie la troncature —
       sans ce second contrôle, un fichier de 4,5 Mo serait enregistré AMPUTÉ,
       sans la moindre erreur, et le conseiller ouvrirait une image illisible. */
    const file = await request.file({ limits: { fileSize: MAX_DOCUMENT_BYTES } }).catch(() => null);
    if (!file) return reply.code(400).send({ error: "Aucun fichier reçu." });

    let buffer: Buffer;
    try {
      buffer = await file.toBuffer();
    } catch {
      return reply
        .code(413)
        .send({ error: `Fichier trop volumineux (max ${MAX_DOCUMENT_BYTES / 1024 / 1024} Mo).` });
    }
    if (file.file.truncated) {
      return reply
        .code(413)
        .send({ error: `Fichier trop volumineux (max ${MAX_DOCUMENT_BYTES / 1024 / 1024} Mo).` });
    }

    /* Le type est DÉDUIT DES OCTETS, jamais du `Content-Type` annoncé dans la
       partie multipart : celui-ci est une chaîne que le déposant écrit à sa
       guise, et un exécutable Windows annoncé « image/png » passait autrefois
       sans qu'on lise un seul octet du fichier. `stored.mimeType` est celui que
       le contenu prouve — c'est LUI qu'on enregistre. */
    let stored: Awaited<ReturnType<typeof storePrivateDocument>>;
    try {
      stored = await storePrivateDocument(buffer);
    } catch (err) {
      if (err instanceof PrivateFileError) return reply.code(400).send({ error: err.message });
      throw err;
    }

    const userId = request.auth!.sub;
    const ancienne = await prisma.clientDocument.findUnique({
      where: { userId_kind: { userId, kind } },
      select: { storedName: true },
    });

    const donnees = {
      storedName: stored.storedName,
      /* Nom donné par le client : CONSERVÉ POUR L'AFFICHER, jamais pour nommer
         un fichier. Il aide le conseiller à faire le lien avec ce que le client
         dit avoir envoyé ; envoyerPiece() compose le nom réel de son côté.

         ⚠️ NORMALISÉ AVANT D'ÊTRE ÉCRIT (normaliserNomDepose, lib/privateFiles).
         Ce nom s'affiche dans le back-office, à l'endroit précis où le
         conseiller décide d'OUVRIR la pièce : un U+202E posé par le déposant y
         faisait LIRE « justificatif.png » un fichier nommé « …gnp.exe ». Le
         filtre est celui de la messagerie — un seul contrôle pour un seul
         risque, sur les trois chemins de dépôt. */
      originalName: normaliserNomDepose(file.filename).slice(0, 200) || "piece-justificative",
      // Type prouvé par les octets, pas celui annoncé par le déposant.
      mimeType: stored.mimeType,
      sizeBytes: stored.sizeBytes,
      // Remplacer une pièce REMET l'examen à zéro : une pièce validée puis
      // remplacée par une autre image ne doit pas rester marquée « validée ».
      status: STATUT_ATTENTE,
      uploadedAt: new Date(),
      reviewedAt: null,
      reviewedById: null,
      reviewNote: null,
      expiresAt: null,
    };

    const piece = await prisma.clientDocument.upsert({
      where: { userId_kind: { userId, kind } },
      create: { userId, kind, ...donnees },
      update: donnees,
      select: {
        id: true,
        kind: true,
        originalName: true,
        mimeType: true,
        sizeBytes: true,
        status: true,
        uploadedAt: true,
        reviewedAt: true,
        reviewNote: true,
        expiresAt: true,
      },
    });

    // L'ancien fichier quitte le disque APRÈS l'écriture : si l'upsert avait
    // échoué, la ligne pointerait encore sur lui et on l'aurait détruit pour
    // rien. L'échec de cette suppression laisse un orphelin, jamais une ligne
    // qui pointe dans le vide — c'est le sens le moins grave des deux.
    if (ancienne?.storedName && ancienne.storedName !== stored.storedName) {
      await deletePrivateDocument(ancienne.storedName);
    }

    return reply.code(201).send({
      message: `${libellePiece(kind)} déposée. Elle sera examinée par un conseiller.`,
      document: vueClient(piece),
    });
  });

  /**
   * Le titulaire relit SA propre pièce.
   * where inclut userId : la pièce d'un autre client donne 404, exactement
   * comme une pièce inexistante.
   */
  app.get("/api/client/documents/:id/file", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Pièce introuvable" });
    }

    const piece = await prisma.clientDocument.findFirst({
      where: { id, userId: request.auth!.sub },
      select: { storedName: true, kind: true, mimeType: true },
    });
    if (!piece) return reply.code(404).send({ error: "Pièce introuvable" });

    try {
      const buffer = await readPrivateDocument(piece.storedName);
      return envoyerPiece(reply, piece, buffer);
    } catch {
      // Le chemin sur le disque n'est JAMAIS divulgué, même dans une erreur.
      return reply.code(404).send({ error: "Pièce introuvable sur le serveur." });
    }
  });

  /**
   * Retrait d'une pièce par le titulaire.
   *
   * REFUSÉ sur une pièce déjà VALIDÉE : elle fait alors partie du dossier
   * réglementaire que la banque a constitué, et le titulaire ne peut pas
   * l'effacer seul. Il peut en revanche la REMPLACER (POST ci-dessus), ce qui
   * remet l'examen à zéro et laisse la banque juge — c'est la voie normale
   * quand une carte d'identité arrive à expiration.
   */
  app.delete("/api/client/documents/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Pièce introuvable" });
    }

    const piece = await prisma.clientDocument.findFirst({
      where: { id, userId: request.auth!.sub },
      select: { id: true, kind: true, status: true, storedName: true },
    });
    if (!piece) return reply.code(404).send({ error: "Pièce introuvable" });

    if (piece.status === STATUT_VALIDE) {
      return reply.code(409).send({
        error:
          "Cette pièce a été validée par votre conseiller : elle fait partie de votre dossier et ne peut plus " +
          "être retirée. Vous pouvez en revanche déposer une version à jour, qui la remplacera.",
      });
    }

    await prisma.clientDocument.delete({ where: { id: piece.id } });
    await deletePrivateDocument(piece.storedName);

    return reply.send({ message: `${libellePiece(piece.kind)} retirée de votre dossier.` });
  });
}

/* ═════════════════════════════════════════════════════════════
   ROUTES ADMIN
   ═════════════════════════════════════════════════════════════ */

const examenSchema = z
  .object({
    decision: z.enum(["APPROVE", "REJECT"]),
    note: z.string().trim().max(280).optional(),
    /** Fin de validité de la pièce, au format AAAA-MM-JJ. */
    expiresAt: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Date attendue au format AAAA-MM-JJ")
      .optional(),
  })
  .refine((v) => v.decision !== "REJECT" || !!v.note, {
    // Un refus sans motif renvoie le client à un dossier bloqué sans qu'il
    // sache quoi corriger : il redéposerait la même pièce indéfiniment.
    message: "Un motif écrit est obligatoire pour refuser une pièce.",
    path: ["note"],
  });

/**
 * Suppression d'une pièce par la banque : MOTIF ÉCRIT OBLIGATOIRE.
 *
 * Même exigence qu'un refus, et pour la même raison : c'est un acte, et un acte
 * sans motif ne se relit pas six mois plus tard. Ici le motif ne va pas au
 * client — la pièce a disparu, il n'y a plus rien à corriger — il va au
 * JOURNAL, qui est la seule trace qui restera de l'effacement.
 */
const suppressionSchema = z.object({
  motif: z
    .string()
    .trim()
    .min(5, "Un motif écrit est obligatoire pour supprimer une pièce du dossier.")
    .max(280),
});

async function adminDocumentRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);

  /** Le dossier d'un client, vu du back-office. */
  app.get("/api/admin/users/:id/documents", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Client introuvable" });
    }

    const user = await prisma.user.findUnique({
      where: { id },
      select: { id: true, firstName: true, lastName: true },
    });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });

    const pieces = await prisma.clientDocument.findMany({
      where: { userId: id },
      orderBy: { uploadedAt: "desc" },
      // storedName reste au serveur, y compris pour un administrateur : il
      // n'en a aucun usage, et une capture d'écran du back-office ne doit pas
      // livrer un nom de fichier du dossier privé.
      select: {
        id: true,
        kind: true,
        originalName: true,
        mimeType: true,
        sizeBytes: true,
        status: true,
        uploadedAt: true,
        reviewedAt: true,
        reviewNote: true,
        expiresAt: true,
        reviewedBy: { select: { name: true } },
      },
    });

    return {
      types: TYPES_PIECES,
      documents: pieces.map((p) => ({
        ...vueClient(p),
        examinePar: p.reviewedBy?.name ?? null,
      })),
      manquantes: TYPES_PIECES.filter(
        (t) => t.requis && !pieces.some((p) => p.kind === t.code)
      ).map((t) => t.libelle),
    };
  });

  /** File d'attente : toutes les pièces qui attendent un examen. */
  app.get("/api/admin/client-documents", async (request) => {
    const { status } = request.query as { status?: string };
    const perimetre = await scopeWhereUser(request);
    const pieces = await prisma.clientDocument.findMany({
      where: { status: status || STATUT_ATTENTE, user: perimetre },
      orderBy: { uploadedAt: "asc" },
      take: 300,
      select: {
        id: true,
        kind: true,
        originalName: true,
        mimeType: true,
        sizeBytes: true,
        status: true,
        uploadedAt: true,
        reviewedAt: true,
        reviewNote: true,
        expiresAt: true,
        userId: true,
        user: { select: { firstName: true, lastName: true, customerNumber: true } },
      },
    });
    return pieces.map((p) => ({
      ...vueClient(p),
      userId: p.userId,
      client: `${p.user.firstName} ${p.user.lastName}`,
      customerNumber: p.user.customerNumber,
    }));
  });

  /**
   * Consultation d'une pièce par un administrateur — TRACÉE.
   *
   * Ouvrir la carte d'identité d'un client est un acte, pas une évidence : le
   * justificatif de virement est déjà journalisé de la même façon
   * (DOWNLOAD_TRANSFER_DOCUMENT). Sans cette trace, rien ne distinguerait un
   * examen légitime d'un employé qui feuillette les pièces d'identité de la
   * clientèle.
   */
  app.get("/api/admin/client-documents/:id/file", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Pièce introuvable" });
    }

    const piece = await prisma.clientDocument.findUnique({
      where: { id },
      select: { id: true, kind: true, userId: true, storedName: true, mimeType: true },
    });
    if (!piece) return reply.code(404).send({ error: "Pièce introuvable" });

    let buffer: Buffer;
    try {
      buffer = await readPrivateDocument(piece.storedName);
    } catch {
      return reply.code(404).send({ error: "Pièce introuvable sur le serveur." });
    }

    // Journalisé AVANT l'envoi : une fois le flux binaire parti, plus rien ne
    // garantit qu'un travail asynchrone restant s'exécute.
    await logAdminAction(
      request.auth!.sub,
      "DOWNLOAD_CLIENT_DOCUMENT",
      "ClientDocument",
      piece.id,
      {
        type: piece.kind,
        client: piece.userId,
      }
    );

    return envoyerPiece(reply, piece, buffer);
  });

  /** Validation ou refus d'une pièce, avec motif écrit obligatoire au refus. */
  app.post("/api/admin/client-documents/:id/review", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Pièce introuvable" });
    }

    const parsed = examenSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }

    const piece = await prisma.clientDocument.findUnique({
      where: { id },
      select: { id: true, kind: true, userId: true, status: true },
    });
    if (!piece) return reply.code(404).send({ error: "Pièce introuvable" });

    const valide = parsed.data.decision === "APPROVE";
    const statut = valide ? STATUT_VALIDE : STATUT_REFUSE;

    /* Garde et écriture dans le MÊME ordre SQL : deux administrateurs qui
       examinent la même pièce en même temps ne peuvent pas écrire deux
       décisions contradictoires. Le second ne trouve plus le statut qu'il a lu.
       Le remplacement de la pièce par le client (qui repose status=PENDING)
       fait échouer la revendication de la même façon — on ne validera jamais
       une pièce qui n'est plus celle qu'on a regardée. */
    const revendication = await prisma.clientDocument.updateMany({
      where: { id, status: piece.status },
      data: {
        status: statut,
        reviewedAt: new Date(),
        reviewedById: request.auth!.sub,
        reviewNote: parsed.data.note ?? null,
        expiresAt: parsed.data.expiresAt
          ? // Midi UTC, comme User.birthDate : un décalage horaire ne doit
            // jamais faire basculer la date d'expiration d'un jour à l'autre.
            new Date(`${parsed.data.expiresAt}T12:00:00.000Z`)
          : null,
      },
    });
    if (revendication.count === 0) {
      return reply.code(409).send({
        error:
          "Cette pièce a changé d'état entre-temps (autre examen, ou nouveau dépôt du client). " +
          "Rien n'a été modifié : rechargez le dossier.",
      });
    }

    await logAdminAction(
      request.auth!.sub,
      valide ? "APPROVE_CLIENT_DOCUMENT" : "REJECT_CLIENT_DOCUMENT",
      "ClientDocument",
      piece.id,
      {
        type: piece.kind,
        client: piece.userId,
        motif: parsed.data.note,
      }
    );

    // Le titulaire est prévenu dans son espace : sans cela, une pièce refusée
    // resterait un blocage muet — il croirait son dossier complet.
    await notify(
      piece.userId,
      "PROFILE_UPDATED",
      valide ? "Pièce validée" : "Pièce refusée",
      valide
        ? `Votre pièce « ${libellePiece(piece.kind)} » a été validée par votre conseiller.`
        : `Votre pièce « ${libellePiece(piece.kind)} » a été refusée. Motif : ${parsed.data.note}. ` +
            `Déposez une nouvelle version depuis votre dossier client.`,
      "/app/documents.html"
    );

    const majSelect = {
      id: true,
      kind: true,
      originalName: true,
      mimeType: true,
      sizeBytes: true,
      status: true,
      uploadedAt: true,
      reviewedAt: true,
      reviewNote: true,
      expiresAt: true,
    } as const;
    const maj = await prisma.clientDocument.findUniqueOrThrow({
      where: { id },
      select: majSelect,
    });

    return reply.send({
      message: valide
        ? "Pièce validée. Le client en a été informé."
        : "Pièce refusée. Le motif a été transmis au client.",
      document: vueClient(maj),
    });
  });

  /* ═══════════════════════════════════════════════════════════════════════
     EFFACEMENT D'UNE PIÈCE PAR LA BANQUE — LA CONTREPARTIE DU 409 CLIENT

     Le titulaire ne peut PAS retirer une pièce VALIDÉE (409 plus haut) : elle
     fait partie du dossier réglementaire que la banque a constitué. Ce refus
     est légitime, mais il laissait le dossier sans issue : une carte
     d'identité validée restait sur le serveur indéfiniment, et il n'existait
     AUCUN chemin applicatif pour honorer une demande d'effacement ni pour
     purger le dossier à la clôture d'un compte. Il aurait fallu intervenir en
     base et sur le disque à la main — c'est-à-dire sans la moindre trace.

     Cette route est ce chemin. Elle exige un MOTIF ÉCRIT, efface la LIGNE ET
     LE FICHIER, et journalise l'acte comme l'est déjà la simple consultation.
     Elle ne prévient pas le client : contrairement au refus, il n'a rien à
     corriger, et la demande vient le plus souvent de lui.

     ⚠️ L'ORDRE EST VOULU : la ligne d'abord, le fichier ensuite. Si la
     suppression du fichier échoue, il reste un orphelin sur le disque — ennui
     mineur, rattrapable. L'ordre inverse laisserait une ligne qui pointe dans
     le vide, c'est-à-dire une pièce que le back-office annonce et ne sait plus
     ouvrir. C'est le même arbitrage que le remplacement d'une pièce, plus haut.
     ═══════════════════════════════════════════════════════════════════════ */
  app.delete("/api/admin/client-documents/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Pièce introuvable" });
    }

    const parsed = suppressionSchema.safeParse(request.body);
    if (!parsed.success) {
      /* Une CHAÎNE, pas l'objet zod : le corps absent donne « Required », un
         mot anglais qu'aucun conseiller n'a à lire. La règle est la même que
         pour le refus — on dit ce qu'il faut faire, en français. */
      return reply.code(400).send({
        error:
          "Un motif écrit est obligatoire pour supprimer une pièce du dossier (5 caractères au moins).",
      });
    }

    const piece = await prisma.clientDocument.findUnique({
      where: { id },
      select: {
        id: true,
        kind: true,
        userId: true,
        status: true,
        storedName: true,
        originalName: true,
      },
    });
    if (!piece) return reply.code(404).send({ error: "Pièce introuvable" });

    // deleteMany et non delete : la pièce peut avoir disparu entre la lecture
    // et l'écriture (second administrateur). On ne veut pas d'une exception
    // Prisma pour un résultat déjà obtenu.
    const effacee = await prisma.clientDocument.deleteMany({ where: { id: piece.id } });
    if (effacee.count === 0) {
      return reply.code(409).send({
        error: "Cette pièce a déjà été supprimée entre-temps. Rechargez le dossier.",
      });
    }

    /* ⚠️ LA TRACE EST ÉCRITE ENTRE LA LIGNE ET LE FICHIER, ET C'EST RÉFLÉCHI.
       Avant la ligne, elle aurait consigné des suppressions qui n'ont pas eu
       lieu (le 409 ci-dessus). Après le fichier, un journal en panne aurait
       laissé une pièce d'identité détruite SANS AUCUNE TRACE. Ici, le pire cas
       est une ligne effacée dont le fichier survit : rattrapable, et il reste
       de quoi comprendre. Le contenu de la trace a été lu AVANT la suppression,
       il ne dépend donc plus de la base. */
    await logAdminAction(request.auth!.sub, "DELETE_CLIENT_DOCUMENT", "ClientDocument", piece.id, {
      type: piece.kind,
      client: piece.userId,
      statutAvant: piece.status,
      nomDepose: piece.originalName,
      motif: parsed.data.motif,
    });

    await deletePrivateDocument(piece.storedName);

    return reply.send({
      message: `${libellePiece(piece.kind)} supprimée du dossier. Le fichier a été effacé du serveur et l'acte est journalisé.`,
      id: piece.id,
    });
  });
}

export async function clientDocumentRoutesPlugin(app: FastifyInstance) {
  // Deux contextes encapsulés : chacun porte son propre garde d'authentification.
  // Même forme que routes/transfers.ts — un addHook posé à la racine
  // s'appliquerait aux DEUX groupes et laisserait un client atteindre les
  // routes d'administration.
  await app.register(clientDocumentRoutes);
  await app.register(adminDocumentRoutes);
}
