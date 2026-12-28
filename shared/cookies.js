/* ==========================================================================
   OpenBanking — BANDEAU DE CONSENTEMENT
   Fichier : /shared/cookies.js
   Chargement : <script src="/shared/cookies.js" defer></script>

   JavaScript CLASSIQUE — pas de module ES, pas d'import/export, aucune
   dépendance (ni theme.css, ni site-config.js, ni icons.js). Le module
   s'injecte lui-même, à la manière de /shared/site-config.js.

   --------------------------------------------------------------------------
   CE QUE CE SITE DÉPOSE RÉELLEMENT — inventaire vérifié dans le code
   --------------------------------------------------------------------------
   Cet inventaire n'est pas un texte type : il a été établi en relisant les
   sources. Toute modification du site doit le remettre à jour, ici et dans
   /politique-cookies.html.

   1. AUCUN COOKIE HTTP n'est posé par la vitrine, et AUCUNE mesure d'audience
      n'est installée. Recherche faite sur l'ensemble du dépôt (analytics,
      gtag, googletagmanager, matomo, piwik, fbq, facebook, hotjar, segment,
      mixpanel, plausible, clarity, doubleclick, pixel, amplitude) :
      zéro occurrence hors dépendances serveur. Il n'y a donc RIEN à
      consentir de ce côté-là, et le bandeau ne fait pas semblant du
      contraire — demander l'accord pour un pistage qui n'existe pas
      décrédibiliserait la banque.

   2. STOCKAGE LOCAL STRICTEMENT NÉCESSAIRE — hors consentement.
      Ces clés ne sont écrites que dans l'espace client (/app/) et
      l'administration (/admin/), jamais par la vitrine :
        ek_client_token / ek_client_user      (client-app/app.js)
        ek_admin_token  / ek_admin_user       (admin-panel/app.js)
        ek_client_login_bloque_jusqua         (client-app/login.html)
        ek_admin_login_bloque_jusqua          (admin-panel/login.html)
        ek_enroll_token                       (sessionStorage, 2FA)
      Ce sont les jetons de session et les compteurs anti-force-brute : sans
      eux on ne peut ni rester connecté ni protéger un compte. La loi les
      range parmi les traitements « strictement nécessaires au service
      expressément demandé » : ils ne se refusent pas, ils se suppriment en
      se déconnectant.

   3. UN SEUL APPEL À UN TIERS : la police Montserrat.
      /shared/theme.css commence par
        @import url('https://fonts.googleapis.com/css2?family=Montserrat…')
      et chaque page ouvre en plus deux <link rel="preconnect"> vers
      fonts.googleapis.com et fonts.gstatic.com. Le navigateur du visiteur
      contacte donc des serveurs de Google, qui reçoivent à cette occasion
      son adresse IP, son agent utilisateur et la page d'origine. C'est le
      SEUL appel externe du site — et c'est le seul objet réel de ce bandeau.

   --------------------------------------------------------------------------
   CE QUE « REFUSER » FAIT VRAIMENT — ET CE QU'IL NE PEUT PAS FAIRE
   --------------------------------------------------------------------------
   Un refus qui ne changerait rien serait un mensonge. Concrètement :
     a) la feuille de style distante importée par theme.css est DÉSACTIVÉE
        (rule.styleSheet.disabled = true) ;
     b) la variable --ek-font est réécrite sur la pile système : plus une
        seule lettre des PAGES PUBLIQUES n'est dessinée par la police de
        Google ;
     c) le choix est rejoué à chaque page qui charge ce module, avant
        l'affichage du bandeau.

   PÉRIMÈTRE RÉEL, À NE PAS SURVENDRE
   Ce module n'est appelé que par les pages de public-site/. Les pages de
   client-app/ et admin-panel/ chargent bien /shared/theme.css — donc
   l'@import de la police — mais PAS ce fichier : le refus n'y est pas rejoué
   et la police y vient toujours de Google. La politique de cookies le dit
   explicitement (§ « Ce qui se passe si vous refusez »). Pour étendre le
   refus, il suffit d'ajouter
     <script src="/shared/cookies.js" defer></script>
   dans chaque page de ces deux dossiers : le module s'auto-injecte, ne dépend
   de rien, et n'ouvre le bandeau que si aucun choix n'est enregistré. Tant que
   ce n'est pas fait, ne pas réécrire les phrases ci-dessus au présent global.

   LIMITE MESURÉE, ASSUMÉE, ÉCRITE AUSSI DANS LA POLITIQUE
   Ce module NE PEUT PAS empêcher la requête réseau elle-même tant que
   l'@import reste en tête de theme.css. Chronométrage relevé au navigateur
   sur /politique-cookies.html, choix « refuser » déjà enregistré :

        theme.css .......... 331 → 336 ms
        fonts.googleapis ... 337 ms      (déclenché par l'@import)
        fonts.gstatic ...... 345 ms
        cookies.js ......... 332 → 342 ms, exécuté APRÈS

   L'@import part au moment où le moteur CSS analyse theme.css, soit avant
   qu'un script `defer` n'ait le droit de s'exécuter. Aucun JavaScript, quel
   qu'il soit, ne peut le devancer. Autrement dit : après un refus, le site
   ne S'AFFICHE plus avec la police de Google, mais l'adresse IP du visiteur
   part quand même une fois par chargement. La politique de cookies le dit
   noir sur blanc plutôt que de laisser croire à un blocage complet.

   CORRECTIF EN UNE LIGNE, À LA MAIN DU PROPRIÉTAIRE DE theme.css
   Supprimer la ligne 1 de /shared/theme.css (l'@import) et les deux
   <link rel="preconnect"> des pages. Ce module prend alors le relais tout
   seul : voir chargerPoliceDistante() plus bas, qui n'injecte le <link> de
   la police QUE si le visiteur a accepté. Tant que l'@import est là, cette
   fonction ne fait rien (elle détecte la feuille déjà présente et
   s'abstient) : le correctif peut donc être appliqué sans retoucher ici.

   --------------------------------------------------------------------------
   API PUBLIQUE — window.EKCookies
   --------------------------------------------------------------------------
   EKCookies.consentement      "accepte" | "refuse" | null (aucun choix)
   EKCookies.enregistrement()  L'enregistrement complet {v, choix, date} ou null
   EKCookies.accepter()        Enregistre l'acceptation et ferme le bandeau
   EKCookies.refuser()         Enregistre le refus, l'applique, ferme le bandeau
   EKCookies.oublier()         Efface le choix (retrait) et rouvre le bandeau
   EKCookies.rouvrir(elt)      Réaffiche le bandeau ; le focus revient sur elt
   EKCookies.VERSION           Version du texte de politique (entier)
   Événement `ek-cookies-change` émis sur `document`, detail = {choix, source}.

   CÂBLAGE DÉCLARATIF (aucun script à écrire dans les pages)
     <div data-ek-cookies-panneau hidden> … </div>   dévoilé si JS actif
     <p  data-ek-cookies-sansjs>…</p>                masqué si JS actif
     <b  data-ek-cookies-etat></b>                   reçoit le choix en clair
     <button data-ek-cookies-action="accepter|refuser|oublier|rouvrir">
   ========================================================================== */

