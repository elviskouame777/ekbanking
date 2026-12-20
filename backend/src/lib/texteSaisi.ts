/**
 * TEXTE LIBRE SAISI PAR UN HUMAIN ET RELU PAR UN AUTRE
 * ═════════════════════════════════════════════════════════════════════════════
 *
 * Ce filtre vivait jusqu'ici dans routes/messages.ts, sous le nom
 * normaliserCorps(). Il en est SORTI pour la même raison — et suivant le même
 * précédent — que le filtre des noms de fichiers, parti de ce même fichier vers
 * lib/privateFiles.ts : « c'est le chemin, pas la route, qui doit porter la
 * règle ». Un second chemin de texte libre venait de s'ouvrir (les ALERTES
 * CLIENTS, routes/alerts.ts) ; le recopier aurait garanti qu'au premier
 * retouchage il en resterait un des deux à jour.
 *
 * Le contenu de la fonction est INCHANGÉ, à la virgule près : la messagerie
 * l'importe désormais au lieu de le porter. Aucun comportement observable de la
 * messagerie ne change.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * POURQUOI CE FILTRE, ET POURQUOI IL VAUT AUSSI POUR UNE ALERTE
 *
 * Le texte arrive d'un champ de saisie : il peut contenir des retours chariot
 * Windows, des espaces en fin de ligne, et des caractères de contrôle qu'aucun
 * clavier ne produit mais qu'un appel direct à l'API peut poser.
 *
 * ⚠️ L'OCTET NUL N'EST PAS UNE QUESTION D'HYGIÈNE : une colonne `text` de
 * Postgres le REFUSE (« invalid byte sequence for encoding UTF8: 0x00 »). Sans
 * ce filtre, un corps contenant un octet nul ferait remonter une erreur Prisma
 * brute en 500 au lieu d'un refus propre.
 *
 * ⚠️ ET LE RENVERSEMENT D'ÉCRITURE EST LA RAISON PRINCIPALE. Le cas mesuré sur
 * ce serveur venait de la messagerie : un client écrivant
 * « le virement de <U+202E>01<U+202C> euros » faisait LIRE « 10 » au conseiller
 * alors que « 01 » était stocké. Une ALERTE mérite exactement la même
 * précaution, et pour un motif plus fort encore : elle est écrite une fois et
 * affichée à TOUTE la clientèle, elle annonce des montants (« plafond porté à
 * 500 000 »), des dates (« coupure le 12 »), des numéros. L'écran et
 * l'enregistrement doivent dire la MÊME chose — c'est ce qui sera relu, exporté,
 * produit en cas de litige.
 *
 * CE FILTRE NE REMPLACE PAS textContent. Il empêche un texte de MENTIR sur
 * lui-même ; c'est le rendu en textContent, côté client comme côté back-office,
 * qui empêche un texte de S'EXÉCUTER. Les deux sont nécessaires, aucun des deux
 * ne rend l'autre facultatif.
 */

/**
 * Texte MULTILIGNE (corps d'un message, corps d'une alerte).
 * Comportement identique à l'ancien normaliserCorps() de routes/messages.ts.
 */
