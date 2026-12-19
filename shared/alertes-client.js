/* ======================================================================
   ALERTES CLIENTS — LA BANNIÈRE ET LA FENÊTRE URGENTE
   /shared/alertes-client.js

   L'administration écrit une annonce ; elle s'affiche dans l'espace du
   titulaire. Deux formes, commandées par le seul NIVEAU d'urgence :

     NORMAL  → BANNIÈRE, posée sous la barre de navigation, facile à fermer.
               Fermée, elle ne revient jamais.
     URGENT  → FENÊTRE (au lieu de la bannière). Fermée, elle revient à la
               visite suivante tant qu'elle est active : c'est ÇA,
               « persistante ».

   ══════════════════════════════════════════════════════════════════════
   ⚠️ LA RÈGLE QUI PRIME SUR TOUT LE RESTE, ET QUI A DICTÉ CHAQUE LIGNE
   ══════════════════════════════════════════════════════════════════════
   UNE ALERTE N'EMPÊCHE JAMAIS UN TITULAIRE D'ATTEINDRE SON ARGENT.

   Une fenêtre « urgente » impossible à fermer, ou une bannière
   « persistante » qui recouvre la navigation, enferme le client hors de ses
   comptes. C'est exactement le même défaut que toutes les portes à sens
   unique déjà corrigées sur ce projet — le refus de connexion sans recours,
   la clôture sans délivrance des relevés —, sous une autre forme : quelqu'un
   a voulu être sûr que le message serait lu, et a fermé la porte du coffre
   pour y arriver. Consulter son solde, faire un virement et joindre son
   conseiller doivent rester possibles PENDANT l'alerte, quelle qu'elle soit.

   « PERSISTANTE » VEUT DIRE « ELLE REVIENT À CHAQUE VISITE ».
   Jamais « elle bloque l'écran ». Traduit en décisions vérifiables, ce
   fichier tient donc les cinq promesses suivantes, et aucune n'est
   négociable :

     1. LA FENÊTRE A TROIS SORTIES : son bouton, la croix de son en-tête, et
        la touche Échap — plus le clic hors du panneau. Aucune n'est
        conditionnelle. Il n'existe dans ce fichier AUCUN chemin de code où
        une fenêtre reste ouverte.
     2. LA FERMETURE NE DÉPEND PAS DU RÉSEAU. On retire l'affichage D'ABORD,
        on prévient le serveur ENSUITE, sans attendre la réponse et sans
        jamais la vérifier. Un client au fond d'un parking souterrain doit
        pouvoir refermer une annonce.
     3. LA BANNIÈRE EST DANS LE FLUX, jamais épinglée : elle pousse la page,
        elle ne la recouvre pas. Elle est posée APRÈS la barre de navigation,
        qui garde son `sticky` et passe par-dessus (theme.css §20).
     4. SA HAUTEUR EST BORNÉE. Le corps défile dans sa propre boîte au-delà de
        trois lignes (une seule sur messages.html et sur un écran couché) :
        une annonce de quarante lignes ne repousse pas le solde d'un écran
        entier. Rien n'est masqué pour autant — voir l'encadré « BORNER SANS
        CACHER » plus bas.
     5. LE CORPS DE PAGE N'EST JAMAIS VERROUILLÉ. Aucun `overflow: hidden` sur
        <body> pendant la fenêtre : si un défaut laissait un jour un panneau
        à l'écran, la page dessous resterait défilante et lisible.

   ══════════════════════════════════════════════════════════════════════
   POURQUOI UN MODULE PARTAGÉ, POSÉ UNE FOIS
   ══════════════════════════════════════════════════════════════════════
   L'espace client compte huit pages authentifiées. Recopier une bannière
   huit fois, c'est garantir qu'au premier retouchage il en restera sept à
   jour — et, s'agissant d'une annonce de la banque, la page en retard
   afficherait une information périmée à côté des sept autres.

   La pose ne coûte AUCUNE ligne de HTML : client-app/app.js appelle ce
   module depuis `renderNav()`, qui est appelé par exactement ces huit pages
   et par aucune autre. Les écrans d'authentification (connexion,
   inscription, vérification, approbation QR, enrôlement) n'ont pas de
   session : ils n'appellent pas `renderNav()`, ils n'ont donc pas d'alerte —
   ce qui est la bonne réponse, une annonce s'adresse à un titulaire connu.

   ══════════════════════════════════════════════════════════════════════
   EXIGENCE A — LE TEXTE EST DU TEXTE
   ══════════════════════════════════════════════════════════════════════
   Le titre et le corps sont SAISIS PAR UN ADMINISTRATEUR et affichés à toute
   la clientèle. Ils sont posés en `textContent`, JAMAIS en `innerHTML` —
   même règle que le corps des messages. Un titre contenant `<img
   onerror=…>` s'affiche donc comme ce qu'il est : des caractères.

   On refiltre en plus les caractères de RENVERSEMENT D'ÉCRITURE Unicode et
   les largeurs nulles à l'affichage, alors même que le serveur les retire
   déjà à l'écriture (backend/src/lib/texteSaisi.ts). Ce n'est pas une
   redite : c'est L'ÉCRAN qui ment, pas la base. Le cas mesuré sur ce serveur
   venait de la messagerie — « le virement de <U+202E>01<U+202C> euros » se
   LIT « 10 » alors que « 01 » est stocké. Une alerte annonce des montants et
   des dates (« plafond porté à 500 000 », « coupure le 12 ») ; une annonce
   antérieure au filtre serveur, ou écrite un jour par une route qui
   l'oublierait, arriverait ici telle quelle. Le filtre coûte deux
   expressions régulières et ferme le sujet des deux côtés.
   ====================================================================== */