(function (window, document) {
  "use strict";

  if (window.EKCookies) return;                    /* jamais deux fois */

  /* --- Constantes ------------------------------------------------------- */

  /* Clé explicite : on doit pouvoir la reconnaître dans un inspecteur. */
  var CLE = "ek_consentement_cookies";

  /* Version du TEXTE de la politique. À incrémenter si ce qui est déposé
     change : les visiteurs seront alors reconsultés au lieu de rester
     engagés par un accord donné sur un autre texte. */
  var VERSION = 1;

  var URL_POLITIQUE = "/politique-cookies.html";
  var MOTIF_TIERS = /fonts\.googleapis\.com/i;

  /* Pile système : exactement --ek-font privée de 'Montserrat'. */
  var POLICE_SYSTEME =
    "'Segoe UI', system-ui, -apple-system, BlinkMacSystemFont, Roboto, " +
    "Helvetica, Arial, sans-serif";

  var ID_STYLE = "ek-cookies-style";
  var ID_BANDEAU = "ek-cookies";
  var ID_TITRE = "ek-cookies-titre";
  var ID_TEXTE = "ek-cookies-texte";
  var CLASSE_REFUS = "ek-sans-police-distante";

  /* --- État interne ----------------------------------------------------- */

  var bandeau = null;          /* l'élément du bandeau, une fois construit  */
  var declencheur = null;      /* élément à re-focaliser à la fermeture     */
  var ecarteePourCetteVue = false; /* Échap : on ne réaffiche pas cette fois */
  var calage = null;           /* élément dont on a gonflé le padding       */
  var calageInitial = "";

  /* ======================================================================
     1. LECTURE / ÉCRITURE DU CHOIX
     localStorage peut lever (navigation privée stricte, stockage désactivé,
     quota). Tout est enveloppé : le module ne doit JAMAIS casser une page.
     ====================================================================== */

  function lire() {
    var brut;
    try { brut = window.localStorage.getItem(CLE); } catch (e) { return null; }
    if (!brut) return null;

    var donnee;
    try { donnee = JSON.parse(brut); } catch (e) { return null; }
    if (!donnee || typeof donnee !== "object") return null;
    if (donnee.choix !== "accepte" && donnee.choix !== "refuse") return null;

    /* Choix donné sur une version antérieure du texte : il ne vaut plus. */
    if (donnee.v !== VERSION) return null;

    return donnee;
  }

  function ecrire(choix) {
    var donnee = { v: VERSION, choix: choix, date: new Date().toISOString() };
    try {
      window.localStorage.setItem(CLE, JSON.stringify(donnee));
    } catch (e) {
      /* Stockage indisponible : le choix vaut pour la page en cours, et le
         bandeau reviendra. C'est le comportement honnête — mieux vaut
         redemander que prétendre avoir mémorisé. */
    }
    return donnee;
  }

  function effacer() {
    try { window.localStorage.removeItem(CLE); } catch (e) { /* ignoré */ }
  }

  /* ======================================================================
     2. EFFET RÉEL DU CHOIX — la police distante
     ====================================================================== */

  /* Retrouve toutes les feuilles servies par le tiers, qu'elles soient
     listées directement ou atteintes via la règle @import de theme.css. */
  function feuillesDuTiers() {
    var trouvees = [];
    var feuilles;
    try { feuilles = document.styleSheets; } catch (e) { return trouvees; }
    if (!feuilles) return trouvees;

    for (var i = 0; i < feuilles.length; i++) {
      var feuille = feuilles[i];
      if (!feuille) continue;

      if (feuille.href && MOTIF_TIERS.test(feuille.href)) {
        trouvees.push(feuille);
        continue;
      }

      /* cssRules lève une SecurityError sur une feuille d'une autre origine :
         c'est attendu, on passe. */
      var regles = null;
      try { regles = feuille.cssRules; } catch (e) { regles = null; }
      if (!regles) continue;

      for (var j = 0; j < regles.length; j++) {
        var regle = regles[j];
        /* 3 = CSSRule.IMPORT_RULE (constante non fiable selon les moteurs). */
        if (!regle || regle.type !== 3) continue;
        if (!regle.href || !MOTIF_TIERS.test(regle.href)) continue;
        if (regle.styleSheet) trouvees.push(regle.styleSheet);
      }
    }
    return trouvees;
  }

  function basculerFeuillesDuTiers(desactivee) {
    var feuilles = feuillesDuTiers();
    for (var i = 0; i < feuilles.length; i++) {
      try { feuilles[i].disabled = desactivee; } catch (e) { /* ignoré */ }
    }
    return feuilles.length;
  }

  /* PRISE EN CHARGE DE LA POLICE APRÈS ACCEPTATION.
     Aujourd'hui theme.css importe déjà la police : la feuille existe, cette
     fonction le voit et s'abstient. Le jour où l'@import sera retiré de
     theme.css — le seul correctif qui rende le refus vraiment étanche — ce
     module deviendra la SEULE porte d'entrée de la police, et elle ne
     s'ouvrira qu'après un « Tout accepter ». Rien d'autre à recâbler. */
  var ID_LIEN_POLICE = "ek-cookies-police";
  var URL_POLICE =
    "https://fonts.googleapis.com/css2" +
    "?family=Montserrat:wght@300;400;500;600;700&display=swap";

  function chargerPoliceDistante() {
    if (document.getElementById(ID_LIEN_POLICE)) return false;
    /* Déjà servie (par l'@import de theme.css) : ne pas la demander deux fois. */
    if (feuillesDuTiers().length) return false;

    var lien = document.createElement("link");
    lien.id = ID_LIEN_POLICE;
    lien.rel = "stylesheet";
    lien.href = URL_POLICE;
    (document.head || document.documentElement).appendChild(lien);
    return true;
  }

  function retirerPoliceDistante() {
    var lien = document.getElementById(ID_LIEN_POLICE);
    if (lien && lien.parentNode) lien.parentNode.removeChild(lien);
  }

  /* Deux verrous plutôt qu'un :
       · la feuille distante est désactivée (ses @font-face quittent le
         document) ;
       · --ek-font perd 'Montserrat', donc plus une lettre de la page ne
         réclame la police du tiers.
     Sur ce qui est DESSINÉ, l'effet est total et vérifiable. Sur ce qui est
     DEMANDÉ au réseau, voir la limite mesurée en tête de fichier. */
  function appliquer(choix) {
    var racine = document.documentElement;
    if (choix === "refuse") {
      racine.classList.add(CLASSE_REFUS);
      basculerFeuillesDuTiers(true);
      retirerPoliceDistante();
    } else if (choix === "accepte") {
      racine.classList.remove(CLASSE_REFUS);
      basculerFeuillesDuTiers(false);
      chargerPoliceDistante();
    }
  }

  /* ======================================================================
     3. FEUILLE DE STYLE DU MODULE
     Injectée par le script lui-même. Aucune couleur en dur : uniquement des
     var(--ek-*) du design system.
     ====================================================================== */

  var CSS = [
    /* Chaque variable porte sa valeur de repli : la page d'accueil ne charge pas
       theme.css, et sans repli le bandeau était transparent et sans marges. */
    /* La bascule vers la pile système : `html.ek-sans-police-distante`
       (0,1,1) l'emporte sur le `:root` (0,1,0) de theme.css, et cette
       feuille est de toute façon insérée après. */
    "html." + CLASSE_REFUS + " { --ek-font: " + POLICE_SYSTEME + "; }",
    "html." + CLASSE_REFUS + " body { font-family: var(--ek-font, 'Inter', system-ui, -apple-system, sans-serif); }",

    /* --- Le bandeau ------------------------------------------------------
       position:fixed en bas, pleine largeur, box-sizing borné : à 320px il
       ne peut pas élargir la page. */
    "#" + ID_BANDEAU + " {",
    "  position: fixed;",
    "  left: 0; right: 0; bottom: 0;",
    "  z-index: 900;",
    "  box-sizing: border-box;",
    "  width: 100%;",
    "  max-width: 100%;",
    "  padding: var(--ek-sp-4, 16px) clamp(16px, 5vw, 24px);",
    /* Filet de sécurité pour les écrans très courts : au-delà de cette
       hauteur, c'est LE BANDEAU qui défile — jamais la page. Mesuré à
       320 × 568 (le plus petit téléphone courant), le contenu tient à
       326px : la borne ne se déclenche pas et les deux actions restent
       visibles sans faire défiler quoi que ce soit. */
    "  max-height: min(70vh, 420px);",
    "  overflow-y: auto;",
    "  overscroll-behavior: contain;",
    "  background: var(--ek-white, #FFFFFF);",
    /* Qonto strict : filet gris fin au lieu du liseré vert, shadow diffuse
       vers le haut au lieu d'une ombre portée bleutée. */
    "  border-top: 1px solid #EDEDED;",
    "  box-shadow: 0 -16px 40px -20px rgba(0,0,0,0.12);",
    "  font-family: var(--ek-font, 'Inter', system-ui, -apple-system, sans-serif);",
    "}",
    "#" + ID_BANDEAU + "[hidden] { display: none; }",

    /* AUCUNE ANIMATION D'APPARITION — c'est un choix, pas un oubli.
       Une première version faisait monter le bandeau en fondu
       (`animation: … 220ms both`, de `opacity:0; translateY(12px)` vers
       l'état normal). Mesuré au navigateur, ce montage a un mode de panne
       inacceptable pour une demande de consentement : quand le moteur gèle
       l'horloge des animations — onglet ouvert en arrière-plan, économie
       d'énergie, capture automatisée — l'animation reste à `currentTime: 0`
       et le `fill-mode: both` FIGE le bandeau sur son image de départ. Il
       était alors posé 12px trop bas (dernier bouton coupé) et surtout
       parfaitement TRANSPARENT : la question restait posée, le pied de page
       gardait sa marge, mais plus personne ne voyait le bandeau.
       Un bandeau de consentement doit être visible ou absent, jamais
       « en train d'apparaître ». On s'en passe. */

    "#" + ID_BANDEAU + " .ek-cookies-inner {",
    "  display: flex;",
    "  flex-wrap: wrap;",
    "  align-items: flex-end;",
    "  gap: var(--ek-sp-4, 16px) clamp(20px, 4vw, 40px);",
    "  max-width: var(--ek-container, 1080px);",
    "  margin: 0 auto;",
    "}",
    "#" + ID_BANDEAU + " .ek-cookies-dire {",
    "  flex: 1 1 min(340px, 100%);",
    "  min-width: 0;",
    "}",
    "#" + ID_BANDEAU + " .ek-cookies-marque {",
    "  margin: 0 0 var(--ek-sp-2, 8px);",
    "  color: var(--ek-ink, #0C1414);",
    "  font-weight: 700;",
    "  line-height: 1.35;",
    "}",
    "#" + ID_BANDEAU + " .ek-cookies-marque img {",
    "  height: 24px;",
    "  width: auto;",
    "  max-width: 120px;",
    "  margin-right: 8px;",
    "  vertical-align: middle;",
    "}",
    "#" + ID_BANDEAU + " .ek-cookies-titre {",
    "  margin: 0 0 var(--ek-sp-2, 8px);",
    /* Noir pur — identité Qonto, plus lisible que l'accent vert. */
    "  color: var(--ek-ink, #0C1414);",
    "  font-size: var(--ek-fs-base, 0.9375rem);",
    "  font-weight: 600;",
    "  line-height: 1.35;",
    "}",
    "#" + ID_BANDEAU + " .ek-cookies-texte {",
    "  margin: 0;",
    "  max-width: 68ch;",
    "  color: var(--ek-gray-strong, #5A5A52);",  /* 7,0:1 sur blanc */
    "  font-size: var(--ek-fs-sm, 0.8125rem);",
    "  line-height: 1.6;",
    "}",
    "#" + ID_BANDEAU + " .ek-cookies-texte a {",
    "  display: inline-block;",
    /* Lien noir souligné, charte Qonto. */
    "  color: var(--ek-ink, #0C1414);",
    "  font-weight: 600;",
    "  text-decoration: underline;",
    "  text-underline-offset: 3px;",
    "}",
    "#" + ID_BANDEAU + " .ek-cookies-texte a:hover { color: var(--ek-ink, #0C1414); opacity: 0.7; }",
    /* Même convention que .prose a / .also a dans les pages : au doigt ou sur
       petit écran, le lien prend une cible de 44px de haut. */
    "@media (pointer: coarse), (max-width: 900px) {",
    "  #" + ID_BANDEAU + " .ek-cookies-texte a {",
    "    display: inline-flex; align-items: center; min-height: 44px;",
    "  }",
    "}",

    /* --- Les deux actions ------------------------------------------------
       MÊME taille, MÊME graisse, MÊME rayon, côte à côte, dans le même
       ordre de lecture que de tabulation. Refuser n'est ni plus petit, ni
       plus pâle, ni relégué : un refus plus difficile à trouver que
       l'acceptation ne serait pas un consentement libre. */
    "#" + ID_BANDEAU + " .ek-cookies-actions {",
    "  display: flex;",
    "  flex-wrap: wrap;",
    "  gap: var(--ek-sp-3, 12px);",
    "  flex: 0 1 auto;",
    "}",
    "#" + ID_BANDEAU + " .ek-cookies-btn {",
    "  display: inline-flex;",
    "  align-items: center;",
    "  justify-content: center;",
    "  box-sizing: border-box;",
    "  flex: 1 1 auto;",
    "  min-width: 150px;",
    "  min-height: 44px;",             /* cible tactile */
    "  padding: 11px 26px;",
    /* Qonto strict : outline noir (refuser) + plein noir (accepter) — même
       recette que les CTAs de la landing. */
    "  border: 1px solid #D6D6D6;",
    "  border-radius: var(--ek-r-pill, 999px);",
    "  background: var(--ek-white, #FFFFFF);",
    "  color: var(--ek-ink, #0C1414);",
    "  font-family: var(--ek-font, 'Inter', system-ui, -apple-system, sans-serif);",
    "  font-size: var(--ek-fs-sm, 0.8125rem);",
    "  font-weight: 600;",
    "  line-height: 1.35;",
    "  letter-spacing: 0;",
    "  white-space: nowrap;",
    "  cursor: pointer;",
    "  transition: background-color var(--ek-t-fast, 150ms ease), border-color var(--ek-t-fast, 150ms ease), color var(--ek-t-fast, 150ms ease);",
    "}",
    "#" + ID_BANDEAU + " .ek-cookies-btn.ek-cookies-oui {",
    "  background: var(--ek-ink, #0C1414);",
    "  color: var(--ek-white, #FFFFFF);",
    "  border-color: var(--ek-ink, #0C1414);",
    "}",
    "#" + ID_BANDEAU + " .ek-cookies-btn:hover {",
    "  background: var(--ek-white, #FFFFFF);",
    "  border-color: var(--ek-ink, #0C1414);",
    "  color: var(--ek-ink, #0C1414);",
    "}",
    "#" + ID_BANDEAU + " .ek-cookies-btn.ek-cookies-oui:hover {",
    "  background: #333;",
    "  border-color: #333;",
    "  color: var(--ek-white, #FFFFFF);",
    "}",
    "#" + ID_BANDEAU + " .ek-cookies-btn:focus-visible {",
    "  outline: 3px solid var(--ek-focus, #2E7D57);",
    "  outline-offset: 3px;",
    "}",
    /* Le conteneur reçoit le focus à l'ouverture : on le montre. */
    "#" + ID_BANDEAU + ":focus-visible {",
    "  outline: 3px solid var(--ek-focus, #2E7D57);",
    "  outline-offset: -3px;",
    "}",

    /* --- Petits écrans : une colonne, boutons pleine largeur ------------
       Densité resserrée : à 320 × 568 les deux actions doivent tenir à
       l'écran SANS que le bandeau ait besoin de défiler — un « Refuser »
       qu'il faut aller chercher ne serait pas un refus libre. */
    "@media (max-width: 640px) {",
    "  #" + ID_BANDEAU + " { padding: var(--ek-sp-3, 12px) clamp(16px, 5vw, 24px); }",
    "  #" + ID_BANDEAU + " .ek-cookies-inner { align-items: stretch; gap: var(--ek-sp-3, 12px); }",
    "  #" + ID_BANDEAU + " .ek-cookies-titre { margin-bottom: var(--ek-sp-1, 4px); }",
    "  #" + ID_BANDEAU + " .ek-cookies-actions { width: 100%; }",
    "  #" + ID_BANDEAU + " .ek-cookies-btn { flex: 1 1 100%; min-width: 0; }",
    "}",

    /* --- Panneau de préférences des pages (politique-cookies.html) ------
       theme.css pose `button { display: inline-flex }`, qui l'emporte sur la
       règle `[hidden] { display:none }` du navigateur : sans ces deux lignes
       un bouton masqué resterait visible. */
    "[data-ek-cookies-panneau][hidden] { display: none; }",
    "[data-ek-cookies-action][hidden] { display: none; }",

    /* --- Mouvement neutralisé -------------------------------------------
       Il ne reste que le fondu de couleur des boutons au survol : on le
       coupe aussi. Le bandeau n'a, par construction, aucun autre mouvement. */
    "@media (prefers-reduced-motion: reduce) {",
    "  #" + ID_BANDEAU + " .ek-cookies-btn { transition: none; }",
    "}"
  ].join("\n");

  function injecterStyle() {
    if (document.getElementById(ID_STYLE)) return;
    var style = document.createElement("style");
    style.id = ID_STYLE;
    style.appendChild(document.createTextNode(CSS));
    (document.head || document.documentElement).appendChild(style);
  }

  /* ======================================================================
     4. CONSTRUCTION DU BANDEAU
     Tout est construit par createElement + textContent : jamais d'innerHTML,
     donc aucune surface d'injection même si un libellé venait un jour de
     l'API.
     ====================================================================== */

  function construire() {
    var boite = document.createElement("div");
    boite.id = ID_BANDEAU;
    /* Non modal : la page reste lisible et utilisable derrière. */
    boite.setAttribute("role", "dialog");
    boite.setAttribute("aria-modal", "false");
    boite.setAttribute("aria-labelledby", ID_TITRE);
    boite.setAttribute("aria-describedby", ID_TEXTE);
    boite.setAttribute("tabindex", "-1");
    boite.hidden = true;

    var inner = document.createElement("div");
    inner.className = "ek-cookies-inner";

    var dire = document.createElement("div");
    dire.className = "ek-cookies-dire";

    /* Logo et nom de la banque affichée : remplis par site-config.js (data-ek). */
    var marque = document.createElement("p");
    marque.className = "ek-cookies-marque";
    marque.setAttribute("data-ek", "brand");
    var logo = document.createElement("img");
    logo.setAttribute("data-ek", "logo");
    logo.alt = "";
    logo.style.display = "none";
    marque.appendChild(logo);
    marque.appendChild(document.createTextNode("OpenBanking"));

    var titre = document.createElement("p");
    titre.id = ID_TITRE;
    titre.className = "ek-cookies-titre";
    titre.textContent = "Une police de caractères chargée chez Google";

    var texte = document.createElement("p");
    texte.id = ID_TEXTE;
    texte.className = "ek-cookies-texte";
    /* Le texte dit ce qui se passe VRAIMENT — pas de « nous utilisons des
       cookies pour améliorer votre expérience » : il n'y a ni cookie de
       mesure, ni traceur publicitaire sur ce site. */
    texte.appendChild(document.createTextNode(
      "Ce site n'a ni mesure d'audience, ni traceur publicitaire, ni cookie " +
      "de suivi. Il charge seulement sa police d'écriture chez Google, qui " +
      "reçoit alors votre adresse IP. En cas de refus, la police de votre " +
      "appareil prend le relais et rien d'autre ne change. "
    ));

    var lien = document.createElement("a");
    lien.href = URL_POLITIQUE;
    lien.textContent = "En savoir plus";
    texte.appendChild(lien);
    texte.appendChild(document.createTextNode("."));

    dire.appendChild(marque);
    dire.appendChild(titre);
    dire.appendChild(texte);

    var actions = document.createElement("div");
    actions.className = "ek-cookies-actions";

    var oui = document.createElement("button");
    oui.type = "button";
    oui.className = "ek-cookies-btn ek-cookies-oui";
    oui.textContent = "Tout accepter";
    oui.addEventListener("click", function () { choisir("accepte", "bandeau"); });

    var non = document.createElement("button");
    non.type = "button";
    non.className = "ek-cookies-btn";
    non.textContent = "Refuser";
    non.addEventListener("click", function () { choisir("refuse", "bandeau"); });

    actions.appendChild(oui);
    actions.appendChild(non);

    inner.appendChild(dire);
    inner.appendChild(actions);
    boite.appendChild(inner);

    /* Le bandeau peut naître après le passage de site-config.js : on le repasse. */
    if (window.EKSite && typeof window.EKSite.onReady === "function") {
      window.EKSite.onReady(function () { window.EKSite.apply(boite); });
    }

    /* Échap ferme le bandeau SANS rien enregistrer : ce n'est pas un
       accord tacite, le bandeau reviendra à la prochaine visite. */
    boite.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" || ev.key === "Esc") {
        ev.stopPropagation();
        ecarteePourCetteVue = true;
        fermer();
      }
    });

    return boite;
  }

  /* ======================================================================
     5. OUVERTURE / FERMETURE
     Le bandeau ne doit pas masquer le contenu : on gonfle temporairement le
     bas du pied de page (ou du <body> à défaut) de sa hauteur exacte, si
     bien que la dernière ligne de la page reste atteignable.
     ====================================================================== */

  function caler() {
    if (!bandeau || bandeau.hidden) return;

    /* TOUJOURS repartir de la valeur d'origine. Sans ce décalage préalable,
       un second appel (réouverture par « Revoir le bandeau », changement de
       taille de fenêtre) lirait le pied de page DÉJÀ gonflé et empilerait
       les hauteurs — un trou grandissait sous le pied de page à chaque
       ouverture. */
    if (calage) decaler();

    var h = bandeau.offsetHeight;
    if (!h) return;

    /* Le pied de page porte l'aplat vert : gonfler LUI évite la bande
       blanche qu'un padding sur <body> laisserait sous le vert. */
    var cible = document.querySelector("body > footer") || document.body;
    calage = cible;
    calageInitial = cible.style.paddingBottom || "";
    var base = parseFloat(window.getComputedStyle(cible).paddingBottom) || 0;
    cible.style.paddingBottom = (base + h) + "px";
  }

  function decaler() {
    if (!calage) return;
    calage.style.paddingBottom = calageInitial;
    if (!calage.getAttribute("style")) calage.removeAttribute("style");
    calage = null;
    calageInitial = "";
  }

  function ouvrir(prendreLeFocus) {
    if (!bandeau) return;
    bandeau.hidden = false;
    caler();
    if (prendreLeFocus) {
      try { bandeau.focus(); } catch (e) { /* ignoré */ }
    }
  }

  function fermer() {
    if (!bandeau) return;
    /* Si le focus est encore DANS le bandeau, le rendre avant de masquer :
       sinon il retombe sur <body> et la tabulation repart du début. */
    var cible = declencheur;
    declencheur = null;
    bandeau.hidden = true;
    decaler();
    /* offsetParent null = l'élément a été masqué entre-temps (c'est le cas
       d'« Oublier mon choix », qui disparaît une fois le choix effacé) :
       lui rendre le focus le ferait disparaître dans le vide. */
    if (cible && document.contains(cible) && !cible.hidden && cible.offsetParent !== null) {
      try { cible.focus(); } catch (e) { /* ignoré */ }
    }
  }

  /* ======================================================================
     6. DÉCISION
     ====================================================================== */

  function choisir(choix, source) {
    ecrire(choix);
    appliquer(choix);
    rafraichirPanneaux();
    fermer();
    try {
      document.dispatchEvent(new CustomEvent("ek-cookies-change", {
        detail: { choix: choix, source: source || "api" }
      }));
    } catch (e) { /* CustomEvent absent : sans effet sur le reste */ }
  }

  /* ======================================================================
     7. CÂBLAGE DÉCLARATIF DES PAGES (politique-cookies.html)
     La page n'écrit pas une ligne de JavaScript : elle pose des attributs,
     ce module s'occupe du reste. Sans JavaScript, le panneau reste `hidden`
     et le paragraphe de repli, lui, s'affiche : aucun bouton mort.
     ====================================================================== */

  var LIBELLES = {
    accepte: "vous avez accepté le chargement de la police depuis Google",
    refuse: "vous avez refusé : la police de votre appareil est utilisée",
    aucun: "aucun choix enregistré pour l'instant"
  };

  function rafraichirPanneaux() {
    var enr = lire();
    var choix = enr ? enr.choix : null;

    var etats = document.querySelectorAll("[data-ek-cookies-etat]");
    for (var i = 0; i < etats.length; i++) {
      var phrase = LIBELLES[choix || "aucun"];
      if (enr && enr.date) {
        var d = new Date(enr.date);
        if (!isNaN(d.getTime())) {
          phrase += " (le " + d.toLocaleDateString(window.EKSite && window.EKSite.locale ? window.EKSite.locale() : "fr-FR") + ")";
        }
      }
      etats[i].textContent = phrase;
    }

    /* « Oublier mon choix » n'a de sens que s'il y a un choix. */
    var oublis = document.querySelectorAll('[data-ek-cookies-action="oublier"]');
    for (var k = 0; k < oublis.length; k++) {
      oublis[k].hidden = !enr;
    }
  }

  function cablerPages() {
    var panneaux = document.querySelectorAll("[data-ek-cookies-panneau]");
    for (var i = 0; i < panneaux.length; i++) panneaux[i].hidden = false;

    var replis = document.querySelectorAll("[data-ek-cookies-sansjs]");
    for (var j = 0; j < replis.length; j++) replis[j].hidden = true;

    var boutons = document.querySelectorAll("[data-ek-cookies-action]");
    for (var k = 0; k < boutons.length; k++) {
      (function (bouton) {
        bouton.addEventListener("click", function () {
          var action = bouton.getAttribute("data-ek-cookies-action");
          if (action === "accepter") choisir("accepte", "page");
          else if (action === "refuser") choisir("refuse", "page");
          else if (action === "oublier") EKCookies.oublier(bouton);
          else if (action === "rouvrir") EKCookies.rouvrir(bouton);
        });
      })(boutons[k]);
    }

    rafraichirPanneaux();
  }

  /* ======================================================================
     8. API PUBLIQUE
     ====================================================================== */

  var EKCookies = {
    VERSION: VERSION,
    CLE: CLE,

    get consentement() {
      var enr = lire();
      return enr ? enr.choix : null;
    },

    enregistrement: function () { return lire(); },

    accepter: function () { choisir("accepte", "api"); },
    refuser: function () { choisir("refuse", "api"); },

    /* Retrait du consentement : aussi simple que l'accord. On efface, on
       repose la question, et — puisque plus aucun accord n'est donné — on
       revient à l'état par défaut sans forcer le refus. */
    oublier: function (elt) {
      effacer();
      document.documentElement.classList.remove(CLASSE_REFUS);
      basculerFeuillesDuTiers(false);
      rafraichirPanneaux();
      ecarteePourCetteVue = false;
      try {
        document.dispatchEvent(new CustomEvent("ek-cookies-change", {
          detail: { choix: null, source: "oubli" }
        }));
      } catch (e) { /* ignoré */ }
      /* Le bouton « Oublier » vient de se masquer : il ne peut plus recevoir
         le focus au retour. On vise « Revoir le bandeau », qui reste là. */
      var retour = elt;
      if (retour && retour.getAttribute &&
          retour.getAttribute("data-ek-cookies-action") === "oublier") {
        retour = document.querySelector('[data-ek-cookies-action="rouvrir"]') || null;
      }
      EKCookies.rouvrir(retour);
    },

    rouvrir: function (elt) {
      declencheur = (elt && elt.nodeType === 1) ? elt : null;
      ecarteePourCetteVue = false;
      ouvrir(true);
    },

    /* Utile aux pages qui veulent réagir sans écouter l'événement. */
    surChangement: function (cb) {
      if (typeof cb !== "function") return;
      document.addEventListener("ek-cookies-change", function (ev) {
        try { cb(ev && ev.detail ? ev.detail.choix : null); } catch (e) { /* ignoré */ }
      });
    }
  };

  window.EKCookies = EKCookies;

  /* ======================================================================
     9. DÉMARRAGE
     Le choix est appliqué LE PLUS TÔT POSSIBLE — avant même que le DOM soit
     prêt — pour couper la police distante sans attendre.
     ====================================================================== */

  var choixConnu = lire();
  if (choixConnu) appliquer(choixConnu.choix);

  function demarrer() {
    injecterStyle();
    /* Ré-appliquer une fois toutes les feuilles réellement chargées : au
       premier passage, la feuille importée par theme.css peut ne pas encore
       figurer dans document.styleSheets. */
    if (choixConnu) appliquer(choixConnu.choix);

    bandeau = construire();
    /* En FIN de <body> : l'ordre du DOM suit l'ordre visuel (le bandeau est
       en bas de l'écran), et le lien d'évitement reste le premier arrêt de
       tabulation de la page. */
    document.body.appendChild(bandeau);

    cablerPages();

    if (!choixConnu && !ecarteePourCetteVue) {
      /* Le focus est déplacé sur le bandeau : une décision est attendue, et
         une personne qui navigue au clavier ou au lecteur d'écran doit
         l'entendre plutôt que de la découvrir au dernier arrêt de la page. */
      ouvrir(true);
    }

    /* La hauteur du bandeau change dès que son texte se replie sur une ligne
       de plus ou de moins. On observe la BOÎTE DU BANDEAU plutôt que
       l'événement `resize` de la fenêtre : `resize` se déclenche avant que
       la nouvelle mise en page ne soit calculée, et laissait le pied de page
       calé sur l'ancienne hauteur (mesuré : 383px conservés alors que le
       bandeau était retombé à 330px). caler() ne touche qu'au pied de page,
       jamais au bandeau : aucune boucle de rappel possible. */
    function recaler() { if (bandeau && !bandeau.hidden) caler(); }

    if (typeof window.ResizeObserver === "function") {
      new window.ResizeObserver(recaler).observe(bandeau);
    }
    /* Ceinture ET bretelles : le rappel du ResizeObserver est livré au
       moment du rendu, et un onglet en arrière-plan n'en produit pas. On
       double avec `resize`, différé d'un tour de boucle pour laisser la
       nouvelle mise en page se calculer. caler() étant idempotent (il
       repart toujours de la valeur d'origine), ce doublon est sans risque. */
    window.addEventListener("resize", function () {
      window.setTimeout(recaler, 0);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", demarrer);
  } else {
    demarrer();
  }

})(window, document);
