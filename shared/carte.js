/* ==========================================================================
   OpenBanking — LE VISUEL DE LA CARTE BANCAIRE (moteur partagé)
   --------------------------------------------------------------------------
   Jumeau de /shared/carte.css. Il porte les LISTES BLANCHES (état, gamme,
   format), les libellés français et la construction du dessin de la carte.

   POURQUOI PARTAGÉ
   Ces quatre listes blanches vivaient dans client-app/cards.html. Le tableau
   de bord affiche maintenant la même carte : recopier les listes, c'est
   accepter qu'un état ajouté côté serveur soit traduit sur un écran et affiché
   en capitales anglaises sur l'autre. Une seule source, deux consommateurs.

   ══════════════════════════════════════════════════════════════════════════
   CE QUI NE DOIT JAMAIS ÊTRE DESSINÉ ICI
   ══════════════════════════════════════════════════════════════════════════
   Ce module ne connaît QUE la projection de GET /api/client/cards :
   id, accountId, last4, holderName, expiryMonth, expiryYear, status, tier,
   format, requestedAt, decidedAt, decisionNote.

   LE NUMÉRO COMPLET ET LE CVV N'Y SONT PAS, ET NE DOIVENT PAS Y ENTRER.
   Ils ne sortent que de POST /api/client/cards/:id/reveal, à la demande
   explicite du titulaire et sur une carte ACTIVE seulement. `creerVisuel()`
   pose donc TOUJOURS le numéro masqué (« •••• •••• •••• 1234 ») et laisse le
   champ CVV vide et `hidden`. C'est ensuite client-app/cards.html — et elle
   seule — qui y écrit les valeurs révélées, en mémoire, pour 60 secondes.
   Un écran qui appelle `creerVisuel()` n'a par construction aucun moyen
   d'afficher un PAN : il n'en reçoit pas.

   TENUE DU CODE
   · Aucune donnée d'API n'est jamais posée en innerHTML : tout en
     createElement + textContent (les libellés viennent du serveur).
   · Aucune valeur d'API n'est concaténée dans un nom de classe : chaque
     correspondance passe par une liste blanche, et une valeur inconnue
     retombe sur un rendu neutre plutôt que sur une classe inexistante.
   ========================================================================== */

