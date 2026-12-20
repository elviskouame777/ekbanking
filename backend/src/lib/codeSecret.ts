/**
 * SECRETS NUMÉRIQUES DEVINABLES — le contrôle partagé par le code PIN et par le
 * CODE DE CONNEXION à six chiffres.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * POURQUOI CE MODULE EXISTE
 *
 * Ce contrôle est né dans routes/security.ts, pour le code PIN de confirmation
 * des connexions par QR code. Le code de CONNEXION en a exactement le même
 * besoin, et pour une raison bien plus grave : six chiffres, c'est un million de
 * possibilités — un espace qui se parcourt entièrement — et l'immense majorité
 * des gens en choisissent une poignée. Sur les jeux de codes réels publiés,
 * « 123456 » et « 111111 » couvrent à eux seuls plusieurs pour cent des codes.
 *
 * Le recopier dans routes/auth.ts aurait produit DEUX listes qui divergent à la
 * première mise à jour : le PIN finirait plus exigeant que le code de connexion,
 * ou l'inverse, sans que personne ne s'en aperçoive. Il vit donc ici, et les
 * deux appelants l'importent.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CE QUI NE SORT JAMAIS D'ICI
 *
 * Aucune de ces fonctions n'écrit, ne journalise ni ne renvoie le code qu'on lui
 * soumet : elles rendent un booléen, rien d'autre. Le code lui-même n'est stocké
 * qu'en empreinte bcrypt, par l'appelant.
 */

import crypto from "node:crypto";

/**
 * Liste noire, tirée des jeux de codes réels publiés. Elle est VOLONTAIREMENT
 * courte : les motifs (suites, répétitions) sont couverts par les fonctions
 * ci-dessous, qui valent pour toutes les longueurs. Cette liste ne porte donc
 * que ce qu'aucune règle ne décrit — les codes « mnémotechniques » dessinés sur
 * le pavé numérique (159753, 147258…), qui n'ont rien de régulier en chiffres.
 */
export const CODES_INTERDITS = new Set([
  "000000",
  "111111",
  "222222",
  "333333",
  "444444",
  "555555",
  "666666",
  "777777",
  "888888",
  "999999",
  "012345",
  "123456",
  "234567",
  "345678",
  "456789",
  "567890",
  "654321",
  "543210",
  "987654",
  "876543",
  "765432",
  "098765",
  "121212",
  "123123",
  "112233",
  "123321",
  "101010",
  "010101",
  "111222",
  "222111",
  "696969",
  "159753",
  "147258",
  "258369",
  "135790",
  "142536",
  "159357",
  "666999",
  "123654",
  "112358",
]);

/** Suite strictement croissante ou décroissante (123456, 3456789, 9876543…). */
export function estUneSuite(code: string): boolean {
  let croissante = true;
  let decroissante = true;
  for (let i = 1; i < code.length; i += 1) {
    const precedent = Number(code[i - 1]);
    const actuel = Number(code[i]);
    if (actuel !== precedent + 1) croissante = false;
    if (actuel !== precedent - 1) decroissante = false;
  }
  return croissante || decroissante;
}

/** Un seul chiffre répété (000000, 4444444…). */
export function estRepetitif(code: string): boolean {
  return /^(\d)\1*$/.test(code);
}

/** Motif de 1, 2 ou 3 chiffres répété en boucle (121212, 123123, 112211…). */
export function estUnMotifRepete(code: string): boolean {
  for (const taille of [1, 2, 3]) {
    if (code.length % taille !== 0 || code.length / taille < 2) continue;
    const motif = code.slice(0, taille);
    if (code === motif.repeat(code.length / taille)) return true;
  }
  return false;
}

/** Les quatre contrôles de forme réunis. */
export function codeTropDevinable(code: string): boolean {
  return (
    CODES_INTERDITS.has(code) || estRepetitif(code) || estUneSuite(code) || estUnMotifRepete(code)
  );
}

/** Ancien nom, conservé pour routes/security.ts (code PIN). */
export const pinTropDevinable = codeTropDevinable;

