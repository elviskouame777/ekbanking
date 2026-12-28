/* ==========================================================================
   OpenBanking — COUCHE DE CONFIGURATION PARTAGÉE DU FRONTEND
   Fichier : /shared/site-config.js
   Chargement : <script src="/shared/site-config.js" defer></script>
                (fonctionne aussi bien dans <head> avec defer qu'en fin de <body>)

   RÔLE
   Récupère UNE SEULE FOIS /api/site-config et applique automatiquement la
   marque (nom, logo, favicon, titre), le pied de page et les mentions légales
   à tous les éléments porteurs d'un attribut data-ek. Aucune page n'a plus
   besoin de coder ces valeurs en dur, ni d'écrire la moindre ligne de JS.

   JavaScript classique : PAS de module ES, PAS d'import/export.
   Ne dépend d'aucune autre bibliothèque (ni app.js, ni theme.css).

   --------------------------------------------------------------------------
   CONTRAT data-ek — LISTE COMPLÈTE DES ATTRIBUTS DISPONIBLES
   --------------------------------------------------------------------------
   Poser l'attribut sur l'élément suffit. Écrire une valeur de repli en dur
   dans le HTML est RECOMMANDÉ : si l'API est injoignable, cette valeur reste
   affichée telle quelle.

   data-ek="brand"
       Rendu du logotype en deux parties, sur n'importe quel élément
       (typiquement <a class="brand">) :
           préfixe (nœud texte) + <span>suffixe</span>
       C'est EXACTEMENT la structure attendue par .brand dans theme.css
       (`Open<span>Banking</span>`) : le préfixe hérite du 700 de .brand, le
       suffixe passe en menthe/400 via `.brand span`.
       ⚠️ Le préfixe est un NŒUD TEXTE, pas un <strong> : la règle globale
       `strong, b { font-weight: 600 }` de theme.css abaisserait la graisse
       du logotype de 700 à 600.
       PRÉSERVATION : les enfants <small> et <img> déjà présents dans
       l'élément sont conservés (l'<img> est replacée avant le texte, le
       <small> après). C'est vital côté /admin/ : la mention
       <small>ADMIN</small> pilote la topbar verte via `.topbar:has(.brand
       small)` — la perdre ferait basculer tout le back-office en thème client.
       Opération idempotente : ré-appliquer ne duplique rien.
       MODE « LOGO SEUL » (brand.logoDisplayMode === "logo_seul") : le préfixe
       et le suffixe ne sont plus DESSINÉS ; ils sont repliés dans un
       <span class="visually-hidden"> qui garde le nom dans l'arbre
       d'accessibilité — un logotype ne doit jamais devenir une image muette.
       Ce mode ne s'applique qu'aux éléments contenant une <img data-ek="logo">
       ET quand brand.logoUrl est renseigné : partout ailleurs le nom reste
       écrit, sinon la marque disparaîtrait de la page. Le <small> ADMIN, lui,
       revient dans tous les cas.

   data-ek="brand-full"
       Nom complet en texte simple (brand.full, ex. « OpenBanking »).
       À utiliser dans une phrase, jamais pour le logotype.

   data-ek="tagline"          → brand.tagline (accroche)
   data-ek="footer-text"      → footer.text
   data-ek="legal-notice"     → footer.legalNotice
   data-ek="contact-email"    → footer.contactEmail
   data-ek="contact-phone"    → footer.contactPhone
   data-ek="contact-address"  → footer.contactAddress
       Texte injecté via textContent. Si la donnée est absente, nulle ou vide,
       l'élément est MASQUÉ (display:none) — jamais laissé vide.
       Bonus : sur un <a>, contact-email pose href="mailto:…" et
       contact-phone pose href="tel:…" (espaces retirés).

   data-ek="logo"             → sur une <img> : src = brand.logoUrl,
                                alt = nom complet.
       Si logoUrl est nul, l'image est masquée et le rendu TEXTUEL de la
       marque reste visible (c'est le comportement voulu : le logo est un
       enrichissement, jamais un prérequis).

   data-ek="card-logo"        → sur une <img> : src = brand.cardLogoUrl,
                                alt = nom complet. Même règle de masquage.
       Destiné au visuel de carte bancaire de client-app/cards.html.

   AUTOMATISMES SANS ATTRIBUT (appliqués au document entier)
   · <title> : toute occurrence littérale de « OpenBanking » est remplacée par
     le nom complet configuré.
   · favicon : si brand.faviconUrl est renseigné, le <link rel="icon"> est mis
     à jour (créé s'il n'existe pas).
   · TAILLE DU LOGO : brand.logoHeightPx est posé sur la variable CSS
     `--ek-logo-h` de <html>. C'est shared/theme.css qui décide ensuite QUI la
     consomme — la barre de tête (.brand img) et le pied du site public
     (.foot-brand img). Aucun sélecteur n'est écrit ici : une seule valeur
     traverse, la mise en page reste entièrement dans la feuille de style.
     Le champ absent (serveur antérieur à ce réglage, ou API injoignable)
     ne pose RIEN : la valeur par défaut de theme.css — 28 px, la hauteur
     historique — reste en place.

   --------------------------------------------------------------------------
   API PUBLIQUE — window.EKSite
   --------------------------------------------------------------------------
   EKSite.ready          Promise résolue avec l'objet de configuration
                         ({brand, hero, images, footer}), ou avec null si
                         l'API est injoignable. NE REJETTE JAMAIS.
   EKSite.config         L'objet de configuration, ou null tant qu'il n'est
                         pas chargé (et définitivement null en cas d'échec).
   EKSite.onReady(cb)    Appelle cb(config) une fois la configuration chargée
                         (immédiatement si elle l'est déjà). Une exception
                         levée par cb est absorbée et n'empêche pas les
                         autres rappels.
   EKSite.apply(root)    Ré-applique le contrat data-ek à un sous-arbre —
                         à appeler après avoir injecté du DOM (ex. renderNav).
                         Sans effet tant que la configuration n'est pas là.
   EKSite.failed         true si la récupération a échoué (diagnostic).

   --------------------------------------------------------------------------
   TOLÉRANCE AUX PANNES — EXIGENCE DURE
   --------------------------------------------------------------------------
   Si /api/site-config est injoignable, lent ou renvoie n'importe quoi, la
   page reste PARFAITEMENT utilisable avec son contenu écrit en dur : aucune
   exception non attrapée, aucun écran blanc, aucune promesse rejetée.
   L'espace client et le back-office doivent fonctionner même si cette couche
   tombe entièrement.

   SÉCURITÉ
   Toute valeur venant de la base est posée avec textContent — JAMAIS
   innerHTML : les champs sont saisis par l'admin et ne doivent pas pouvoir
   injecter de HTML. Seule la structure préfixe/suffixe est construite ici,
   avec createElement/createTextNode. Les URL (logo, favicon) sont filtrées :
   seuls les chemins relatifs, http(s) et data:image/ sont acceptés.
   ========================================================================== */