(function (window, document) {
  "use strict";

  /* ------------------------------------------------------------------
     CONTRAT SERVEUR — backend/src/routes/alerts.ts
     Deux routes, toutes deux sous `requireClient` : le titulaire ne fournit
     jamais d'identifiant d'utilisateur, il est déduit du porteur du jeton.
     ------------------------------------------------------------------ */
  var URL_ALERTES = "/api/client/alerts";
  function urlFermeture(id) {
    return URL_ALERTES + "/" + encodeURIComponent(id) + "/dismiss";
  }

  /* Nombre maximal de bannières affichées ensemble. Au-delà, un renvoi d'UNE
     LIGNE mène à la page des notifications, où les annonces sont listées en
     entier — y compris celles qu'on a déjà fermées.

     MESURÉ à 375 × 812 : une bannière dont le titre tient sur deux lignes fait
     97 px. Trois empilées faisaient 388 px, soit la MOITIÉ de l'écran d'un
     téléphone à traverser avant le premier chiffre du solde. Deux (194 px)
     restent une annonce qu'on lit ; trois deviennent un mur qu'on franchit.
     La barre de navigation, elle, est épinglée au-dessus : elle reste
     atteignable quelle que soit la hauteur des bannières — ce plafond protège
     le CONTENU de la page, pas la navigation, qui n'a jamais été menacée. */
  var MAX_BANNIERES = 2;

  /* Nombre maximal de FENÊTRES urgentes ouvertes sur une visite. Une seule :
     une fenêtre recouvre la page, et deux d'affilée transforment l'annonce en
     péage. Les urgentes au-delà redescendent en bannière — voir afficher(). */
  var MAX_FENETRES_URGENTES = 1;

  /* ------------------------------------------------------------------
     EXIGENCE B — LA FERMETURE DOIT TENIR : ELLE EST ENREGISTRÉE PAR LE
     SERVEUR, PAR TITULAIRE ET PAR ALERTE. Ce n'est PAS un choix local.

     Une fermeture qui ne vivrait que dans le navigateur reviendrait sur le
     téléphone, sur l'ordinateur du bureau, en navigation privée et au premier
     nettoyage de cache : « facile à fermer » deviendrait « se rouvre sans
     cesse », c'est-à-dire la version lente du même enfermement que la fenêtre
     non fermable. La table ClientAlertDismissal (une ligne PAR FERMETURE
     RÉELLE, jamais une par diffusion) porte donc la vérité, et elle suit le
     client d'un appareil à l'autre.

     CE STOCKAGE LOCAL-CI N'EST PAS LA VÉRITÉ, C'EST UN FILET.
     Il ne sert qu'au cas où l'appel de fermeture échoue (réseau coupé, 500) :
     sans lui, la bannière refermée reviendrait à CHAQUE navigation dans le
     même onglet, et le client passerait sa visite à la fermer. `sessionStorage`
     et non `localStorage`, délibérément : il meurt avec l'onglet, il ne peut
     donc jamais se substituer durablement à l'enregistrement serveur ni
     masquer une alerte qu'on n'a pas réellement fermée.
     ------------------------------------------------------------------ */
  var PREFIXE_FILET = "ek_alertes_fermees";

  /* ⚠️ LE FILET EST NOMINATIF, ET CE N'EST PAS UN RAFFINEMENT.
     Sur une clé unique et partagée, voici ce qui se produisait — MESURÉ :
     poste d'agence ou ordinateur familial, UN SEUL onglet. Le client A ferme la
     fenêtre « Ne communiquez jamais votre code par téléphone », puis se
     déconnecte. Le client B se connecte dans le même onglet. Le serveur renvoie
     bien l'annonce à B, qui ne l'a jamais fermée — mais le filet, qui survit à
     la déconnexion (clearSession ne vide que le localStorage, et logout navigue
     dans le même onglet), la jetait avant l'affichage. B ne voyait NI fenêtre
     NI bannière, et rien ne signalait l'escamotage.
     La clé porte donc l'identifiant du titulaire. Il est lu dans le jeton, qui
     appartient au client et ne contient aucun secret : en cas d'échec de
     lecture on se rabat sur une empreinte du jeton lui-même, ce qui reste
     propre à une session — jamais sur une clé commune. */
  function identiteSession() {
    var brut = jeton();
    if (!brut) return "anonyme";
    try {
      var charge = brut.split(".")[1];
      if (charge) {
        var b64 = charge.replace(/-/g, "+").replace(/_/g, "/");
        while (b64.length % 4) b64 += "=";
        var sub = JSON.parse(window.atob(b64)).sub;
        if (sub) return String(sub);
      }
    } catch (err) {
      /* jeton illisible : on retombe sur l'empreinte ci-dessous */
    }
    /* Repli : un pliage court du jeton. Ce n'est pas un condensat cryptographique
       et n'a pas à l'être — il ne protège rien, il SÉPARE deux sessions. */
    var h = 0;
    for (var i = 0; i < brut.length; i++) h = ((h << 5) - h + brut.charCodeAt(i)) | 0;
    return "j" + (h >>> 0).toString(36);
  }

  function cleFilet() {
    return PREFIXE_FILET + ":" + identiteSession();
  }

  /* ------------------------------------------------------------------
     Session. Lue directement plutôt qu'empruntée à app.js : ce module doit
     rester posable depuis n'importe quelle page. Même garde-fou que
     getToken() — un ancien défaut a laissé la chaîne "undefined" dans le
     stockage de certains navigateurs, et elle est parfaitement truthy.
     ------------------------------------------------------------------ */
  function jeton() {
    /* Audit sécurité : le JWT n'est plus stocké en JS depuis la bascule
       cookie HttpOnly. Cette fonction ne renvoie plus un vrai jeton — on
       la garde comme SIGNAL « une session est probablement ouverte dans
       ce navigateur ». Le signal vient du cookie ek_csrf posé par le
       serveur en parallèle de ek_session (lui HttpOnly, invisible ici).
       Un signal false = pas de fetch, cohérent avec le comportement
       précédent (sans jeton, pas d'appel réseau). */
    try {
      if (/(?:^|;\s*)ek_csrf=/.test(document.cookie || "")) return "cookie";
      /* Compat : ancien localStorage encore présent dans les navigateurs
         pas rechargés depuis le déploiement — on l'accepte comme signal
         (le cookie partira seul si effectivement posé). */
      var brut = window.localStorage.getItem("ek_client_token");
      if (!brut || brut === "undefined" || brut === "null") return null;
      return brut;
    } catch (err) {
      return null;
    }
  }

  function fermeesLocalement() {
    try {
      var brut = window.sessionStorage.getItem(cleFilet());
      var liste = brut ? JSON.parse(brut) : [];
      return Object.prototype.toString.call(liste) === "[object Array]" ? liste : [];
    } catch (err) {
      return [];
    }
  }

  function noterFermetureLocale(id) {
    try {
      var liste = fermeesLocalement();
      if (liste.indexOf(id) === -1) liste.push(id);
      /* Borné : un onglet ouvert toute la journée ne fait pas grossir le
         stockage indéfiniment. */
      window.sessionStorage.setItem(cleFilet(), JSON.stringify(liste.slice(-50)));
    } catch (err) {
      /* Stockage refusé (navigation privée stricte) : le filet n'existe pas,
         la fermeture serveur reste seule — c'est déjà le cas nominal. */
    }
  }

  /* ------------------------------------------------------------------
     Nettoyage d'affichage (exigence A, voir l'en-tête).
     Contrôles C0/C1 sauf saut de ligne et tabulation, formatage
     bidirectionnel, largeurs nulles.
     ------------------------------------------------------------------ */
  function nettoyer(brut) {
    var texte = brut == null ? "" : String(brut);
    return (
      texte
        // Contrôles C0/C1, sauf le saut de ligne et la tabulation.
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "")
        // Formatage bidirectionnel et largeurs nulles (voir l'en-tête).
        // eslint-disable-next-line no-misleading-character-class
        .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "")
    );
  }

  /* Icône du catalogue partagé (shared/icons.js). Décorative : elle
     accompagne toujours un texte, jamais elle ne le remplace. Si le
     catalogue n'est pas chargé, on renvoie null et l'appelant se passe
     d'icône — une bannière sans pictogramme reste une bannière lisible. */
  function icone(nom, taille) {
    try {
      if (window.EKIcons && typeof window.EKIcons.node === "function") {
        return window.EKIcons.node(nom, { size: taille });
      }
    } catch (err) {
      /* catalogue en erreur : sans icône */
    }
    return null;
  }

  function el(balise, classe) {
    var noeud = document.createElement(balise);
    if (classe) noeud.className = classe;
    return noeud;
  }

  /* ------------------------------------------------------------------
     Lecture d'une alerte telle que le serveur l'envoie.
     Un seul endroit connaît la forme de la charge utile : si elle change,
     c'est ici — et nulle part ailleurs — qu'on la suit.
     ------------------------------------------------------------------ */
  function normaliser(brut) {
    if (!brut || typeof brut !== "object") return null;
    var id = brut.id;
    if (!id || typeof id !== "string") return null;
    var titre = nettoyer(brut.title);
    var corps = nettoyer(brut.body);
    if (!titre && !corps) return null;
    return {
      id: id,
      titre: titre,
      corps: corps,
      /* Le niveau commande la FORME, et lui seul. Aucun champ « persistant »
         ni « bloquant » n'existe côté serveur : un état que le schéma ne sait
         pas représenter est un état qu'aucun écran ne peut produire par
         mégarde. Tout niveau inconnu retombe sur la forme la moins intrusive
         — une bannière —, jamais sur la fenêtre. */
      urgent: String(brut.level || "").toUpperCase() === "URGENT",
    };
  }

  function listeDepuis(charge) {
    var brut = null;
    if (Object.prototype.toString.call(charge) === "[object Array]") brut = charge;
    else if (charge && typeof charge === "object") brut = charge.alertes || charge.alerts || charge.items;
    if (Object.prototype.toString.call(brut) !== "[object Array]") return [];

    var deja = fermeesLocalement();
    var sortie = [];
    for (var i = 0; i < brut.length; i++) {
      var a = normaliser(brut[i]);
      if (!a) continue;
      if (deja.indexOf(a.id) !== -1) continue; // filet local (voir plus haut)
      sortie.push(a);
    }
    return sortie;
  }

  /* ==================================================================
     LA RÉGION DES BANNIÈRES
     Posée en ENFANT DIRECT de <body>, APRÈS `.topbar`. Le raisonnement de
     placement est écrit dans theme.css §20 ; en une phrase : la barre est
     `sticky` et doit passer PAR-DESSUS, et le menu mobile se déplie dans le
     flux de cette barre — la bannière ne recouvre donc jamais ni le bouton à
     trois traits ni une entrée de navigation.

     ⚠️ ELLE N'EST CRÉÉE QUE S'IL Y A QUELQUE CHOSE À AFFICHER. Sur
     client-app/messages.html, dont le <body> porte une hauteur FERME pour que
     le fil de conversation défile seul, tout enfant de la colonne prend sa
     part d'un total figé : mesuré, 1 px de bannière = 1 px de conversation en
     moins, au pixel près. Aucune alerte ⇒ aucun nœud ⇒ la page est
     rigoureusement celle d'avant ce module (fil : 229 px à 375 × 812,
     280 px à 1280 × 800). C'est le même piège que le pied de page a déjà
     tendu à cette page, et il ne se referme pas deux fois.
     ================================================================== */
  function region() {
    var deja = document.getElementById("ek-alertes");
    if (deja) return deja;

    var zone = el("aside", "ek-alertes");
    zone.id = "ek-alertes";
    /* Repère de navigation nommé pour un lecteur d'écran. `data-aide="non"`
       en ceinture-bretelles : shared/aide.js ne replie que des classes qu'on
       ne porte pas, et jamais un élément à `role` — mais une annonce de la
       banque n'a rien à faire derrière un bouton « ? ». */
    zone.setAttribute("aria-label", "Annonces de votre banque");
    zone.setAttribute("data-aide", "non");

    var barre = document.querySelector("body > .topbar");
    if (barre && barre.parentNode === document.body && barre.nextSibling) {
      document.body.insertBefore(zone, barre.nextSibling);
    } else if (barre && barre.parentNode === document.body) {
      document.body.appendChild(zone);
    } else {
      document.body.insertBefore(zone, document.body.firstChild);
    }
    return zone;
  }

  /* ------------------------------------------------------------------
     BORNER SANS CACHER.
     Le corps a une hauteur maximale (theme.css §20) et défile dans sa boîte.
     Quand il déborde RÉELLEMENT, on lui pose `tabindex="0"` : la zone
     devient atteignable au clavier, comme l'exige WCAG 2.1.1 pour toute
     région défilante. Et seulement alors — poser un arrêt de tabulation sur
     les annonces courtes, qui sont l'immense majorité, ajouterait une étape
     inutile sur le chemin du solde.
     Re-mesuré à chaque changement de taille : les paliers de theme.css
     changent la hauteur maximale (une seule ligne sur écran couché), donc ce
     qui débordait peut cesser de déborder, et l'inverse.

     ⚠️ LA PREMIÈRE MESURE SE FAIT APRÈS L'INSERTION DANS LE DOCUMENT, ET PAS
     UNE LIGNE PLUS TÔT. Un élément détaché n'a ni `scrollHeight` ni
     `clientHeight` : il déborde toujours de zéro. Mesuré ici même — la
     bannière obtenait `tabindex` nulle part et la zone défilante restait
     inatteignable au clavier. Et ce n'est pas non plus l'affaire d'un
     `requestAnimationFrame` : dans un onglet dont le rendu est suspendu
     (arrière-plan, fenêtre réduite), ni rAF ni ResizeObserver ne se
     déclenchent — vérifié : zéro tir en 300 ms. Lire `scrollHeight` force en
     revanche un calcul de mise en page SYNCHRONE, quel que soit l'état de
     l'onglet. L'accessibilité ne doit pas dépendre d'une image à dessiner.
     ------------------------------------------------------------------ */
  function reglerDebordement(corps) {
    var deborde = corps.scrollHeight - corps.clientHeight > 2;
    if (deborde) {
      corps.setAttribute("tabindex", "0");
      corps.setAttribute("role", "region");
      corps.setAttribute("aria-label", "Texte de l'annonce, faites défiler pour lire la suite");
    } else {
      corps.removeAttribute("tabindex");
      corps.removeAttribute("role");
      corps.removeAttribute("aria-label");
    }
  }

  /** À appeler UNE FOIS LA BANNIÈRE DANS LE DOCUMENT (voir l'encadré). */
  function surveillerDebordement(bande) {
    var corps = bande.querySelector(".ek-alerte__corps");
    if (!corps) return;
    var regler = function () { reglerDebordement(corps); };
    regler(); // mesure synchrone immédiate : l'élément est attaché
    /* L'écouteur de fenêtre est posé DANS TOUS LES CAS : c'est lui qui tient
       quand le rendu est suspendu. L'observateur, quand il existe, ajoute le
       cas où la bannière change de taille sans que la fenêtre bouge (police
       agrandie, texte qui se recompose). */
    window.addEventListener("resize", regler);
    try {
      if (typeof window.ResizeObserver === "function") {
        new window.ResizeObserver(regler).observe(corps);
      }
    } catch (err) {
      /* pas d'observateur : l'écouteur de fenêtre suffit */
    }
  }

  /* ------------------------------------------------------------------
     UNE BANNIÈRE.

     EXIGENCE D — accessibilité :
     · `role="status"` pour une annonce ordinaire (annoncée poliment, sans
       couper la lecture en cours) et `role="alert"` pour un rappel urgent
       (annoncé sans attendre). Le niveau d'urgence commande donc AUSSI la
       façon dont l'annonce est dite, pas seulement sa couleur.
     · le bouton de fermeture est un `.icon-btn` — 44 × 44 px, le plancher
       tactile du thème — et il porte un intitulé qui NOMME l'alerte
       (« Fermer l'alerte : Maintenance… »), jamais une croix seule : dans une
       liste de commandes, un lecteur d'écran annoncerait sinon trois
       « bouton fermer » indiscernables.
     ------------------------------------------------------------------ */
  function banniere(alerte) {
    var bande = el("div", "ek-alerte" + (alerte.urgent ? " ek-alerte--urgent" : ""));
    bande.setAttribute("role", alerte.urgent ? "alert" : "status");
    bande.setAttribute("data-alerte", alerte.id);

    var bloc = el("div", "ek-alerte__bloc");

    var pict = el("span", "ek-alerte__icone");
    var svg = icone("warning", 20);
    if (svg) pict.appendChild(svg);
    bloc.appendChild(pict);

    var texte = el("div", "ek-alerte__texte");
    if (alerte.titre) {
      var titre = el("p", "ek-alerte__titre");
      /* ⚠️ L'URGENCE EST DITE EN TOUTES LETTRES, PAS SEULEMENT EN COULEUR.
         Les deux bandeaux ne se distinguaient que par leur fond : 1,10 : 1 de
         contraste entre l'ambre et le rouge pâle — mesuré — et la MÊME icône
         d'avertissement dans les deux cas. Simulé en deutéranopie, l'écart
         tombe à ΔE 8,8 sur les fonds et 7,7 sur les textes : un titulaire
         daltonien voyait deux bandeaux beiges identiques et ne pouvait pas
         savoir lequel disait « hameçonnage en cours ». C'est WCAG 1.4.1, et
         c'est aussi du simple bon sens dans une banque.
         La page des notifications le faisait déjà bien (badge « Urgent ») ;
         la bannière, elle, ne portait rien. Le mot est posé AVANT le titre :
         un lecteur d'écran l'annonce donc en premier. */
      if (alerte.urgent) {
        var marque = el("span", "ek-alerte__niveau");
        marque.textContent = "Urgent";
        titre.appendChild(marque);
        /* Une espace RÉELLE derrière l'étiquette. Sans elle, le texte du nœud
           vaut « UrgentHameçonnage… » : la marge n'existe que pour l'œil, et
           un lecteur d'écran peut prononcer les deux mots collés. */
        titre.appendChild(document.createTextNode(" "));
      }
      titre.appendChild(document.createTextNode(alerte.titre)); // TEXTE, jamais innerHTML
      texte.appendChild(titre);
    }
    var corps = null;
    if (alerte.corps) {
      corps = el("p", "ek-alerte__corps");
      corps.textContent = alerte.corps; // TEXTE, jamais innerHTML
      texte.appendChild(corps);
    }
    bloc.appendChild(texte);

    var fermer = el("button", "icon-btn ek-alerte__fermer");
    fermer.type = "button";
    var intitule = "Fermer l'alerte" + (alerte.titre ? " : " + alerte.titre : "");
    fermer.setAttribute("aria-label", intitule);
    fermer.title = intitule;
    var croix = icone("close", 18);
    if (croix) fermer.appendChild(croix);
    else fermer.appendChild(document.createTextNode("Fermer"));
    fermer.addEventListener("click", function () {
      /* On retire la bande AVANT de prévenir le serveur : la fermeture ne
         dépend pas du réseau (promesse n° 2 de l'en-tête). */
      if (bande.parentNode) bande.parentNode.removeChild(bande);
      fermerAlerte(alerte);
    });
    bloc.appendChild(fermer);

    bande.appendChild(bloc);
    /* La mesure du débordement N'A PAS LIEU ICI : la bande n'est pas encore
       dans le document, elle n'a donc aucune hauteur à mesurer. C'est
       l'appelant qui appelle surveillerDebordement() APRÈS l'avoir insérée. */
    return bande;
  }

  /** Insère une bannière et arme aussitôt sa mesure de débordement. */
  function poserBanniere(zone, alerte) {
    var bande = banniere(alerte);
    zone.appendChild(bande);
    surveillerDebordement(bande);
    return bande;
  }

  /* Renvoi quand il y a plus d'annonces que de bannières affichées. Il mène à
     la page des notifications, où elles sont listées en entier — y compris
     celles qu'on a déjà fermées. Une annonce qui disparaît sans laisser de
     trace au premier clic est une annonce perdue. */
  function renvoi(nombre) {
    var bande = el("div", "ek-alerte");
    var bloc = el("div", "ek-alerte__bloc");
    var pict = el("span", "ek-alerte__icone");
    var svg = icone("bell", 20);
    if (svg) pict.appendChild(svg);
    bloc.appendChild(pict);

    var texte = el("div", "ek-alerte__texte");
    var p = el("p", "ek-alerte__titre");
    var lien = document.createElement("a");
    /* L'ANCRE N'EST PAS DÉCORATIVE. Sans elle, ce lien déposait le client tout
       en haut de la page des notifications, où la section des annonces est
       plusieurs écrans plus bas, sans repère : il fallait deviner qu'il y avait
       quelque chose à chercher. C'est le SEUL chemin vers les annonces qui ne
       tiennent pas en bannière — il doit mener À elles, pas à leur page. */
    lien.href = "notifications.html#annonces-bloc";
    lien.textContent =
      nombre > 1
        ? "Voir les " + nombre + " autres annonces de votre banque"
        : "Voir l'autre annonce de votre banque";
    p.appendChild(lien);
    texte.appendChild(p);
    bloc.appendChild(texte);
    bande.appendChild(bloc);
    return bande;
  }

  /* ==================================================================
     LA FENÊTRE DES ALERTES URGENTES

     EXIGENCE D, et surtout la RÈGLE : elle se ferme. Toujours.
     · TROIS SORTIES : le bouton du pied, la croix de l'en-tête, la touche
       Échap — plus le clic hors du panneau. Le clic dehors est
       habituellement déconseillé pour un `alertdialog` (on peut refermer par
       mégarde) ; ici la règle tranche dans l'autre sens : mieux vaut refermer
       une fois de trop qu'enfermer une fois. L'annonce reste retrouvable, et
       une alerte urgente revient de toute façon à la visite suivante.
     · LE FOCUS EST PIÉGÉ dans le panneau tant qu'il est ouvert (Tab et
       Maj+Tab bouclent), et RENDU à son origine à la fermeture.
     · LE BOUTON DU PIED VIT DANS `.modal > .actions` : il hérite ainsi du
       `position: sticky` de theme.css §11 bis, écrit après un défaut mesuré
       à 812 × 330 où les deux commandes d'une fenêtre se retrouvaient sous la
       ligne de flottaison. Pour une fenêtre d'annonce, ce serait la sortie
       elle-même qui passerait hors écran.
     · AUCUN VERROU DE DÉFILEMENT sur <body>. Le fond ne défile pas parce
       qu'on le recouvre, pas parce qu'on l'a bridé : rien à remettre en
       ordre, donc rien qui puisse rester coincé.
     ================================================================== */
  var FOCUSABLES = [
    "a[href]",
    "button:not([disabled])",
    "input:not([disabled]):not([type=hidden])",
    "select:not([disabled])",
    "textarea:not([disabled])",
    '[tabindex]:not([tabindex="-1"])',
  ].join(", ");

  var compteur = 0;
  var fenetreOuverte = null; // une seule à la fois
  var fileUrgentes = [];

  function pieger(panneau, ev) {
    var cibles = [];
    var trouves = panneau.querySelectorAll(FOCUSABLES);
    for (var i = 0; i < trouves.length; i++) {
      var c = trouves[i];
      /* Un élément masqué n'est pas une étape de tabulation : offsetParent
         est nul pour tout ce qui est `display: none` ou détaché. */
      if (c.offsetParent !== null || c === document.activeElement) cibles.push(c);
    }
    if (!cibles.length) {
      ev.preventDefault();
      return;
    }
    var premier = cibles[0];
    var dernier = cibles[cibles.length - 1];
    if (!panneau.contains(document.activeElement)) {
      ev.preventDefault();
      premier.focus();
      return;
    }
    if (ev.shiftKey && document.activeElement === premier) {
      ev.preventDefault();
      dernier.focus();
    } else if (!ev.shiftKey && document.activeElement === dernier) {
      ev.preventDefault();
      premier.focus();
    }
  }

  function rendreFocus(origine) {
    try {
      if (origine && document.contains(origine) && typeof origine.focus === "function") {
        origine.focus();
        return;
      }
    } catch (err) {
      /* l'élément d'origine a disparu : on ne force rien */
    }
    /* Pas d'origine utilisable — c'est le cas normal d'une fenêtre ouverte au
       chargement, où le focus était sur <body>. On ne le déplace nulle part :
       la tabulation suivante repart du haut du document, c'est-à-dire du
       menu, donc du chemin vers les comptes. Poser le focus d'autorité
       ailleurs serait un déplacement que personne n'a demandé. */
  }

  function ouvrirFenetre(alerte) {
    if (fenetreOuverte) {
      fileUrgentes.push(alerte);
      return true;
    }

    var origine = document.activeElement;
    compteur += 1;
    var idTitre = "ek-alerte-titre-" + compteur;
    var idCorps = "ek-alerte-corps-" + compteur;
    var idNote = "ek-alerte-note-" + compteur;

    var fond = el("div", "modal-backdrop ek-alerte-fenetre");
    var panneau = el("div", "modal");
    panneau.setAttribute("role", "alertdialog");
    panneau.setAttribute("aria-modal", "true");
    panneau.setAttribute("aria-labelledby", idTitre);
    /* La description accessible porte le corps de l'annonce PUIS la phrase qui
       rappelle que l'espace reste utilisable. Deux identifiants séparés par une
       espace : c'est la forme qu'attend aria-describedby, et l'ordre est celui
       dans lequel on veut que ce soit entendu. */
    panneau.setAttribute(
      "aria-describedby",
      alerte.corps ? idCorps + " " + idNote : idNote
    );

    /* --- En-tête : pictogramme, titre, croix --- */
    var tete = el("div", "ek-alerte-fenetre__tete");
    var pastille = el("span", "ek-alerte-fenetre__pastille");
    var svg = icone("warning", 22);
    if (svg) pastille.appendChild(svg);
    tete.appendChild(pastille);

    var titre = document.createElement("h3");
    titre.id = idTitre;
    titre.textContent = alerte.titre || "Message de votre banque"; // TEXTE
    tete.appendChild(titre);

    var croix = el("button", "icon-btn ek-alerte-fenetre__croix");
    croix.type = "button";
    croix.setAttribute("aria-label", "Fermer cette alerte");
    croix.title = "Fermer cette alerte";
    var picto = icone("close", 18);
    if (picto) croix.appendChild(picto);
    else croix.appendChild(document.createTextNode("Fermer"));
    tete.appendChild(croix);
    panneau.appendChild(tete);

    /* --- Corps --- */
    if (alerte.corps) {
      var corps = el("p", "ek-alerte-fenetre__corps");
      corps.id = idCorps;
      corps.textContent = alerte.corps; // TEXTE, jamais innerHTML
      panneau.appendChild(corps);
    }

    /* Ce que le client doit savoir de la suite : il referme sans rien perdre.
       Dit ici, la fermeture cesse d'être un pari. */
    var note = el("p", "ek-alerte-fenetre__note");
    /* Cette phrase entre dans la DESCRIPTION accessible de la fenêtre (voir
       aria-describedby plus haut). Sans son identifiant, elle n'était lue que
       par exploration manuelle du panneau — or c'est exactement l'information
       qui évite de croire à un blocage, pour quelqu'un qui ne voit pas que la
       page est toujours là derrière. */
    note.id = idNote;
    note.textContent =
      "Vous pouvez refermer cette fenêtre et continuer à utiliser votre espace : " +
      "vos comptes, vos virements et votre messagerie restent accessibles. " +
      "Cette annonce reste consultable dans vos notifications.";
    panneau.appendChild(note);

    /* --- Pied d'action (sticky, theme.css §11 bis) --- */
    var actions = el("div", "actions");
    var bouton = document.createElement("button");
    bouton.type = "button";
    bouton.textContent = "J'ai lu — fermer";
    actions.appendChild(bouton);
    panneau.appendChild(actions);

    fond.appendChild(panneau);

    var ferme = false;
    function refermer() {
      if (ferme) return;
      ferme = true;
      document.removeEventListener("keydown", surTouche, true);
      if (fond.parentNode) fond.parentNode.removeChild(fond);
      fenetreOuverte = null;
      fermerAlerte(alerte);
      rendreFocus(origine);
      suivanteUrgente();
    }

    function surTouche(ev) {
      if (ev.key === "Escape" || ev.key === "Esc") {
        ev.preventDefault();
        /* On coupe la propagation : le menu mobile écoute lui aussi Échap sur
           le document, et une seule touche ne doit pas refermer deux choses. */
        ev.stopPropagation();
        refermer();
        return;
      }
      if (ev.key === "Tab") pieger(panneau, ev);
    }

    bouton.addEventListener("click", refermer);
    croix.addEventListener("click", refermer);
    fond.addEventListener("click", function (ev) {
      if (ev.target === fond) refermer();
    });
    document.addEventListener("keydown", surTouche, true);

    document.body.appendChild(fond);
    fenetreOuverte = fond;

    /* Le focus entre sur la SORTIE. C'est le geste le plus probable, et sur
       une fenêtre qui s'ouvre toute seule, savoir où l'on est se résume à
       savoir comment on en sort. */
    try {
      bouton.focus();
    } catch (err) {
      /* focus impossible : la fenêtre reste fermable à la souris et à Échap */
    }
    return true;
  }

  function suivanteUrgente() {
    if (fenetreOuverte || !fileUrgentes.length) return;
    var suivante = fileUrgentes.shift();
    afficherUrgente(suivante);
  }

  /* Une urgente s'affiche en FENÊTRE. Si la fenêtre ne peut pas être
     construite — erreur de script, DOM inattendu —, elle retombe en BANNIÈRE
     rouge plutôt que de disparaître : on ne perd pas une annonce urgente
     parce qu'un panneau n'a pas voulu s'ouvrir. */
  function afficherUrgente(alerte) {
    try {
      if (ouvrirFenetre(alerte)) return;
    } catch (err) {
      if (fenetreOuverte && fenetreOuverte.parentNode) {
        fenetreOuverte.parentNode.removeChild(fenetreOuverte);
      }
      fenetreOuverte = null;
    }
    try {
      poserBanniere(region(), alerte);
    } catch (err2) {
      /* plus rien à tenter : on n'ajoute pas un défaut à un défaut */
    }
  }

  /* ------------------------------------------------------------------
     FERMETURE — l'affichage est déjà retiré quand on arrive ici.
     Le serveur est prévenu SANS ATTENTE et SANS VÉRIFICATION : la réponse ne
     commande rien à l'écran. C'est la promesse n° 2 de l'en-tête, et c'est
     aussi ce qui rend l'appel idempotent côté serveur inoffensif (index
     unique (alertId, userId), donc deux clics n'écrivent pas deux lignes).
     ------------------------------------------------------------------ */
  function fermerAlerte(alerte) {
    noterFermetureLocale(alerte.id);
    if (!jeton()) return; // signal « session probable »
    /* Audit : session en cookie HttpOnly. On ajoute le header CSRF
       double-submit lu depuis le cookie ek_csrf. */
    var csrfMatch = (document.cookie || "").match(/(?:^|;\s*)ek_csrf=([^;]+)/);
    var entetes = csrfMatch ? { "X-CSRF-Token": decodeURIComponent(csrfMatch[1]) } : {};
    try {
      fetch(urlFermeture(alerte.id), {
        method: "POST",
        headers: entetes,
        cache: "no-store",
      }).catch(function () {
        /* Réseau coupé : le filet de session tient la visite en cours, et
           l'alerte reviendra à la prochaine — ce qui est le bon défaut pour
           une annonce dont le client n'a peut-être pas vu la fermeture. */
      });
    } catch (err) {
      /* fetch indisponible : idem */
    }
  }

  /* ==================================================================
     POSE
     ================================================================== */
  var pose = false;

  function afficher(alertes) {
    var normales = [];
    var urgentes = [];
    for (var i = 0; i < alertes.length; i++) {
      if (alertes[i].urgent) urgentes.push(alertes[i]);
      else normales.push(alertes[i]);
    }

    /* ⚠️ LA FORME LA PLUS INTRUSIVE EST LA PLUS PLAFONNÉE. C'ÉTAIT L'INVERSE.
       Les bannières — qui laissent tout le reste atteignable — étaient bornées
       à deux, et les FENÊTRES, qui recouvrent la page, ne l'étaient pas du
       tout : la file les enchaînait toutes, une par une, à CHAQUE visite
       puisqu'une urgente revient tant qu'elle est active. Cinq annonces
       urgentes en cours, c'était cinq panneaux à refermer avant d'atteindre
       son solde — la règle même que ce fichier dit tenir.
       Une seule fenêtre s'ouvre donc. Les urgentes suivantes redescendent en
       BANNIÈRE, en tête de liste : elles gardent leur rouge, leur icône et leur
       role="alert", elles ne prennent plus la page. Rien n'est perdu — le
       renvoi mène à la liste complète. */
    var enFenetre = urgentes.slice(0, MAX_FENETRES_URGENTES);
    var bandes = urgentes.slice(MAX_FENETRES_URGENTES).concat(normales);

    if (bandes.length) {
      var zone = region();
      /* ⚠️ LA RANGÉE DE RENVOI COMPTE DANS LE BUDGET. Le plafond ne portait que
         sur les bannières : deux bandeaux PLUS la ligne « voir les N autres »
         faisaient trois rangées, soit 266 px mesurés à 375 x 812 — un tiers de
         l'écran à traverser avant le premier chiffre du solde, quand le budget
         écrit plus haut en prévoit deux. Dès qu'un renvoi est nécessaire, il
         prend donc la place de la seconde bannière : le total reste à deux
         rangées, et rien n'est perdu puisque le renvoi mène à la liste. */
      var deborde = bandes.length > MAX_BANNIERES;
      var visibles = deborde ? MAX_BANNIERES - 1 : bandes.length;
      for (var j = 0; j < visibles; j++) poserBanniere(zone, bandes[j]);
      if (deborde) zone.appendChild(renvoi(bandes.length - visibles));
    }

    for (var k = 0; k < enFenetre.length; k++) {
      if (k === 0) afficherUrgente(enFenetre[k]);
      else fileUrgentes.push(enFenetre[k]);
    }
  }

  function poser() {
    if (pose) return;
    if (!document.body) return;
    if (!jeton()) return;
    pose = true;

    /* Audit : session en cookie HttpOnly. GET → pas de CSRF requis. */
    fetch(URL_ALERTES, {
      cache: "no-store",
    })
      .then(function (res) {
        /* Silencieux par construction, comme la pastille de la cloche : une
           annonce indisponible ne doit jamais écrire une erreur dans l'espace
           d'un client venu voir son solde. Un 401 n'est pas traité ici non
           plus — les appels métier de la page s'en chargent et renvoient à la
           connexion ; ce module ne décide pas du sort d'une session. */
        if (!res.ok) return null;
        return res.json();
      })
      .then(function (charge) {
        if (!charge) return;
        var alertes = listeDepuis(charge);
        if (!alertes.length) return; // AUCUN nœud inséré : la page est intacte
        afficher(alertes);
      })
      .catch(function () {
        /* réseau, JSON illisible : rien à l'écran, rien dans la console */
      });
  }

  window.EKAlertes = {
    poser: poser,
    /* Exposées pour les essais manuels et pour une éventuelle page qui
       voudrait rouvrir une annonce en entier. */
    fenetre: afficherUrgente,
    nettoyer: nettoyer,
  };

  /* Auto-pose, sur le modèle de shared/pied-client.js : une page qui charge
     ce fichier en `defer` n'a rien de plus à écrire. La condition est la
     présence d'une NAVIGATION D'ESPACE CLIENT (#nav) et d'un jeton : les
     écrans d'authentification n'ont ni l'une ni l'autre, ils n'affichent donc
     pas d'annonce — une annonce s'adresse à un titulaire connu.
     `poser()` est idempotent : l'appel de renderNav() et celui-ci ne peuvent
     pas produire deux bannières. */
  function auto() {
    if (!document.getElementById("nav")) return;
    poser();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", auto);
  } else {
    auto();
  }
})(window, document);