/**
 * LE CODE EST-IL LA DATE DE NAISSANCE DU TITULAIRE ?
 *
 * C'est la donnée la plus évidemment devinable de toutes : elle figure sur la
 * pièce d'identité déposée au dossier, sur les réseaux sociaux, et un conseiller
 * la lit à voix haute au téléphone. Un code de connexion qui la reprend n'est
 * pas un secret.
 *
 * ⚠️ `birthDate` est NULLABLE en base : toute la clientèle antérieure au
 * formulaire d'ouverture actuel n'en a pas. La fonction rend alors `false` sans
 * broncher — sans quoi ces clients-là ne pourraient plus choisir AUCUN code, ce
 * qui les mettrait dehors, exactement ce que ce chantier interdit.
 *
 * La date est stockée à MIDI UTC (voir schema.prisma) : on la lit donc en UTC,
 * sinon un décalage horaire ferait basculer le jour et le contrôle porterait sur
 * la veille.
 *
 * Formes couvertes, celles qu'on choisit vraiment à six chiffres :
 * JJMMAA, AAMMJJ, MMJJAA (usage nord-américain), et les combinaisons avec
 * l'année sur quatre chiffres (AAAA + JJ, JJ + AAAA, MM + AAAA, AAAA + MM).
 */
export function codeEstUneDateDeNaissance(code: string, birthDate?: Date | null): boolean {
  if (!birthDate) return false;
  const t = birthDate.getTime();
  if (!Number.isFinite(t)) return false;

  const jj = String(birthDate.getUTCDate()).padStart(2, "0");
  const mm = String(birthDate.getUTCMonth() + 1).padStart(2, "0");
  const aaaa = String(birthDate.getUTCFullYear()).padStart(4, "0");
  const aa = aaaa.slice(-2);

  const formes = [
    jj + mm + aa,
    aa + mm + jj,
    mm + jj + aa,
    aaaa + jj,
    jj + aaaa,
    mm + aaaa,
    aaaa + mm,
  ];
  return formes.includes(code);
}

/**
 * LE CODE EST-IL TIRÉ DU NUMÉRO CLIENT ?
 *
 * Le numéro est l'autre moitié de la connexion, saisi sur l'écran d'à côté, noté
 * sur le même papier et dicté au téléphone par le conseiller. Un code qui en
 * recopie une tranche ne fait donc courir aucun risque supplémentaire à qui l'a
 * sous les yeux : il ferait des deux facteurs un seul.
 *
 * On refuse toute tranche contiguë de la longueur du code — pas seulement les
 * six derniers chiffres : les six PREMIERS sont tout aussi lisibles.
 */
export function codeEstDansLeNumeroClient(code: string, numeroClient?: string | null): boolean {
  if (!numeroClient) return false;
  const chiffres = numeroClient.replace(/\D+/g, "");
  if (chiffres.length < code.length) return false;
  return chiffres.includes(code);
}

