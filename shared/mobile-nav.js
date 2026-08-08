/* =============================================================================
   MENU MOBILE DE L'ESPACE CLIENT ET DE L'ADMINISTRATION
   -----------------------------------------------------------------------------
   Replie la barre de navigation derrière un bouton à trois traits sous 900 px,
   comme le fait déjà le site public. Un seul fichier pour les deux frontends :
   leur `.topbar` est identique, et deux copies finiraient par diverger.

   ─────────────────────────────────────────────────────────────────────────────
   RÈGLE CARDINALE : ON NE TOUCHE JAMAIS AU CONTENU DE #nav
   ─────────────────────────────────────────────────────────────────────────────
   renderNav() (client-app/app.js, admin-panel/app.js) construit les entrées en
   JavaScript et leur ACCROCHE DES COMPORTEMENTS :

     • #logout-link porte un addEventListener("click") posé à la main —
       la déconnexion n'est pas un href, c'est cet écouteur ;
     • #nav-bell-count est retrouvé par refreshNotificationBadge() à intervalle
       régulier pour afficher les notifications non lues ;
     • aria-current="page" marque le lien de la page courante.

   Recopier ou déplacer ces nœuds — cloneNode, innerHTML, appendChild vers un
   panneau reconstruit — DÉTRUIRAIT l'écouteur de déconnexion SANS AUCUNE
   ERREUR : le bouton resterait à l'écran, cliquable, et ne ferait plus rien.
   Le client croirait s'être déconnecté de sa banque alors que sa session reste
   ouverte. C'est pourquoi ce module se contente de REPLIER LE CONTENEUR par
   CSS. Il ne lit ni n'écrit un seul des enfants de #nav.

   ─────────────────────────────────────────────────────────────────────────────
   SENS DE LA MÉCANIQUE : le HTML livre la barre DÉPLIÉE, ce script la REPLIE.
   Script bloqué, en erreur ou jamais chargé = menu déplié, donc application
   navigable. Le CSS n'affiche le bouton qu'une fois `data-ek-nav-js` posé : pas
   de commande morte à l'écran. Ne jamais inverser ce sens.
   ============================================================================= */