(function (window, document) {
  "use strict";

  /* Double inclusion du script sur une même page : on ne refait rien. */
  if (window.EKSite && window.EKSite.ready) return;

  var ENDPOINT = "/api/site-config";
  var TIMEOUT_MS = 8000;      // au-delà, on abandonne et on garde le HTML en dur
  var PLACEHOLDER = "OpenBanking"; // jeton remplacé dans le <title>

  /* Bornes de la hauteur du logo. Le serveur les applique déjà deux fois
     (validation à l'écriture, bornage à la lecture — backend/src/lib/
     siteConfig.ts) ; on les réapplique ici parce que cette couche s'exécute
     aussi devant une réponse qu'on n'a pas fabriquée : serveur d'une autre
     version, mandataire qui réécrit du JSON, réponse tronquée. La barre de
     tête des trois frontends est trop facile à casser pour dépendre d'un seul
     verrou, et une valeur folle n'a ici aucun coût à repousser. */
  var LOGO_H_MIN = 16;
  var LOGO_H_MAX = 56;

  var callbacks = [];
  var applied = false;        // la première application a-t-elle eu lieu ?
  var livre = false;          // les rappels en attente ont-ils été servis ?

  var EKSite = {
    config: null,
    failed: false,
    ready: null,
    onReady: onReady,
    apply: apply
  };
  window.EKSite = EKSite;

  /* ── Langue et monnaie de la banque affichée ─────────────────────── */

  var LOCALES = { fr: "fr-FR", en: "en-GB", es: "es-ES", de: "de-DE", ar: "ar-u-nu-latn", el: "el-GR" };
  var VARIANTES = { "fr:CAD": "fr-CA", "fr:CHF": "fr-CH", "en:USD": "en-US", "en:CAD": "en-CA" };

  EKSite.currency = function () {
    var l = EKSite.config && EKSite.config.locale;
    return (l && l.currency) || null;
  };

  /** Format à passer à Intl : langue affichée, ajustée à la monnaie. */
  EKSite.locale = function (devise) {
    var l = EKSite.config && EKSite.config.locale;
    var imposee = l && !l.languageChoice && LOCALES[l.language] ? l.language : null;
    var choisie = null;
    try { choisie = window.localStorage.getItem("ekbanking:langue-active"); } catch (err) { /* ignoré */ }
    var langue = imposee || (LOCALES[choisie] ? choisie : null) ||
      (l && LOCALES[l.language] ? l.language : "fr");
    return VARIANTES[langue + ":" + (devise || EKSite.currency())] || LOCALES[langue];
  };

  /* Traductions : pour les pages publiques et l'espace client, pas pour
     l'administration. */
  function chargerTraductions(fini) {
    if (/^\/admin(\/|$)/.test(window.location.pathname)) { fini(); return; }
    var lancer = function () { window.EKI18n.init().then(fini, fini); };
    if (window.EKI18n) { lancer(); return; }
    var s = document.createElement("script");
    s.src = "/shared/i18n.js";
    s.onload = lancer;
    s.onerror = fini;
    document.head.appendChild(s);
  }

  /* Le serveur envoie la page masquée (classe ek-attente sur <html>). On la
     révèle une fois les feuilles du thème et le logo arrivés ; son propre délai
     de secours couvre tout ce qui ne répondrait pas. */
  function reveler() {
    var attendus = [];
    var i;
    var feuilles = document.querySelectorAll('link[rel="stylesheet"][id^="ek-"]');
    for (i = 0; i < feuilles.length; i++) {
      if (feuilles[i].id !== POLICE_LINK_ID && !feuilles[i].sheet) attendus.push(feuilles[i]);
    }
    var images = document.querySelectorAll('img[data-ek="logo"][src]');
    for (i = 0; i < images.length; i++) {
      if (!images[i].complete) attendus.push(images[i]);
    }

    var reste = attendus.length;
    function montrer() {
      var racine = document.documentElement;
      if (racine && racine.classList) racine.classList.remove("ek-attente");
    }
    if (!reste) { montrer(); return; }
    function un() { reste -= 1; if (reste === 0) montrer(); }
    for (i = 0; i < attendus.length; i++) {
      attendus[i].addEventListener("load", un, { once: true });
      attendus[i].addEventListener("error", un, { once: true });
    }
  }

  /* ----------------------------------------------------------------------
     Petits utilitaires
     ---------------------------------------------------------------------- */

  function isFilled(value) {
    return typeof value === "string" && value.trim() !== "";
  }

  function hide(el) {
    el.style.display = "none";
  }

  function show(el) {
    /* On ne rétablit que ce qu'on a nous-même masqué : si la page a posé un
       display volontaire (flex, grid…), il n'est pas écrasé. */
    if (el.style.display === "none") el.style.display = "";
  }

  /* Filtre d'URL : bloque javascript:, data:text/html et autres schémas
     exotiques. Accepte les chemins relatifs / racine, http(s) et data:image/. */
  function safeUrl(value) {
    if (!isFilled(value)) return null;
    var url = value.trim();
    if (/^(https?:)?\/\//i.test(url)) return url;
    if (/^data:image\//i.test(url)) return url;
    if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return null; // tout autre schéma
    return url;                                        // relatif ou /uploads/...
  }

  /* Nom complet, avec repli si le backend n'a pas renvoyé `full`. */
  function brandFull(cfg) {
    var brand = (cfg && cfg.brand) || {};
    if (isFilled(brand.full)) return brand.full.trim();
    var joined = (brand.prefix || "") + (brand.suffix || "");
    return isFilled(joined) ? joined : "";
  }

  /* Lecture défensive : cfg peut être null ou partiel. */
  function pick(cfg, group, key) {
    var section = cfg && cfg[group];
    if (!section || typeof section !== "object") return null;
    var value = section[key];
    return typeof value === "string" ? value : null;
  }

  /* Même lecture, pour une valeur NUMÉRIQUE. Renvoie null — et pas 0 — dès que
     la valeur manque ou n'est pas un nombre fini : l'appelant doit pouvoir
     distinguer « rien de configuré » de « configuré à zéro ». */
  function pickNumber(cfg, group, key) {
    var section = cfg && cfg[group];
    if (!section || typeof section !== "object") return null;
    var value = section[key];
    if (typeof value === "string" && value.trim() !== "") value = Number(value);
    if (typeof value !== "number" || !isFinite(value)) return null;
    return value;
  }

  /* ----------------------------------------------------------------------
     Rendu de la marque en deux parties
     ---------------------------------------------------------------------- */

  /**
   * Reconstruit le contenu de l'élément en : [<img> conservée]
   * + nœud texte(préfixe) + <span>suffixe</span> + [<small> conservés].
   * Idempotent, et sans innerHTML.
   *
   * @param {boolean} logoSeul  mode « logo seul » : le nom n'est plus DESSINÉ,
   *        mais il reste dans l'arbre d'accessibilité, replié dans un
   *        <span class="visually-hidden">. Un logotype ne doit jamais devenir
   *        une image muette pour un lecteur d'écran.
   *        C'est l'APPELANT qui décide de ce mode : lui seul sait, depuis la
   *        configuration, si un logo sera effectivement dessiné dans cet
   *        élément. Le déduire ici serait faux — l'<img> n'a pas encore reçu
   *        sa source au moment où l'on passe.
   */
  function renderBrand(el, prefix, suffix, logoSeul) {
    var kept = [];
    var node = el.firstChild;
    while (node) {
      /* On garde les <img> (logo) et les <small> (mention ADMIN) ; tout le
         reste — nœuds texte et <span> issus d'un rendu précédent — est
         reconstruit. */
      if (node.nodeType === 1 && (node.tagName === "IMG" || node.tagName === "SMALL")) {
        kept.push(node);
      }
      node = node.nextSibling;
    }

    while (el.firstChild) el.removeChild(el.firstChild);

    var i;
    for (i = 0; i < kept.length; i++) {
      if (kept[i].tagName === "IMG") el.appendChild(kept[i]);
    }

    if (logoSeul) {
      /* Le nom complet, hors écran mais présent pour les technologies
         d'assistance. .visually-hidden est déjà défini dans shared/theme.css. */
      var joined = (isFilled(prefix) ? prefix : "") + (isFilled(suffix) ? suffix : "");
      if (isFilled(joined)) {
        var cache = document.createElement("span");
        cache.className = "visually-hidden";
        cache.textContent = joined;
        el.appendChild(cache);
      }
    } else {
      if (isFilled(prefix)) el.appendChild(document.createTextNode(prefix));

      if (isFilled(suffix)) {
        var span = document.createElement("span");
        span.textContent = suffix;
        el.appendChild(span);
      }
    }

    /* Le <small> (mention ADMIN) revient TOUJOURS, quel que soit le mode :
       c'est lui qui pilote le thème vert de la topbar du back-office via
       `.topbar:has(.brand small)`. Le perdre ferait basculer tout l'admin en
       thème client. */
    for (i = 0; i < kept.length; i++) {
      if (kept[i].tagName === "SMALL") el.appendChild(kept[i]);
    }

    show(el);
  }

  /** Mode d'affichage de la marque publié par le serveur (brand.logoDisplayMode). */
  function estLogoSeul(cfg) {
    return pick(cfg, "brand", "logoDisplayMode") === "logo_seul";
  }

  /* ----------------------------------------------------------------------
     Application du contrat data-ek
     ---------------------------------------------------------------------- */

  function applyText(el, value) {
    if (!isFilled(value)) {
      hide(el);
      return false;
    }
    el.textContent = value;
    show(el);
    return true;
  }

  function applyImage(el, url, altText) {
    var safe = safeUrl(url);
    /* Le contrat ne vaut que pour une <img> : sur autre chose, on s'abstient
       plutôt que de fabriquer un rendu imprévisible. */
    if (!safe || !el.tagName || el.tagName !== "IMG") {
      hide(el);
      return;
    }
    el.setAttribute("src", safe);
    if (isFilled(altText)) el.setAttribute("alt", altText);
    show(el);
  }

  function applyElement(el, cfg, full) {
    var key = el.getAttribute("data-ek");
    if (!key) return;

    switch (key) {
      case "brand": {
        var brand = (cfg && cfg.brand) || {};
        var prefix = typeof brand.prefix === "string" ? brand.prefix : "";
        var suffix = typeof brand.suffix === "string" ? brand.suffix : "";
        /* Rien d'exploitable : on laisse le logotype écrit en dur intact. */
        if (!isFilled(prefix) && !isFilled(suffix)) return;

        /* « Logo seul » ne vaut que là où un logo sera EFFECTIVEMENT dessiné.
           On le déduit de la configuration et non de l'état du DOM : dans
           l'ordre du document, l'élément de marque est traité AVANT l'<img>
           qu'il contient — au moment où l'on passe ici, l'image n'a pas encore
           reçu sa source, et l'inspecter conclurait toujours « pas de logo ».
           Sur un élément de marque sans <img> (une mention dans un titre, par
           exemple), le texte reste écrit : sinon la marque y disparaîtrait. */
        var logoSeul =
          estLogoSeul(cfg) &&
          !!safeUrl(brand.logoUrl) &&
          typeof el.querySelector === "function" &&
          !!el.querySelector("img[data-ek='logo'], img[data-ek=\"logo\"]");

        renderBrand(el, prefix, suffix, logoSeul);
        break;
      }

      case "brand-full":
        if (isFilled(full)) applyText(el, full);
        break;

      case "tagline":
        applyText(el, pick(cfg, "brand", "tagline"));
        break;

      case "footer-text":
        applyText(el, pick(cfg, "footer", "text"));
        break;

      case "legal-notice":
        applyText(el, pick(cfg, "footer", "legalNotice"));
        break;

      case "contact-email": {
        var email = pick(cfg, "footer", "contactEmail");
        if (applyText(el, email) && el.tagName === "A") {
          el.setAttribute("href", "mailto:" + email.trim());
        }
        break;
      }

      case "contact-phone": {
        var phone = pick(cfg, "footer", "contactPhone");
        if (applyText(el, phone) && el.tagName === "A") {
          el.setAttribute("href", "tel:" + phone.replace(/[\s.]/g, ""));
        }
        break;
      }

      case "contact-address":
        applyText(el, pick(cfg, "footer", "contactAddress"));
        break;

      case "logo":
        applyImage(el, pick(cfg, "brand", "logoUrl"), full);
        break;

      case "card-logo":
        applyImage(el, pick(cfg, "brand", "cardLogoUrl"), full);
        break;

      default:
        /* Attribut inconnu : on ignore, sans bruit. */
        break;
    }
  }

  /**
   * Applique le contrat data-ek à un sous-arbre.
   * @param {Element|Document} [root=document] racine à parcourir.
   */
  function apply(root) {
    var cfg = EKSite.config;
    if (!cfg) return; // configuration absente : le HTML en dur fait foi

    var scope = root || document;
    if (!scope || typeof scope.querySelectorAll !== "function") return;

    try {
      var full = brandFull(cfg);
      var nodes = scope.querySelectorAll("[data-ek]");
      for (var i = 0; i < nodes.length; i++) {
        try {
          applyElement(nodes[i], cfg, full);
        } catch (err) {
          /* Un élément récalcitrant ne doit jamais interrompre les autres. */
        }
      }
      /* L'élément racine lui-même peut porter l'attribut. */
      if (scope.nodeType === 1 && scope.hasAttribute && scope.hasAttribute("data-ek")) {
        try { applyElement(scope, cfg, full); } catch (err) { /* ignoré */ }
      }
    } catch (err) {
      /* Filet ultime : jamais d'exception qui remonte. */
    }
  }

  /* ----------------------------------------------------------------------
     Automatismes au niveau du document : <title> et favicon
     ---------------------------------------------------------------------- */

  /* Balises dont le contenu textuel ne doit jamais être réécrit. */
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, TEXTAREA: 1, CODE: 1, NOSCRIPT: 1 };

  /**
   * Remplace le jeton de marque par défaut par le nom configuré, dans les seuls
   * nœuds de texte de `root`. N'insère aucun HTML : on ne fait que réaffecter
   * nodeValue, ce qui rend l'injection impossible même si l'admin met des
   * chevrons dans le nom de sa banque.
   */
  function replaceBrandInText(root, full) {
    if (!root || !isFilled(full) || full === PLACEHOLDER) return;
    if (!document.createTreeWalker) return;
    try {
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: function (node) {
          if (!node.nodeValue || node.nodeValue.indexOf(PLACEHOLDER) === -1) {
            return NodeFilter.FILTER_REJECT;
          }
          var parent = node.parentNode;
          if (parent && SKIP_TAGS[parent.nodeName]) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      var pending = [];
      var node;
      while ((node = walker.nextNode())) pending.push(node);
      for (var i = 0; i < pending.length; i++) {
        pending[i].nodeValue = pending[i].nodeValue.split(PLACEHOLDER).join(full);
      }
    } catch (err) {
      /* Une substitution de confort ne vaut pas une page cassée. */
    }
  }

  /**
   * Pose brand.logoHeightPx sur la variable CSS `--ek-logo-h` de <html>.
   *
   * TROIS CHOSES À NE PAS PERDRE :
   *
   * 1. LE REPLI EST L'ABSENCE D'ACTION. Champ manquant, nul, non numérique
   *    (serveur antérieur au réglage, API injoignable, JSON abîmé) : on ne
   *    touche à rien et la valeur écrite dans theme.css — 28 px, la hauteur
   *    historique — continue de s'appliquer. On ne pose JAMAIS « 0 » ni une
   *    chaîne vide : le logo disparaîtrait de la barre sans la moindre erreur.
   *
   * 2. AUCUN SÉLECTEUR ICI. On ne mesure pas, on ne dimensionne pas d'élément :
   *    on publie une valeur, theme.css décide seul de ce qu'elle atteint (la
   *    barre de tête et le pied du site public) et de ce qu'elle n'atteint pas
   *    (le visuel des cartes, qui a son propre fichier et ses propres paliers).
   *
   * 3. APPELÉE SANS ATTENDRE LE DOM. <html> existe dès l'analyse du document et
   *    ce script est chargé en `defer` : poser la variable à l'arrivée de la
   *    configuration, plutôt qu'au DOMContentLoaded, évite au logo d'être
   *    dessiné à 28 px puis de sauter à sa taille réglée.
   */
  /* ──────────────────────────────────────────────────────────────────────
     THÈME VISUEL — pose primary / accent / surface + police sur :root
     ──────────────────────────────────────────────────────────────────────

     theme.css utilise déjà `var(--ek-green)`, `var(--ek-mint)`, `var(--ek-cream)`
     et `var(--ek-font)` partout. On SURCHARGE ces variables en les posant sur
     document.documentElement : la cascade prend la définition la plus
     spécifique, et aucun fichier CSS n'est modifié.

     LES VARIANTES (hover, press, soft, 050) SONT DÉRIVÉES ICI, pas stockées.
     Une couleur unique en base pilote les cinq tons dérivés — un admin qui
     change la couleur ne peut pas laisser deux variantes contredire la
     référence. Les coefficients de mélange ci-dessous REPRODUISENT, à ±2 unités
     RGB près, les valeurs écrites en dur dans theme.css pour le thème historique :
     si l'admin ne change rien, le rendu reste le même.

     APPELÉE SANS ATTENDRE LE DOM, comme applyLogoHeight : les variables CSS
     n'ont besoin d'aucun élément, et poser la couleur après le premier rendu
     ferait clignoter la page du thème par défaut au thème configuré.
  */
  var POLICES_FALLBACK =
    "'Segoe UI', system-ui, -apple-system, Helvetica, Arial, sans-serif";

  var POLICE_LINK_ID = "ek-police-dyn";

  function parseHex(hex) {
    if (typeof hex !== "string") return null;
    var m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
    if (!m) return null;
    var n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function toHex(rgb) {
    function h(v) {
      v = Math.max(0, Math.min(255, Math.round(v)));
      var s = v.toString(16);
      return s.length === 1 ? "0" + s : s;
    }
    return "#" + h(rgb[0]) + h(rgb[1]) + h(rgb[2]);
  }

  /** Mélange `rgb` avec `target` à `pct` % (0 = rgb pur, 1 = target pur). */
  function mix(rgb, target, pct) {
    var p = Math.max(0, Math.min(1, pct));
    return [
      rgb[0] * (1 - p) + target[0] * p,
      rgb[1] * (1 - p) + target[1] * p,
      rgb[2] * (1 - p) + target[2] * p,
    ];
  }

  var WHITE = [255, 255, 255];
  var BLACK = [0, 0, 0];

  /* ──────────────────────────────────────────────────────────────────────
     PRESETS DE THÈME — feuilles livrées dans /shared/themes/
     ──────────────────────────────────────────────────────────────────────

     Un preset est une feuille de style INDÉPENDANTE qui surcharge toutes les
     variables CSS et redessine la structure visuelle. Elle est chargée en
     plus de shared/theme.css (jamais en remplacement : les 3 frontends ont
     besoin du socle de theme.css pour que les composants rendent).

     Quand un preset est actif, on NE pose PAS les tokens primary/accent/
     surface/font du bloc `theme` : le preset dicte sa propre palette, les
     panacher briserait la cohérence qu'il a été fait pour porter.

     'defaut' : aucun lien ajouté, aucun preset chargé — c'est theme.css seul
     avec les éventuels tokens customisables par-dessus.
  */
  var PRESETS_CONNUS = {
    /* Les DEUX thèmes officiels OpenBanking — gérés par le super admin
       dans admin-panel/site.html. MODERN EK renforce explicitement la
       charte Qonto posée par theme.css ; CLASSIC EK restaure l'identité
       thème historique (vert forêt, boutons rectangulaires, crème,
       Montserrat, titres légers, footer sombre). */
    "modern-ek":               true,
    "classic-ek":              true,
    /* Presets historiques, conservés pour compatibilité. */
    "pro-banque":              true,
    "neo-sombre":              true,
    "banque-privee":           true,
    "afrique-premium":         true,
    "banque-fr-classique":     true,
    "banque-ca-royale":        true,
    "cooperative-mutualiste":  true,
  };
  var PRESET_LINK_ID = "ek-preset-dyn";

  /* Pack 13.2 — modèles de page de connexion. Même mécanisme que les
     presets de thème : chaque valeur pointe vers une feuille complète
     dans /shared/login-layouts/<nom>.css qui réorganise la structure
     visuelle de la page. 'defaut' = pas de feuille chargée. */
  var LOGIN_LAYOUTS_CONNUS = {
    "split":              true,
    "centered":           true,
    "glass-card":         true,
    "sidebar-narrow":     true,
    "fullscreen-steps":   true,
    "qr-first":           true,
    "biometric-first":    true,
  };
  var LOGIN_LAYOUT_LINK_ID = "ek-login-layout-dyn";

  function applyLoginLayout(cfg) {
    try {
      var layout = cfg && cfg.login && cfg.login.layout;
      /* Lien éventuel du tour précédent retiré : si l'admin vient de
         repasser en 'defaut', la feuille du layout précédent doit
         disparaître. */
      var ancien = document.getElementById(LOGIN_LAYOUT_LINK_ID);
      if (ancien) ancien.parentNode.removeChild(ancien);
      if (!layout || layout === "defaut") return false;
      if (!LOGIN_LAYOUTS_CONNUS[layout]) return false;
      /* Ne charger que sur une page de connexion, pour ne pas polluer
         les autres pages de l'app avec le CSS du login. */
      if (!document.body || !document.body.classList.contains("auth-page")) return false;
      var head = document.head || document.getElementsByTagName("head")[0];
      if (!head) return false;
      var link = document.createElement("link");
      link.id = LOGIN_LAYOUT_LINK_ID;
      link.rel = "stylesheet";
      link.href = "/shared/login-layouts/" + layout + ".css";
      head.appendChild(link);
      return true;
    } catch (err) {
      return false;
    }
  }

  function applyThemePreset(cfg) {
    try {
      var preset = cfg && cfg.theme && cfg.theme.preset;
      /* Lien éventuel du tour précédent retiré : si l'admin vient de repasser
         en 'defaut', la feuille du preset précédent doit disparaître. */
      var ancien = document.getElementById(PRESET_LINK_ID);
      if (ancien) ancien.parentNode.removeChild(ancien);
      if (!preset || preset === "defaut") return false;
      if (!PRESETS_CONNUS[preset]) return false;
      var head = document.head || document.getElementsByTagName("head")[0];
      if (!head) return false;
      var link = document.createElement("link");
      link.id = PRESET_LINK_ID;
      link.rel = "stylesheet";
      link.href = "/shared/themes/" + preset + ".css";
      head.appendChild(link);
      return true;
    } catch (err) {
      return false;
    }
  }

  function applyTheme(cfg) {
    try {
      var theme = cfg && cfg.theme;
      if (!theme || typeof theme !== "object") return;
      /* Preset actif ⇒ on NE pose PAS les tokens customisables : la feuille
         du preset tient la palette, l'écraser ici la casserait. */
      if (theme.preset && theme.preset !== "defaut") return;
      var racine = document.documentElement;
      if (!racine || !racine.style || typeof racine.style.setProperty !== "function") return;

      var primary = parseHex(theme.primary);
      if (primary) {
        racine.style.setProperty("--ek-green", toHex(primary));
        racine.style.setProperty("--ek-green-hover", toHex(mix(primary, WHITE, 0.16)));
        racine.style.setProperty("--ek-green-press", toHex(mix(primary, BLACK, 0.30)));
        racine.style.setProperty("--ek-green-soft",  toHex(mix(primary, WHITE, 0.88)));
        racine.style.setProperty("--ek-green-050",   toHex(mix(primary, WHITE, 0.94)));
      }

      var accent = parseHex(theme.accent);
      if (accent) {
        racine.style.setProperty("--ek-mint", toHex(accent));
        racine.style.setProperty("--ek-mint-hover", toHex(mix(accent, BLACK, 0.16)));
        racine.style.setProperty("--ek-mint-ink",   toHex(mix(accent, BLACK, 0.40)));
      }

      var surface = parseHex(theme.surface);
      if (surface) {
        racine.style.setProperty("--ek-cream", toHex(surface));
        racine.style.setProperty("--ek-cream-soft", toHex(mix(surface, WHITE, 0.50)));
        racine.style.setProperty("--ek-cream-line", toHex(mix(surface, BLACK, 0.10)));
      }

      /* Police : la famille choisie passe EN TÊTE de la pile existante.
         `--ek-font` est utilisée partout dans theme.css (body, inputs, boutons,
         tableaux) donc une seule variable suffit. On conserve les fallbacks
         système : la famille Google Fonts met ~150 ms à arriver, et pendant
         cet intervalle le texte doit déjà être lisible. */
      var famille = typeof theme.fontFamily === "string" ? theme.fontFamily.trim() : "";
      if (famille) {
        racine.style.setProperty(
          "--ek-font",
          "'" + famille + "', " + POLICES_FALLBACK
        );

        /* Charge la famille depuis Google Fonts si elle n'est pas Montserrat
           (déjà importée par theme.css). On n'ajoute AUCUN lien pour Montserrat :
           le dédoublement serait inutile. Lien idempotent : rejoué sur un
           changement de thème, il remplace le précédent. */
        if (famille !== "Montserrat") {
          try {
            var head = document.head || document.getElementsByTagName("head")[0];
            if (head) {
              var ancien = document.getElementById(POLICE_LINK_ID);
              if (ancien) ancien.parentNode.removeChild(ancien);
              var link = document.createElement("link");
              link.id = POLICE_LINK_ID;
              link.rel = "stylesheet";
              link.href =
                "https://fonts.googleapis.com/css2?family=" +
                encodeURIComponent(famille).replace(/%20/g, "+") +
                ":wght@300;400;500;600;700&display=swap";
              head.appendChild(link);
            }
          } catch (err) {
            /* La police par défaut reste lisible : pas la peine de casser la page. */
          }
        }
      }
    } catch (err) {
      /* Un thème ne vaut pas une page cassée. */
    }
  }

  /* ──────────────────────────────────────────────────────────────────────
     ÉCRAN DE CONNEXION — fond + textes d'accroche

     S'applique seulement aux pages portant `.auth-container` (les deux
     login.html, client-app et admin-panel) : partout ailleurs ces champs
     n'ont pas de sens. Les deux textes sont injectés dans
     `[data-ek="login-title"]` / `[data-ek="login-subtitle"]` quand ces
     ancres existent — c'est ainsi que les autres textes sont câblés.
  */
  function applyLogin(cfg) {
    try {
      var login = cfg && cfg.login;
      if (!login || typeof login !== "object") return;
      var container = document.querySelector(".auth-container");
      if (!container) return;

      var titre = typeof login.title === "string" ? login.title.trim() : "";
      var soustitre = typeof login.subtitle === "string" ? login.subtitle.trim() : "";
      if (titre) {
        var h = container.querySelector('[data-ek="login-title"]');
        if (h) h.textContent = titre;
      }
      if (soustitre) {
        var s = container.querySelector('[data-ek="login-subtitle"]');
        if (s) s.textContent = soustitre;
      }

      /* Fond. Les trois modes sont posés en style INLINE sur l'élément, et
         pas via une variable CSS : on ne veut pas que l'arrière-plan d'une
         page d'app ailleurs soit touché par inadvertance. */
      var mode = login.backgroundMode;
      var url = safeUrl(login.backgroundUrl);
      var racine = document.documentElement;
      var primary = racine ? getComputedStyle(racine).getPropertyValue("--ek-green").trim() : "#213A38";

      /* 'aucun' = le DÉFAUT : on ne touche PAS au fond. Le CSS d'origine
         (theme.css + login.html) reste en place et garde sa lisibilité.
         C'est le comportement historique du login, avant que ces champs
         n'existent. */
      if (!mode || mode === "aucun") return;

      if (mode === "image" && url) {
        container.style.backgroundImage =
          "linear-gradient(rgba(0,0,0,0.35), rgba(0,0,0,0.35)), url(" + JSON.stringify(url).slice(1, -1) + ")";
        container.style.backgroundSize = "cover";
        container.style.backgroundPosition = "center";
      } else if (mode === "uni") {
        container.style.background = primary;
      } else if (mode === "degrade") {
        /* dégradé diagonal de la primaire vers son assombri — lisible sur
           blanc comme sur crème, mais SOMBRE. Le texte dans .auth-container
           doit être forcé en clair par le preset qui pique ce mode. */
        container.style.background =
          "linear-gradient(135deg, " + primary + " 0%, color-mix(in srgb, " + primary + " 65%, black) 100%)";
      }
    } catch (err) {
      /* Un fond de login raté ne doit pas empêcher la saisie. */
    }
  }

  function applyLogoHeight(cfg) {
    try {
      var brut = pickNumber(cfg, "brand", "logoHeightPx");
      if (brut === null) return;
      var n = Math.round(brut);
      if (n < LOGO_H_MIN) n = LOGO_H_MIN;
      if (n > LOGO_H_MAX) n = LOGO_H_MAX;
      var racine = document.documentElement;
      if (racine && racine.style && typeof racine.style.setProperty === "function") {
        racine.style.setProperty("--ek-logo-h", n + "px");
      }
    } catch (err) {
      /* Une taille de logo ne vaut pas une page cassée. */
    }
  }

  function applyDocument(cfg) {
    try {
      var full = brandFull(cfg);

      /* <title> : remplacement littéral, sans expression régulière (le nom
         configuré peut contenir des caractères spéciaux). */
      if (isFilled(full) && full !== PLACEHOLDER && typeof document.title === "string") {
        if (document.title.indexOf(PLACEHOLDER) !== -1) {
          document.title = document.title.split(PLACEHOLDER).join(full);
        }
      }

      /* Le nom de la banque est aussi écrit EN TOUTES LETTRES dans les textes
         rédigés (« un numéro OpenBanking propre », « Ce qu'OpenBanking est… »).
         Envelopper chacune de ces mentions dans un data-ek serait ingérable et
         se casserait au premier retouchage de copie : on substitue donc le jeton
         directement dans les nœuds de texte, comme on le fait pour le <title>.
         SCRIPT / STYLE / TEXTAREA sont exclus, et les valeurs saisies par
         l'admin ne sont jamais réinterprétées comme du HTML. */
      replaceBrandInText(document.body, full);

      // Sans favicon choisi, l'onglet prend le logo.
      var favicon = safeUrl(pick(cfg, "brand", "faviconUrl")) || safeUrl(pick(cfg, "brand", "logoUrl"));
      if (favicon) {
        var links = document.querySelectorAll('link[rel~="icon"]');
        if (links.length) {
          for (var i = 0; i < links.length; i++) links[i].setAttribute("href", favicon);
        } else {
          var head = document.head || document.getElementsByTagName("head")[0];
          if (head) {
            var link = document.createElement("link");
            link.setAttribute("rel", "icon");
            link.setAttribute("href", favicon);
            head.appendChild(link);
          }
        }
        /* Apple Touch Icon : écrans d'accueil iOS/iPadOS quand un client ajoute
           la page au Home Screen (déclenche aussi la PWA). Même URL que le
           favicon : l'admin ne téléverse qu'une image, les deux la partagent. */
        setOrCreateLink("apple-touch-icon", favicon);
      }

      /* Open Graph + Twitter Card : partage WhatsApp, LinkedIn, Twitter, Slack.
         Pose un titre, une description et une image. Préfère le logotype plein
         (logoUrl) ou le favicon comme image de partage — l'admin n'a rien de
         plus à téléverser. Toutes les valeurs passent par escapeAttr côté
         setMeta, mais on les pose via setAttribute directement : pas de HTML
         interprété. */
      var head = document.head || document.getElementsByTagName("head")[0];
      if (head) {
        var pageUrl = window.location ? window.location.href : "";
        var desc = document.querySelector('meta[name="description"]');
        var descTxt = desc ? desc.getAttribute("content") : "";
        var shareImg = safeUrl(pick(cfg, "brand", "logoUrl")) || favicon || "";
        setMeta("property", "og:site_name", full);
        setMeta("property", "og:title", document.title);
        setMeta("property", "og:description", descTxt);
        setMeta("property", "og:type", "website");
        if (pageUrl) setMeta("property", "og:url", pageUrl);
        if (shareImg) setMeta("property", "og:image", shareImg);
        setMeta("name", "twitter:card", shareImg ? "summary_large_image" : "summary");
        setMeta("name", "twitter:title", document.title);
        setMeta("name", "twitter:description", descTxt);
        if (shareImg) setMeta("name", "twitter:image", shareImg);
      }
    } catch (err) {
      /* Ni le titre ni le favicon ni l'OpenGraph ne valent une page cassée. */
    }
  }

  /* Crée ou met à jour un <link rel="..."> (apple-touch-icon notamment). */
  function setOrCreateLink(rel, href) {
    try {
      var head = document.head || document.getElementsByTagName("head")[0];
      if (!head) return;
      var existing = head.querySelector('link[rel="' + rel + '"]');
      if (existing) { existing.setAttribute("href", href); return; }
      var link = document.createElement("link");
      link.setAttribute("rel", rel);
      link.setAttribute("href", href);
      head.appendChild(link);
    } catch (e) {}
  }

  /* Crée ou met à jour un <meta name="..." content="..."> ou <meta property="...">. */
  function setMeta(attr, key, content) {
    if (!content) return;
    try {
      var head = document.head || document.getElementsByTagName("head")[0];
      if (!head) return;
      var existing = head.querySelector('meta[' + attr + '="' + key + '"]');
      if (existing) { existing.setAttribute("content", content); return; }
      var meta = document.createElement("meta");
      meta.setAttribute(attr, key);
      meta.setAttribute("content", content);
      head.appendChild(meta);
    } catch (e) {}
  }

  /* ----------------------------------------------------------------------
     Cycle de vie
     ---------------------------------------------------------------------- */

  function onReady(cb) {
    if (typeof cb !== "function") return;
    if (livre) {
      runCallback(cb, EKSite.config);
      return;
    }
    callbacks.push(cb);
  }

  function runCallback(cb, cfg) {
    try {
      cb(cfg);
    } catch (err) {
      /* Le rappel d'une page ne doit pas contaminer les autres. */
    }
  }

  function flushCallbacks(cfg) {
    livre = true;
    var pending = callbacks;
    callbacks = [];
    for (var i = 0; i < pending.length; i++) runCallback(pending[i], cfg);
  }

  function whenDomReady(fn) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", fn, { once: true });
    } else {
      fn();
    }
  }

  /* Récupération unique, tolérante : résout toujours (config ou null). */
  function fetchConfig() {
    return new Promise(function (resolve) {
      if (typeof window.fetch !== "function") {
        resolve(null);
        return;
      }

      var controller = null;
      var timer = null;
      try {
        if (typeof window.AbortController === "function") controller = new AbortController();
      } catch (err) {
        controller = null;
      }

      var settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        if (timer) window.clearTimeout(timer);
        resolve(value);
      }

      if (controller) {
        timer = window.setTimeout(function () {
          try { controller.abort(); } catch (err) { /* ignoré */ }
          finish(null);
        }, TIMEOUT_MS);
      }

      var options = { credentials: "same-origin" };
      if (controller) options.signal = controller.signal;

      try {
        window.fetch(ENDPOINT, options).then(function (res) {
          if (!res || !res.ok) return null;
          return res.json();
        }).then(function (data) {
          finish(data && typeof data === "object" ? data : null);
        }).catch(function () {
          finish(null); // réseau coupé, backend éteint, JSON illisible…
        });
      } catch (err) {
        finish(null);
      }
    });
  }

  /* La configuration arrive avec la page (lib/pageMarquee.ts côté serveur) ; à
     défaut — page hors ligne, autre serveur — on la demande à l'API. */
  function obtenirConfig() {
    var livree = window.__EK_SITE__;
    return livree && typeof livree === "object" ? Promise.resolve(livree) : fetchConfig();
  }

  /* Une seule fois par page, mis en cache dans la promesse EKSite.ready. */
  EKSite.ready = obtenirConfig().then(function (cfg) {
    if (cfg) {
      EKSite.config = cfg;
      /* AVANT le DOMContentLoaded, volontairement : <html> est déjà là et une
         variable CSS n'a besoin d'aucun élément. Attendre le DOM ferait
         dessiner le logo à sa taille par défaut puis sauter à sa taille réglée
         — exactement le saut de mise en page que l'on évite ailleurs.
         Même raison pour le thème (couleurs + police) : poser les variables
         CSS tôt évite un flash du thème par défaut.
         Le preset se charge AVANT le thème : si sa feuille est présente, elle
         prend la main sur les tokens customisables. */
      applyThemePreset(cfg);
      applyTheme(cfg);
      applyLogoHeight(cfg);
    } else {
      EKSite.failed = true;
    }

    return new Promise(function (resolve) {
      function appliquer() {
        if (EKSite.config && !applied) {
          applied = true;
          /* A besoin de <body> pour reconnaître une page de connexion. */
          applyLoginLayout(EKSite.config);
          applyDocument(EKSite.config);
          apply(document);
          /* Après `apply` : l'écran de connexion a besoin que le DOM existe
             pour trouver `.auth-container`, et que les textes data-ek soient
             posés avant d'être relus. */
          applyLogin(EKSite.config);
        }
        flushCallbacks(EKSite.config);
        resolve(EKSite.config);
        chargerTraductions(reveler);
      }
      /* Le tour d'attente après le DOM laisse les scripts de la page construire
         leur contenu avant qu'on y remplace la marque. */
      whenDomReady(function () { window.setTimeout(appliquer, 0); });
    });
  }).catch(function () {
    /* Inatteignable en principe : ceinture et bretelles pour garantir que
       EKSite.ready ne rejette JAMAIS. */
    EKSite.failed = true;
    flushCallbacks(null);
    reveler();
    return null;
  });

})(window, document);