/* ═══════════════════════════════════════════════════════════════════════════
   CODE DE CONNEXION PROVISOIRE — ENGENDRÉ ICI, JAMAIS CHOISI PAR LE CONSEILLER

   ─────────────────────────────────────────────────────────────────────────────
   POURQUOI CETTE FONCTION VIT DANS lib/ ET NON DANS UNE ROUTE

   Elle a été écrite pour POST /api/admin/users/:id/security/login-code/set, le
   filet du back-office, et y vivait. Une SECONDE route en a désormais besoin :
   POST /api/admin/users/:id/approve (routes/admin.ts), qui doit poser une porte
   au dossier qu'elle rend ACTIVE — sans quoi l'approbation, le geste le plus
   routinier du back-office, fabrique un titulaire enfermé (voir l'encadré au-
   dessus de cette route). La recopier aurait produit deux tirages qui divergent
   à la première mise à jour : l'un finirait par accepter un code que l'écran du
   titulaire refuse, exactement le défaut que ce module a été créé pour fermer.

   ─────────────────────────────────────────────────────────────────────────────
   CE QU'ELLE TIRE, ET POURQUOI SOUS CETTE FORME

   L'ALPHABET N'EST PAS DICTABLE, IL EST IMPOSÉ. Six chiffres, parce que c'est
   exactement ce que le clavier mélangé de l'écran de connexion sait composer :
   dix touches, six pastilles. Un code plus long ou porteur d'une lettre serait
   INSAISISSABLE par le titulaire — la procédure de secours produirait alors
   l'enfermement qu'elle soigne. La dictée reste tenable : dix chiffres se
   confondent moins à l'oreille que trente et une lettres, et le titulaire lit le
   résultat sur son propre écran, pastille par pastille.

   `crypto.randomInt` sur l'intervalle ENTIER [0, 1 000 000[, puis padStart :
   tirer six chiffres l'un après l'autre donnerait la même loi, mais écrire
   `randomInt(0, 1_000_000)` rend visible ce que ce secret vaut réellement — un
   million de possibilités, ni plus ni moins. C'est peu ; c'est le plafond de
   tentatives par numéro (lib/authRateLimit.ts) et non la longueur qui borne le
   parcours de cet espace, et c'est écrit là-bas.

   ⚠️ LES MÊMES CONTRÔLES DE TRIVIALITÉ QUE LE CLIENT, ET C'EST OBLIGATOIRE.
   Le tirage est uniforme : il peut donc rendre « 123456 », « 111111 », la date
   de naissance du titulaire ou une tranche de son numéro client. Ces codes-là
   sont refusés à un titulaire qui les choisit (routes/auth.ts) ; les poser dans
   son dos serait offrir à la banque le droit de faire ce qu'elle interdit à son
   client — et le laisser avec le code que quiconque essaie en premier. On RETIRE
   donc, et on retire jusqu'à obtenir un code acceptable.

   La boucle est BORNÉE : quelques centaines de valeurs sont exclues sur un
   million, un second tour est déjà improbable. La borne existe pour qu'aucune
   requête ne puisse tourner indéfiniment si les règles ci-dessus devenaient un
   jour beaucoup plus larges — auquel cas la fonction rend `null` et l'appelant
   échoue franchement plutôt que de bloquer un fil.

   DEUX CONTRÔLES DE routes/auth.ts NE SONT PAS REPRIS ICI, et c'est un choix :
   « ce code est-il le mot de passe ? » et « ce code est-il le code PIN ? ». Ils
   visent la RÉUTILISATION par un humain — le titulaire qui recycle un secret
   qu'il connaît déjà —, et cette réutilisation ne peut pas se produire quand le
   serveur tire au sort. Il resterait la COÏNCIDENCE : une chance sur un million,
   pour un bcrypt (coût 12, ~un quart de seconde) payé à chaque dépannage, et
   pour une conséquence bénigne. Le mot de passe, en outre, ne sortirait de la
   base que pour ce contrôle : `passwordHash` est volontairement absent des
   projections des appelants, et il doit le rester.

   ⚠️ LE NUMÉRO CLIENT PASSÉ ICI DOIT ÊTRE CELUI QUE LE DOSSIER PORTERA, pas
   forcément celui qu'il porte en base à l'instant de l'appel : l'approbation en
   ATTRIBUE un aux dossiers qui n'en ont pas, et c'est contre ce numéro-là qu'il
   faut vérifier — sinon on pose un code contenu dans un numéro qu'on s'apprête à
   écrire, et l'écran du titulaire le refuserait s'il tentait de le rechoisir.
   ═══════════════════════════════════════════════════════════════════════════ */

const MAX_TIRAGES_CODE = 200;

export function engendrerCodeProvisoire(titulaire: {
  birthDate: Date | null;
  customerNumber: string | null;
}): string | null {
  for (let i = 0; i < MAX_TIRAGES_CODE; i += 1) {
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    if (codeTropDevinable(code)) continue;
    if (codeEstUneDateDeNaissance(code, titulaire.birthDate)) continue;
    if (codeEstDansLeNumeroClient(code, titulaire.customerNumber)) continue;
    return code;
  }
  return null;
}