(function () {
  "use strict";

  /* ------------------------------------------------------------------------
     ÉTAT → étiquette FRANÇAISE, par liste blanche.
     Le titulaire ne doit JAMAIS lire un code technique en anglais sur sa
     carte : le repli « || s » d'origine affichait « NOT_ACTIVATED » en
     capitales dès qu'un état était ajouté côté serveur sans passer ici.
     Un état inconnu retombe donc sur une mention neutre et prudente — on ne
     prétend pas qu'une carte marche quand on ne sait pas ce qu'elle est.
     ------------------------------------------------------------------------ */
  var LIBELLE_ETAT = {
    PENDING: "En attente",
    ACTIVE: "Active",
    BLOCKED: "Bloquée",
    REJECTED: "Rejetée",
    /* Carte ÉMISE mais pas encore mise en service : elle porte un numéro,
       et ce numéro ne se consulte pas encore. */
    NOT_ACTIVATED: "Non activée",
  };

  function possede(objet, cle) {
    return Object.prototype.hasOwnProperty.call(objet, cle);
  }

  function statusLabel(s) {
    return possede(LIBELLE_ETAT, s) ? LIBELLE_ETAT[s] : "Indisponible";
  }

  /* ÉTAT → classe CSS, par LISTE BLANCHE, comme la gamme et le format.
     La valeur vient de l'API : elle n'est jamais concaténée telle quelle
     dans un nom de classe. Un état inconnu ne pose aucune classe — la carte
     garde son visuel par défaut plutôt qu'une classe inexistante. */
  var CLASSE_ETAT = {
    PENDING: "is-pending",
    ACTIVE: "is-active",
    BLOCKED: "is-blocked",
    REJECTED: "is-rejected",
    NOT_ACTIVATED: "is-not_activated",
  };
  function classeEtat(s) {
    return possede(CLASSE_ETAT, s) ? CLASSE_ETAT[s] : "";
  }
  /* Le badge, lui, porte le même mot SANS le préfixe « is- » : c'est la
     convention de shared/theme.css (.badge.pending, .badge.not_activated…). */
  function classeBadge(s) {
    var c = classeEtat(s);
    return c ? c.slice(3) : "";
  }

  /* GAMME → classe CSS, par LISTE BLANCHE.
     La valeur vient de l'API : on ne la concatène jamais dans un nom de
     classe. Une gamme inconnue (ancienne carte, valeur ajoutée côté serveur
     sans mise à jour de cette page) retombe silencieusement sur le visuel
     standard, plutôt que de produire une classe inexistante. */
  var CLASSE_GAMME = {
    STANDARD: "",                      // le vert par défaut de .bank-card
    GOLD: "bank-card--gold",
    PREMIUM: "bank-card--premium",
    BLACK: "bank-card--black",
  };
  function classeGamme(tier) {
    return possede(CLASSE_GAMME, tier) ? CLASSE_GAMME[tier] : "";
  }
  var LIBELLE_GAMME = { STANDARD: "Standard", GOLD: "Gold", PREMIUM: "Premium", BLACK: "Black" };
  function libelleGamme(tier) {
    return possede(LIBELLE_GAMME, tier) ? LIBELLE_GAMME[tier] : "Standard";
  }

  /* FORMAT → classe CSS, par LISTE BLANCHE, exactement comme la gamme.
     Une valeur inconnue (ancienne carte, format ajouté côté serveur sans
     mise à jour de cette page) retombe sur « virtuelle » : c'est ce que sont
     toutes les cartes déjà émises, et c'est aussi la valeur par défaut de la
     colonne — on ne fait donc jamais croire à un objet qui n'existe pas. */
  var CLASSE_FORMAT = {
    VIRTUAL: "bank-card--virtual",
    PHYSICAL: "bank-card--physical",
  };
  function classeFormat(format) {
    return possede(CLASSE_FORMAT, format) ? CLASSE_FORMAT[format] : CLASSE_FORMAT.VIRTUAL;
  }
  function libelleFormat(format) {
    return format === "PHYSICAL" ? "Physique" : "Virtuelle";
  }
  /* Phrase complète pour une ligne de notes. L'étiquette posée SUR la carte
     est courte par nécessité de place ; celle-ci se lit seule. */
  function phraseFormat(format) {
    return format === "PHYSICAL" ? "Carte physique" : "Carte virtuelle";
  }

  /* ------------------------------------------------------------------------
     POURQUOI CETTE CARTE NE LIVRE PAS SON NUMÉRO.
     Sur une carte « non activée », le bouton « Afficher mes informations »
     est absent — l'API le refuserait de toute façon (POST
     /api/client/cards/:id/reveal exige ACTIVE). Une absence muette laisse le
     titulaire chercher un bouton qui n'existe pas : on lui écrit donc ce
     qu'il en est et ce qui va se passer.

     C'EST ICI, ET NULLE PART AILLEURS, QUE LE FORMAT SE LIT AVEC L'ÉTAT.
     Le format ne COMMANDE rien (une carte physique déjà émise reste active) :
     il change seulement la phrase. Une carte physique arrive par la poste,
     une carte virtuelle est mise en service par le conseiller. Un seul
     statut, deux libellés.
     ------------------------------------------------------------------------ */
  function phraseAttente(c) {
    if (!c || c.status !== "NOT_ACTIVATED") return "";
    return c.format === "PHYSICAL"
      ? "Carte non activée — elle vous parvient par courrier ; son numéro complet sera consultable ici dès que votre conseiller aura confirmé l'activation"
      : "Carte non activée — votre conseiller doit encore la mettre en service ; son numéro complet sera consultable ici dès que l'activation sera confirmée";
  }

  /* ------------------------------------------------------------------------
     PHRASE D'ÉTAT COMPLÈTE — « dire ce qu'on est », pour TOUS les états.

     Différence assumée avec phraseAttente() ci-dessus : sur « Mes cartes »,
     la ligne de notes énumère déjà le format, la gamme et la date de demande,
     et l'écran entier parle des cartes — seule l'attente y demandait une
     explication. Sur le TABLEAU DE BORD, la carte est posée à côté d'un solde
     et le titulaire ne vient pas pour elle : une carte éteinte sans un mot
     ressemble à une panne d'affichage. Chaque état y écrit donc ce qu'il est
     et ce qu'il implique, et le silence est réservé à la seule carte qui
     marche.

     Rend "" pour ACTIVE : une carte utilisable n'a rien à expliquer.
     ------------------------------------------------------------------------ */
  function phraseEtat(c) {
    if (!c) return "";
    if (c.status === "ACTIVE") return "";
    if (c.status === "NOT_ACTIVATED") return phraseAttente(c);
    if (c.status === "PENDING") {
      return "Demande de carte en cours d'examen : elle sera émise après validation par votre conseiller.";
    }
    if (c.status === "BLOCKED") {
      return "Carte bloquée : elle ne peut plus servir à payer. Contactez votre conseiller pour en connaître le motif ou en demander une nouvelle.";
    }
    if (c.status === "REJECTED") {
      return "Demande de carte refusée : aucune carte n'a été émise. Votre conseiller peut vous en expliquer le motif.";
    }
    /* État inconnu de cette page : on ne prétend NI qu'elle marche, NI
       qu'elle est sanctionnée. On dit ce qu'on sait, c'est-à-dire rien. */
    return "État de carte non reconnu par cet écran : consultez la page « Mes cartes » ou votre conseiller.";
  }

  /** Numéro masqué. Le SEUL numéro que ce module sache écrire. */
  function numeroMasque(last4) {
    return last4 ? "•••• •••• •••• " + last4 : "•••• •••• •••• ••••";
  }

  /** Expiration lisible, ou « ••/•• » tant qu'elle n'est pas connue. */
  function expiration(c) {
    if (!c || !c.expiryMonth) return "••/••";
    return String(c.expiryMonth).padStart(2, "0") + "/" + String(c.expiryYear).slice(-2);
  }

  /* ------------------------------------------------------------------------
     CARTE À METTRE EN AVANT quand un compte en porte plusieurs.
     Le tableau de bord n'a la place que d'UNE carte par compte : il montre
     celle qui sert, jamais une carte rejetée pendant qu'une carte active
     dort à côté. Les autres sont annoncées en toutes lettres et renvoyées à
     la page « Mes cartes » — on ne les cache pas, on les diffère.
     ------------------------------------------------------------------------ */
  var RANG_ETAT = { ACTIVE: 0, NOT_ACTIVATED: 1, PENDING: 2, BLOCKED: 3, REJECTED: 4 };
  function rang(c) {
    return c && possede(RANG_ETAT, c.status) ? RANG_ETAT[c.status] : 5;
  }
  function carteAMettreEnAvant(cartes) {
    if (!cartes || !cartes.length) return null;
    var meilleure = cartes[0];
    for (var i = 1; i < cartes.length; i++) {
      if (rang(cartes[i]) < rang(meilleure)) meilleure = cartes[i];
    }
    return meilleure;
  }

  /* ------------------------------------------------------------------------
     CONSTRUCTION DU DESSIN
     ------------------------------------------------------------------------ */

  function el(tag, className, texte) {
    var n = document.createElement(tag);
    if (className) n.className = className;
    if (texte !== undefined && texte !== null) n.textContent = texte;
    return n;
  }

  /**
   * Construit le visuel d'une carte.
   *
   * @param {object} c      ligne de GET /api/client/cards (jamais de PAN/CVV).
   * @param {object} [opts] { compact: bool, titulaire: string }
   *   · compact  : variante réduite du tableau de bord.
   *   · titulaire: nom de repli quand la carte n'en porte pas encore.
   * @returns {HTMLElement} <article class="bank-card">…</article>
   */
  function creerVisuel(c, opts) {
    var o = opts || {};
    var carte = c || {};

    var art = el("article", "bank-card");
    if (o.compact) art.classList.add("bank-card--compact");
    // La gamme se pose AVANT l'état : une carte bloquée doit rester éteinte.
    var gamme = classeGamme(carte.tier);
    if (gamme) art.classList.add(gamme);
    // Le format ne touche NI le fond NI la teinte : il n'ajoute qu'un liseré
    // ou un symbole. Il peut donc se poser après la gamme sans l'écraser.
    art.classList.add(classeFormat(carte.format));
    var etat = classeEtat(carte.status);
    if (etat) art.classList.add(etat);

    // --- En-tête : marque + étiquettes -----------------------------------
    var head = el("div", "bank-card-head");

    var mark = el("span", "bank-card-mark");
    var logo = document.createElement("img");
    logo.className = "bank-card-logo";
    logo.setAttribute("data-ek", "card-logo");
    logo.setAttribute("alt", "");
    logo.style.display = "none";
    mark.appendChild(logo);
    /* Logotype texte écrit en dur : si la configuration de marque n'arrive
       jamais, la carte reste signée. site-config.js le remplace le cas
       échéant (contrat data-ek="brand"). */
    var brand = el("span", "bank-card-brand");
    brand.setAttribute("data-ek", "brand");
    brand.appendChild(document.createTextNode("EK"));
    brand.appendChild(el("span", null, "BANKING"));
    mark.appendChild(brand);
    head.appendChild(mark);

    var flags = el("span", "bank-card-flags");
    // Mention du format, en toutes lettres et lisible par une synthèse vocale.
    var formatEl = el("span", "bank-card-format", libelleFormat(carte.format));
    formatEl.setAttribute("data-slot", "format");
    formatEl.setAttribute("aria-label", phraseFormat(carte.format));
    flags.appendChild(formatEl);

    var badge = el("span", "badge", statusLabel(carte.status));
    badge.setAttribute("data-slot", "status");
    var badgeEtat = classeBadge(carte.status);
    if (badgeEtat) badge.classList.add(badgeEtat);
    flags.appendChild(badge);
    head.appendChild(flags);
    art.appendChild(head);

    // --- Puce et sans contact (décoratifs) --------------------------------
    var chipline = el("span", "bank-card-chipline");
    var chip = el("span", "bank-card-chip");
    chip.setAttribute("aria-hidden", "true");
    var contactless = el("span", "bank-card-contactless");
    contactless.setAttribute("aria-hidden", "true");
    chipline.appendChild(chip);
    chipline.appendChild(contactless);
    art.appendChild(chipline);

    // --- Numéro : TOUJOURS masqué à la construction -----------------------
    var numero = el("div", "bank-card-number", numeroMasque(carte.last4));
    numero.setAttribute("data-slot", "number");
    art.appendChild(numero);

    // --- Pied : titulaire, CVV (vide et masqué), expiration ---------------
    var foot = el("div", "bank-card-foot");

    var champTitulaire = el("div", "bank-card-field");
    champTitulaire.appendChild(el("span", "bank-card-key", "Titulaire"));
    var titulaire = el("span", "bank-card-val", carte.holderName || o.titulaire || "Titulaire");
    titulaire.setAttribute("data-slot", "holder");
    champTitulaire.appendChild(titulaire);
    foot.appendChild(champTitulaire);

    /* Le champ CVV est construit VIDE et `hidden`. Il n'existe que pour que
       client-app/cards.html ait où écrire après un /reveal explicite : ce
       module ne reçoit jamais de CVV et n'en écrit donc jamais. */
    var champCvv = el("div", "bank-card-field");
    champCvv.setAttribute("data-slot", "cvv-field");
    champCvv.hidden = true;
    champCvv.appendChild(el("span", "bank-card-key", "CVV"));
    var cvv = el("span", "bank-card-val num");
    cvv.setAttribute("data-slot", "cvv");
    champCvv.appendChild(cvv);
    foot.appendChild(champCvv);

    var champExpire = el("div", "bank-card-field");
    champExpire.appendChild(el("span", "bank-card-key", "Expire fin"));
    var expire = el("span", "bank-card-val num", expiration(carte));
    expire.setAttribute("data-slot", "expiry");
    champExpire.appendChild(expire);
    foot.appendChild(champExpire);

    art.appendChild(foot);
    return art;
  }

  /**
   * Marque imprimée sur les cartes d'un sous-arbre.
   * Les cartes sont injectées après coup : on ré-applique le contrat data-ek,
   * puis on bascule .has-logo sur les marques dont l'<img data-ek="card-logo">
   * a réellement reçu une source (cardLogoUrl renseigné). Sinon — API muette
   * ou cardLogoUrl nul — l'image reste masquée et le logotype texte, écrit en
   * dur, reste affiché.
   */
  function appliquerMarque(root) {
    if (!root || typeof root.querySelectorAll !== "function") return;
    if (window.EKSite && typeof window.EKSite.apply === "function") {
      try { window.EKSite.apply(root); } catch (err) { /* la marque n'emporte pas la page */ }
    }
    var marques = root.querySelectorAll(".bank-card-mark");
    for (var i = 0; i < marques.length; i++) {
      var img = marques[i].querySelector(".bank-card-logo");
      var visible = !!(img && img.getAttribute("src") && img.style.display !== "none");
      marques[i].classList.toggle("has-logo", visible);
    }
  }

  window.EKCarte = {
    LIBELLE_ETAT: LIBELLE_ETAT,
    statusLabel: statusLabel,
    classeEtat: classeEtat,
    classeBadge: classeBadge,
    classeGamme: classeGamme,
    libelleGamme: libelleGamme,
    classeFormat: classeFormat,
    libelleFormat: libelleFormat,
    phraseFormat: phraseFormat,
    phraseAttente: phraseAttente,
    phraseEtat: phraseEtat,
    numeroMasque: numeroMasque,
    expiration: expiration,
    carteAMettreEnAvant: carteAMettreEnAvant,
    creerVisuel: creerVisuel,
    appliquerMarque: appliquerMarque,
  };
})();
