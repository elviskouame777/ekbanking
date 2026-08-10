/* ==========================================================================
   EKBANKING — COUCHE DE CONFIGURATION PARTAGÉE DU FRONTEND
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
       (`EK<span>BANKING</span>`) : le préfixe hérite du 700 de .brand, le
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
       Nom complet en texte simple (brand.full, ex. « EKBANKING »).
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
   · <title> : toute occurrence littérale de « EKBANKING » est remplacée par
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
  var PLACEHOLDER = "EKBANKING"; // jeton remplacé dans le <title>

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

  var EKSite = {
    config: null,
    failed: false,
    ready: null,
    onReady: onReady,
    apply: apply
  };
  window.EKSite = EKSite;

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
         rédigés (« un numéro EKBANKING propre », « Ce qu'EKBANKING est… »).
         Envelopper chacune de ces mentions dans un data-ek serait ingérable et
         se casserait au premier retouchage de copie : on substitue donc le jeton
         directement dans les nœuds de texte, comme on le fait pour le <title>.
         SCRIPT / STYLE / TEXTAREA sont exclus, et les valeurs saisies par
         l'admin ne sont jamais réinterprétées comme du HTML. */
      replaceBrandInText(document.body, full);

      var favicon = safeUrl(pick(cfg, "brand", "faviconUrl"));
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
      }
    } catch (err) {
      /* Ni le titre ni le favicon ne valent une page cassée. */
    }
  }

  /* ----------------------------------------------------------------------
     Cycle de vie
     ---------------------------------------------------------------------- */

  function onReady(cb) {
    if (typeof cb !== "function") return;
    if (EKSite.config || EKSite.failed) {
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

  /* Une seule requête par page, mise en cache dans la promesse EKSite.ready. */
  EKSite.ready = fetchConfig().then(function (cfg) {
    if (cfg) {
      EKSite.config = cfg;
      /* AVANT le DOMContentLoaded, volontairement : <html> est déjà là et une
         variable CSS n'a besoin d'aucun élément. Attendre le DOM ferait
         dessiner le logo à sa taille par défaut puis sauter à sa taille réglée
         — exactement le saut de mise en page que l'on évite ailleurs. */
      applyLogoHeight(cfg);
    } else {
      EKSite.failed = true;
    }

    return new Promise(function (resolve) {
      whenDomReady(function () {
        if (EKSite.config && !applied) {
          applied = true;
          applyDocument(EKSite.config);
          apply(document);
        }
        flushCallbacks(EKSite.config);
        resolve(EKSite.config);
      });
    });
  }).catch(function () {
    /* Inatteignable en principe : ceinture et bretelles pour garantir que
       EKSite.ready ne rejette JAMAIS. */
    EKSite.failed = true;
    flushCallbacks(null);
    return null;
  });

})(window, document);
