/**
 * RÉACTIVE UN CLIENT SUSPENDU — le retour que la suspension n'avait pas.
 *
 *   npx tsx prisma/reactiver-client.ts 6366762416 "Suspension par erreur, levée après vérification"
 *   npx tsx prisma/reactiver-client.ts rich.perrault@outlook.fr "Motif écrit"
 *   npx tsx prisma/reactiver-client.ts --lister      (montre les suspendus, n'écrit rien)
 *
 * POURQUOI CE SCRIPT EXISTE. POST /api/admin/users/:id/suspend ne va QUE dans un
 * sens : elle refuse tout client qui n'est pas ACTIVE. Et POST .../approve exige
 * PENDING. Aucune route ne remet donc un client SUSPENDED en ACTIVE — le
 * commentaire de routes/admin.ts le constate lui-même. Une suspension posée par
 * erreur enfermait le titulaire hors de son argent, sans issue applicative.
 *
 * ── CE QUE CE SCRIPT REFUSE, ET POURQUOI ──────────────────────────────────
 * Il ne touche QU'AUX comptes SUSPENDED.
 *   · CLOSED est un état TERMINAL, voulu comme tel : une relation clôturée ne
 *     se rouvre pas par un script, sinon la clôture — avec son motif écrit, ses
 *     contrôles de solde et sa trace — se contournerait d'une ligne.
 *   · PENDING relève de l'approbation, qui ouvre un compte et attribue un IBAN.
 *   · REJECTED relève d'une décision d'entrée en relation, pas d'un incident.
 * Dans ces trois cas il explique et s'arrête, plutôt que d'écrire un statut que
 * personne n'a décidé.
 *
 * Motif écrit OBLIGATOIRE, trace d'audit, et titulaire notifié : c'est le même
 * gabarit que les filets de sécurité du back-office. Rendre l'accès à quelqu'un
 * est un acte, pas une correction silencieuse.
 */
import { prisma } from "../src/lib/prisma.js";

const [cible, motif] = process.argv.slice(2);

async function lister() {
  const suspendus = await prisma.user.findMany({
    where: { status: "SUSPENDED" },
    select: { customerNumber: true, firstName: true, lastName: true, email: true },
    orderBy: { lastName: "asc" },
  });
  if (!suspendus.length) return console.log("Aucun client suspendu.");
  console.log(`${suspendus.length} client(s) suspendu(s) :`);
  for (const u of suspendus) {
    console.log(`  ${u.customerNumber ?? "(sans numéro)"}  ${u.firstName} ${u.lastName}  <${u.email}>`);
  }
}

async function main() {
  if (!cible || cible === "--lister") return lister();

  if (!motif || motif.trim().length < 5) {
    throw new Error(
      "Motif écrit obligatoire (5 caractères au moins).\n" +
        '  npx tsx prisma/reactiver-client.ts <numéro ou email> "pourquoi cette réactivation"'
    );
  }

  const clef = cible.trim();
  const user = await prisma.user.findFirst({
    where: clef.includes("@")
      ? { email: { equals: clef, mode: "insensitive" } }
      : { customerNumber: clef.replace(/\s+/g, "") },
    select: { id: true, firstName: true, lastName: true, email: true, customerNumber: true, status: true },
  });
  if (!user) throw new Error(`Aucun client pour « ${clef} ». Essayez --lister.`);

  if (user.status === "ACTIVE") {
    return console.log(`${user.firstName} ${user.lastName} est déjà actif. Rien à faire.`);
  }
  if (user.status !== "SUSPENDED") {
    throw new Error(
      `${user.firstName} ${user.lastName} est au statut ${user.status}, pas SUSPENDED.\n` +
        (user.status === "CLOSED"
          ? "  Une relation CLÔTURÉE est un état terminal : elle ne se rouvre pas par un script."
          : user.status === "PENDING"
            ? "  Ce dossier attend son approbation : passez par Admin → file d'attente."
            : "  Ce dossier a été refusé à l'entrée en relation : ce script ne le concerne pas.")
    );
  }

  /* Statut ET trace dans la MÊME transaction. Écrite après, une panne du
     journal laisserait un accès rendu sans que rien ne dise par qui ni
     pourquoi — c'est le défaut qui vient d'être corrigé sur la suppression
     d'un virement exécuté, et il n'y a pas de raison de le refaire ici. */
  await prisma.$transaction(async (tx) => {
    const claim = await tx.user.updateMany({
      where: { id: user.id, status: "SUSPENDED" },
      data: { status: "ACTIVE" },
    });
    if (claim.count === 0) {
      throw new Error("Le statut a changé entre-temps : rien n'a été modifié. Relancez.");
    }
    /* `actorType: SYSTEM` et non ADMIN, et c'est délibéré : aucun
       administrateur n'est authentifié dans un script. Emprunter l'identité du
       premier SUPERADMIN venu — la facilité — écrirait au journal qu'une
       personne a posé un acte qu'elle n'a pas posé. Un journal qui ment sur son
       auteur vaut moins que pas de journal du tout : on relit ces lignes des
       mois plus tard, précisément pour savoir QUI. */
    await tx.auditLog.create({
      data: {
        actorType: "SYSTEM",
        actorId: null,
        action: "REACTIVATE_USER",
        entityType: "User",
        entityId: user.id,
        meta: {
          motif: motif.trim(),
          statutAvant: "SUSPENDED",
          statutApres: "ACTIVE",
          client: `${user.firstName} ${user.lastName}`,
          numeroClient: user.customerNumber,
          origine: "script prisma/reactiver-client.ts, hors session administrateur",
        },
      },
    });
  });

  await prisma.notification.create({
    data: {
      userId: user.id,
      type: "SECURITY",
      title: "Votre accès a été rétabli",
      body:
        "Votre espace client est de nouveau accessible. Si vous n'êtes pas à l'origine de " +
        "cette demande, contactez votre conseiller sans tarder.",
      href: "/app/dashboard.html",
    },
  });

  const relu = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { status: true } });
  console.log(`\n${user.firstName} ${user.lastName} (${user.customerNumber})`);
  console.log(`  SUSPENDED → ${relu.status}`);
  console.log(`  motif    : ${motif.trim()}`);
  console.log(`  trace    : REACTIVATE_USER écrite au journal d'audit`);
  console.log(`  titulaire notifié dans son espace.`);
}

main()
  .catch((e) => {
    console.error("\n" + (e instanceof Error ? e.message : e));
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