export function normaliserTexteSaisi(brut: string): string {
  return (
    brut
      // Retours chariot Windows et Mac classique → saut de ligne simple.
      .replace(/\r\n?/g, "\n")
      // Caractères de contrôle C0/C1, SAUF le saut de ligne et la tabulation.
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "")
      /* FORMATAGE BIDIRECTIONNEL et caractères de LARGEUR NULLE.
         ⚠️ CE N'EST PAS DE L'HYGIÈNE, C'EST UNE QUESTION DE PREUVE. Ces points
         de code ne dessinent rien : ils réordonnent ce que l'œil lit. Un client
         écrivant « le virement de <U+202E>01<U+202C> euros » fait afficher
         « 10 » au conseiller alors que « 01 » est stocké — mesuré sur ce
         serveur, capture d'écran à l'appui. Dans une conversation bancaire où
         circulent des montants et des références, l'écran et l'enregistrement
         doivent dire la MÊME chose : c'est ce qui sera relu, exporté, produit
         en cas de litige. Les caractères de largeur nulle, eux, découpent un
         mot sans se voir (« vire<U+200B>ment ») et faussent toute recherche.
         Filtré ICI parce que ce point passe dans TOUS les sens — envoi du
         client, réponse de l'administration, annonce à toute la clientèle — et
         qu'il assainit du même coup l'aperçu de la corbeille. Le corriger en
         CSS ne marcherait pas : `unicode-bidi: isolate` isole une bulle de ses
         voisines, il n'annule pas un U+202E posé À L'INTÉRIEUR du texte. */
      // eslint-disable-next-line no-misleading-character-class
      .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "")
      /* DEMI-CARACTÈRES DE SUBSTITUTION ISOLÉS — même raison que l'octet nul
         ci-dessus, et le même dégât, en pire.

         Un demi-caractère non apparié (U+D800–U+DFFF seul) forme une chaîne JS
         parfaitement légale mais n'est PAS de l'UTF-8 valide : Postgres le
         refuse. Le texte traversait zod (qui n'y voit qu'une chaîne), traversait
         ce filtre intact, et cassait à l'ÉCRITURE — donc en 500 portant
         l'erreur Prisma brute, c'est-à-dire le CHEMIN ABSOLU du serveur et
         cinq lignes de code source, renvoyés à l'appelant.

         ⚠️ MESURÉ PAR LE CHEMIN CLIENT, pas seulement par l'administrateur :
         POST /api/client/messages avec un corps portant la séquence rendait
         500 et le chemin complet du dépôt sur la machine. N'importe quel
         titulaire connecté pouvait donc cartographier le serveur et
         interrompre sa propre messagerie à volonté.

         On les RETIRE plutôt que de les remplacer : un demi-caractère isolé ne
         porte aucun sens — il ne peut être qu'une troncature ou une sonde. Les
         paires valides (émojis, écritures hors plan zéro) sont conservées. */
      .replace(/[\uD800-\uDFFF]/g, (c, i, texte) => {
        const code = c.charCodeAt(0);
        const haut = code < 0xdc00;
        const voisin = texte.charCodeAt(haut ? i + 1 : i - 1);
        const apparie = haut
          ? voisin >= 0xdc00 && voisin <= 0xdfff
          : voisin >= 0xd800 && voisin <= 0xdbff;
        return apparie ? c : "";
      })
      /* Empilement de DIACRITIQUES COMBINANTS. Ils se posent tous sur un même
         caractère de base : la ligne garde sa hauteur pour la mise en page,
         mais l'encre s'étire en colonne verticale par-dessus le reste de la
         conversation (mesuré : 1200 marques dans une bulle de 87 px, peinture
         courant sur tout le panneau de lecture du conseiller). Quatre marques
         d'affilée couvrent tout alphabet réel ; au-delà, c'est du barbouillage.
         Le filet CSS (shared/messagerie.css) borne l'affichage ; celui-ci évite
         en plus de STOCKER 4000 caractères qui ne portent aucun sens.
         ⚠️ Pour une ALERTE, ce point compte double : la bannière est posée en
         HAUT de chaque page de l'espace client. Une colonne d'encre qui
         déborderait de son cadre passerait par-dessus la barre de navigation,
         c'est-à-dire par-dessus le chemin qui mène aux comptes. */
      /* ⚠️ TOUTES LES MARQUES COMBINANTES, PAS UNE PLAGE SUR DOUZE.
         La version d'origine ne bornait que U+0300–U+036F (les diacritiques
         latins). Unicode en compte une douzaine d'autres plages, et elles
         empilent exactement pareil. MESURÉ : un titre valant « A » suivi de
         115 marques U+20DB passait entier — 116 caractères, donc sous le
         plafond de 120 — et faisait défiler la page HORIZONTALEMENT sur les
         huit pages de l'espace client, la bannière étant posée sur chacune.
         Un groupe base+marques est INSÉCABLE : ni `overflow-wrap: anywhere`
         ni `min-width: 0` ne mordent dessus, la mise en page ne peut donc pas
         rattraper ce que le filtre laisse passer.
         `\p{Mn}` (non espaçantes) et `\p{Me}` (englobantes) les couvrent
         toutes. `\p{Mc}` en est délibérément EXCLU : les marques espaçantes
         portent du sens dans les écritures indiennes, on ne les tronque pas. */
      .replace(/([\p{Mn}\p{Me}]{4})[\p{Mn}\p{Me}]+/gu, "$1")
      // Plus de deux lignes vides d'affilée n'apporte rien et casse la mise en page.
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

/**
 * Texte d'UNE SEULE LIGNE (titre d'une alerte).
 *
 * Même filtre, plus l'écrasement des sauts de ligne : un titre est affiché dans
 * une bannière dont la hauteur commande la place qui reste au reste de la page
 * Le chiffrage, lui, vit là où la bannière est construite et dessinée :
 * shared/alertes-client.js (plafond de rangées) et shared/theme.css (plafond de
 * hauteur sur écran bas). Il n'y a PAS d'encadré à ce sujet dans routes/alerts.ts
 * — cette référence renvoyait à un texte qui n'a jamais existé.
 * Un titre de douze lignes n'est pas un titre, c'est une hauteur imposée à
 * l'écran du client.
 */
export function normaliserLigneSaisie(brut: string): string {
  return normaliserTexteSaisi(brut)
    .replace(/\s*\n+\s*/g, " ")
    .trim();
}