(function () {
  "use strict";

  var PALIER = 900; // doit rester aligné sur le @media de theme.css §19

  /* --------------------------------------------------------------------------
     À QUELLES PAGES CE MODULE S'APPLIQUE-T-IL ?
     Sur 21 pages, 15 ont une vraie barre. Les pages d'authentification
     (connexion, inscription, vérification, approbation QR) n'ont pas de barre
     du tout : `.topbar` y est absente, on sort.
     Cas particulier à ne pas manquer — client-app/enroll-2fa.html a bien une
     `.topbar`, mais sa `.nav` N'A PAS d'identifiant et ne contient qu'un unique
     lien statique « Retour à la connexion » ; renderNav() n'y est jamais appelé.
     Cacher un lien unique derrière une commande serait un défaut, pas une
     amélioration. L'identifiant #nav est donc la condition : il ne existe que
     là où une vraie navigation est construite.
     -------------------------------------------------------------------------- */
  var barre = document.querySelector(".topbar");
  if (!barre) return;

  var menu = barre.querySelector("#nav");
  if (!menu) return;

  /* Idempotence : si le module était chargé deux fois, on ne pose pas un
     second bouton. */
  if (barre.querySelector(".ek-navburger")) return;

  /* --------------------------------------------------------------------------
     LE BOUTON. Inséré en PREMIER ENFANT de la barre : il se retrouve donc à
     GAUCHE de l'écran, avant la marque, à l'œil comme dans l'ordre de
     tabulation — la disposition demandée.
     Les deux pictogrammes sont posés ensemble ; c'est `aria-expanded`, seule
     source de vérité, qui décide lequel s'affiche (theme.css §19). Rien à
     synchroniser, donc aucune dérive possible entre l'œil et le lecteur
     d'écran.
     -------------------------------------------------------------------------- */
  var SVG = "http://www.w3.org/2000/svg";

  function pictogramme(classe, trace) {
    var svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("class", classe);
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    var path = document.createElementNS(SVG, "path");
    path.setAttribute("d", trace);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.8");
    path.setAttribute("stroke-linecap", "round");
    svg.appendChild(path);
    return svg;
  }

  var bouton = document.createElement("button");
  bouton.type = "button";
  bouton.className = "ek-navburger";
  bouton.id = "ek-navburger";
  bouton.setAttribute("aria-controls", "nav");
  bouton.appendChild(pictogramme("ek-navburger-open", "M4 7h16M4 12h16M4 17h16"));
  bouton.appendChild(pictogramme("ek-navburger-close", "M6 6l12 12M18 6 6 18"));
  barre.insertBefore(bouton, barre.firstChild);

  /* --------------------------------------------------------------------------
     ÉTAT. Un seul endroit l'écrit : l'attribut de la barre et celui du bouton
     ne peuvent pas se désynchroniser.
     -------------------------------------------------------------------------- */
  function poserEtat(ouvert) {
    barre.setAttribute("data-ek-nav", ouvert ? "open" : "closed");
    bouton.setAttribute("aria-expanded", ouvert ? "true" : "false");
    bouton.setAttribute("aria-label", ouvert ? "Fermer le menu" : "Ouvrir le menu");
  }
  function estOuvert() {
    return bouton.getAttribute("aria-expanded") === "true";
  }

  // Le script a pris la main : le CSS peut désormais afficher le bouton.
  barre.setAttribute("data-ek-nav-js", "1");
  poserEtat(false); // LE REPLI INITIAL

  function ouvrir() {
    poserEtat(true);
    /* Le focus entre dans le menu : au clavier on est déjà sur la première
       entrée, et non renvoyé au début du document. */
    var premier = menu.querySelector("a, button");
    if (premier && typeof premier.focus === "function") premier.focus();
  }

  /* `rendre` vaut true quand la fermeture vient de l'utilisateur (bouton,
     Échap) : le focus revient alors sur le bouton, jamais dans le vide.
     Le cas `dedans` est le piège classique : si le focus se trouve DANS le
     menu au moment où on le masque, il reste posé sur un élément sans boîte de
     rendu — l'anneau de focus disparaît et la tabulation suivante repart du
     début de la page. On le rapatrie donc systématiquement. */
  function fermer(rendre) {
    var dedans = menu.contains(document.activeElement);
    poserEtat(false);
    if ((rendre || dedans) && typeof bouton.focus === "function") bouton.focus();
  }

  /* Un vrai <button> : Entrée et Espace déclenchent « click » nativement.
     L'ouverture comme la fermeture fonctionnent au clavier sans une ligne de
     code supplémentaire. */
  bouton.addEventListener("click", function () {
    if (estOuvert()) fermer(true);
    else ouvrir();
  });

  document.addEventListener("keydown", function (ev) {
    if (!estOuvert()) return;
    if (ev.key === "Escape" || ev.key === "Esc") {
      ev.preventDefault();
      fermer(true);
    }
  });

  /* Clic hors du menu. Le bouton est exclu : son propre gestionnaire a déjà
     tranché, refermer ici rouvrirait aussitôt. */
  document.addEventListener("click", function (ev) {
    if (!estOuvert()) return;
    var cible = ev.target;
    if (bouton === cible || bouton.contains(cible) || menu.contains(cible)) return;
    fermer(false);
  });

  /* Au-dessus du palier, la barre reprend sa forme normale et le bouton
     disparaît : on remet l'état à plat pour qu'un retour au mobile — rotation
     de l'appareil, fenêtre redimensionnée — ne retrouve pas un menu resté
     ouvert et son bouton affichant une croix. */
  if (typeof window.matchMedia === "function") {
    var mq = window.matchMedia("(min-width: " + (PALIER + 1) + "px)");
    var aligner = function (e) {
      if (e.matches && estOuvert()) poserEtat(false);
    };
    if (typeof mq.addEventListener === "function") mq.addEventListener("change", aligner);
    else if (typeof mq.addListener === "function") mq.addListener(aligner);
  }
})();
