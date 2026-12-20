/* ======================================================================
   PIED DE PAGE DE L'ESPACE CLIENT — /shared/pied-client.js

   POURQUOI UN MODULE ET PAS DU HTML ÉCRIT DANS CHAQUE PAGE
   L'espace client compte neuf pages d'application. Coller le même
   <footer> neuf fois, c'est garantir qu'au premier retouchage il en
   restera huit à jour et une en retard — et la ligne qui dérivera sera
   la mention légale, celle qui n'a pas le droit de dériver. Le pied est
   donc construit ICI, une fois, et posé par un appel d'une ligne.

   CE QUE CE MODULE NE FAIT PAS
   · Il ne duplique aucun style : il réemploie tel quel le vocabulaire de
     classes du pied de la vitrine (.foot-inner, .foot-brand, .foot-text,
     .foot-contact, .foot-title, .foot-links, .foot-legal — theme.css
     §18.2). Le <footer> est posé en ENFANT DIRECT de <body>, ce qui suffit
     à lui donner l'aplat vert, les couleurs de liens et l'anneau de focus
     de la règle `body > footer` (§12). Seules trois classes nouvelles
     existent (.pied-client, .foot-mention, .foot-aide) : theme.css §19.
   · Il ne relit pas le pied public : il ne dépend d'aucun de ses fichiers.

   LE LOGO
   Le lien de marque reprend le MARKUP EXACT de la barre de tête —
   <img data-ek="logo"> posé en premier enfant d'un élément data-ek="brand".
   Les deux suivent donc le même réglage d'administration et ne peuvent pas
   diverger. Sans logo configuré, site-config.js laisse l'image masquée et
   le logotype textuel reste seul : jamais de trou, jamais d'alternative
   vide. Aucune dimension n'est écrite ici : la taille est CSS (§19).

   ⚠️ LA MENTION LÉGALE EST ÉCRITE EN DUR, ET C'EST DÉLIBÉRÉ
   Elle n'est PAS branchée sur SiteSetting.legalNotice, et elle ne doit
   jamais l'être. Mesuré sur le serveur (GET /api/site-config, 2026-08-10),
   footer.legalNotice vaut :

       « Cette plateforme n'est pas connectée aux réseaux bancaires réels
         (pas de SWIFT, pas d'émission de carte Visa/Mastercard). Toute
         demande d'inscription, de virement ou de carte est examinée et
         validée par un administrateur. »

   Il y manque QUATRE affirmations que les pages publiques, elles, portent :
   « sans licence bancaire », « pas d'accès aux systèmes de paiement
   interbancaires », « les comptes, virements et cartes sont internes à la
   plateforme », et « n'accorde aucun prêt et ne distribue aucun contrat
   d'assurance ». La vitrine a déjà connu l'incident : tant que le corps
   venait de la base, une valeur plus faible écrasait silencieusement le
   texte fort — le filet ne voyait qu'un nœud vidé ou masqué, jamais un
   nœud édulcoré. La vitrine a donc retiré cette mention du pilotage
   (public-site/index.html l.896-908). Brancher le pied client sur ce champ
   rouvrirait exactement ce défaut, avec cette circonstance aggravante que
   l'espace client est le seul endroit où l'on manipule réellement des
   comptes, des virements et des cartes. La seule chose que le serveur peut
   changer ici, c'est le NOM de la banque (jeton OpenBanking), comme partout
   ailleurs dans les textes rédigés.

   AUCUN innerHTML
   Tout est construit par createElement / createTextNode. Les valeurs
   venues de l'administration (marque, coordonnées) sont posées par
   site-config.js, qui ne réinterprète jamais de HTML.
   ====================================================================== */
(function (window, document) {
  "use strict";

  if (window.EKPiedClient) return;

  /* Jeton de marque : même valeur que site-config.js (PLACEHOLDER). Les
     textes rédigés l'écrivent en toutes lettres et le serveur le remplace
     par le nom configuré. Voir remplacerMarque() plus bas. */
  var JETON_MARQUE = "OpenBanking";

  /* ------------------------------------------------------------------
     LA MENTION LÉGALE DE L'ESPACE CLIENT — source unique.
     Découpée en segments pour être construite sans innerHTML : une chaîne
     est un fragment de texte, un objet { fort: "…" } un <strong>.

     ⚠️ Ce texte ne doit JAMAIS dire moins que celui des pages publiques
     (public-site/index.html l.902-908 et ses jumeaux de rubrique). Les
     cinq affirmations à conserver, quelle que soit la réécriture :
       1. plateforme à validation manuelle, sans licence bancaire ;
       2. pas de connexion aux réseaux bancaires réels — ni SWIFT, ni
          émission Visa/Mastercard, ni systèmes de paiement interbancaires ;
       3. chaque demande est validée par un administrateur ;
       4. comptes, virements et cartes sont INTERNES à la plateforme ;
       5. ni prêt, ni contrat d'assurance.
     Le point 2 vaut d'autant plus ici que transfer.html et
     beneficiaries.html proposent un « Virement SWIFT international » :
     c'est le seul écran où le client lit ce mot, et c'est le seul endroit
     qui lui dit ce qu'il recouvre.
     ------------------------------------------------------------------ */
  var MENTION_LEGALE = [
    { fort: "Mention importante." },
    " OpenBanking est une plateforme de gestion de comptes à validation manuelle, ",
    { fort: "sans licence bancaire" },
    " et ",
    { fort: "sans connexion aux réseaux bancaires réels" },
    " : pas de SWIFT, pas d'émission de carte Visa/Mastercard, pas d'accès aux " +
      "systèmes de paiement interbancaires. Toute demande d'inscription, de virement " +
      "ou de carte est examinée et validée par un administrateur. Les comptes, " +
      "virements et cartes de votre espace client sont internes à la plateforme " +
      "OpenBanking. OpenBanking n'accorde aucun prêt et ne distribue aucun contrat " +
      "d'assurance : ces demandes sont étudiées au cas par cas avec un conseiller, " +
      "en dehors de toute souscription en ligne."
  ];

  /* Liens de la barre finale. Tenus au strict minimum : la navigation
     principale est dans la topbar — la répéter ici est du bruit. Seuls
     restent les renvois qu'on NE peut PAS retirer sans dégrader
     l'information de conformité (politique cookies) ou le lien vers la
     vitrine (ancrage identité, utile depuis une page client). */
  var LIENS_PIED = [
    { href: "/", libelle: "Site OpenBanking" },
    { href: "/politique-cookies.html", libelle: "Politique des cookies" },
    { href: "messages.html", libelle: "Ma messagerie" }
  ];

  /* ------------------------------------------------------------------
     Petits fabricants
     ------------------------------------------------------------------ */
  function el(balise, classe) {
    var n = document.createElement(balise);
    if (classe) n.className = classe;
    return n;
  }

  function lien(href, libelle, classe) {
    var a = el("a", classe);
    a.setAttribute("href", href);
    a.appendChild(document.createTextNode(libelle));
    return a;
  }

  /* ------------------------------------------------------------------
     Le jeton de marque dans les textes rédigés

     site-config.js substitue OpenBanking → nom configuré en parcourant
     document.body UNE FOIS, au chargement. Notre pied peut être injecté
     après ce passage (la configuration arrive par le réseau : l'ordre
     n'est pas garanti). On refait donc le même remplacement, borné à
     notre sous-arbre. C'est idempotent : après coup le jeton a disparu,
     un second passage ne trouve plus rien. Et si le nom configuré EST le
     jeton, il n'y a rien à faire.
     ------------------------------------------------------------------ */
  function remplacerMarque(racine, nomComplet) {
    if (!racine || !nomComplet || nomComplet === JETON_MARQUE) return;
    if (typeof nomComplet !== "string") return;
    try {
      var pile = [racine];
      while (pile.length) {
        var n = pile.pop();
        var enfant = n.firstChild;
        while (enfant) {
          if (enfant.nodeType === 3) {
            if (enfant.nodeValue && enfant.nodeValue.indexOf(JETON_MARQUE) !== -1) {
              enfant.nodeValue = enfant.nodeValue.split(JETON_MARQUE).join(nomComplet);
            }
          } else if (enfant.nodeType === 1) {
            pile.push(enfant);
          }
          enfant = enfant.nextSibling;
        }
      }
    } catch (err) {
      /* Une substitution de confort ne vaut pas un pied cassé. */
    }
  }

  function nomConfigure() {
    try {
      var cfg = window.EKSite && window.EKSite.config;
      var brand = (cfg && cfg.brand) || null;
      if (!brand) return null;
      if (typeof brand.full === "string" && brand.full.trim() !== "") return brand.full.trim();
      var p = typeof brand.prefix === "string" ? brand.prefix : "";
      var s = typeof brand.suffix === "string" ? brand.suffix : "";
      var joint = (p + s).trim();
      return joint === "" ? null : joint;
    } catch (err) {
      return null;
    }
  }

  /* ------------------------------------------------------------------
     Construction du pied — version Qonto strict.

     Deux blocs, sur toute la largeur, séparés par un filet fin :
       1. la MENTION LÉGALE, repliée dans un <details>. Le résumé cliquable
          affiche « Mention importante » en petit, et l'ouverture révèle le
          paragraphe complet (les cinq affirmations à conserver). <details>
          n'exécute aucun script : l'accessibilité est assurée par le
          navigateur (focus, ARIA, clavier). Replié par défaut, le footer
          reste discret ; le texte reste UN CLIC du lecteur, jamais caché.
       2. une barre finale : © + nom, puis les liens essentiels séparés par
          de fins séparateurs. Pas de colonnes, pas d'accroche, pas de
          coordonnées — la nav principale est dans la topbar.
     ------------------------------------------------------------------ */
  function construire() {
    var pied = el("footer", "pied-client");

    /* --- Bloc 1 : la MENTION LÉGALE, repliée par défaut. ---
       <details> n'est PAS redondant avec `aide.js` : ce dernier replie
       uniquement les éléments portant .foot-note, et la mention a
       data-aide="non". Elle garde donc son contrôle propre, visible à la
       demande, sans dépendre du script d'aide. */
    var details = document.createElement("details");
    details.className = "foot-mention-details";

    var summary = document.createElement("summary");
    summary.className = "foot-mention-summary";
    summary.appendChild(document.createTextNode("Mention importante"));
    details.appendChild(summary);

    var mention = el("div", "foot-mention");
    mention.setAttribute("data-aide", "non");
    for (var m = 0; m < MENTION_LEGALE.length; m++) {
      var seg = MENTION_LEGALE[m];
      if (typeof seg === "string") {
        mention.appendChild(document.createTextNode(seg));
      } else if (seg && typeof seg.fort === "string") {
        var fort = document.createElement("strong");
        fort.textContent = seg.fort;
        mention.appendChild(fort);
      }
    }
    details.appendChild(mention);
    pied.appendChild(details);

    /* --- Bloc 2 : barre finale — copyright + liens en ligne ---
       data-ek="brand-full" : site-config.js remplacera OpenBanking par le
       nom configuré, comme ailleurs dans les textes rédigés. */
    var legal = el("div", "foot-legal");
    legal.appendChild(document.createTextNode("© 2026 "));
    var nom = document.createElement("span");
    nom.setAttribute("data-ek", "brand-full");
    nom.textContent = "OpenBanking";
    legal.appendChild(nom);

    for (var i = 0; i < LIENS_PIED.length; i++) {
      var sep = document.createElement("span");
      sep.className = "foot-sep";
      sep.setAttribute("aria-hidden", "true");
      sep.appendChild(document.createTextNode("·"));
      legal.appendChild(sep);
      legal.appendChild(lien(LIENS_PIED[i].href, LIENS_PIED[i].libelle, "foot-legal-link"));
    }
    pied.appendChild(legal);

    return pied;
  }

  /* ------------------------------------------------------------------
     Pose
     ------------------------------------------------------------------ */
  function poser() {
    if (!document.body) return null;

    /* Déjà un pied posé en enfant direct de <body> ? On ne double pas.
       Vaut pour un second chargement du module comme pour une page qui
       écrirait son propre <footer>. */
    var deja = document.querySelector("body > footer");
    if (deja) return deja;

    var pied = construire();
    document.body.appendChild(pied);

    /* Marque, logo et coordonnées. onReady() rend la main tout de suite si
       la configuration est déjà là (ou si elle a échoué), sinon dès son
       arrivée. Si l'API est injoignable, EKSite.apply() ne touche à rien :
       le HTML construit ci-dessus reste affiché tel quel — logo masqué,
       coordonnées masquées, logotype textuel et mention légale intacts. */
    if (window.EKSite) {
      var majMarque = function () {
        try {
          if (window.EKSite.config && typeof window.EKSite.apply === "function") {
            window.EKSite.apply(pied);
          }
          remplacerMarque(pied, nomConfigure());
        } catch (err) {
          /* Le pied reste affiché dans sa version écrite en dur. */
        }
      };
      if (typeof window.EKSite.onReady === "function") window.EKSite.onReady(majMarque);
      else majMarque();
    }

    return pied;
  }

  window.EKPiedClient = { poser: poser, MENTION_LEGALE: MENTION_LEGALE };

  /* Pack 6 — PWA + accessibilité. Idempotent. */
  function poserPwaEtA11y() {
    var head = document.head;
    if (!document.querySelector('link[rel="manifest"]')) {
      var m = document.createElement('link');
      m.rel = 'manifest';
      m.href = '/app/manifest.webmanifest';
      head.appendChild(m);
    }
    if (!document.querySelector('link[href="/shared/a11y.css"]')) {
      var a = document.createElement('link');
      a.rel = 'stylesheet';
      a.href = '/shared/a11y.css';
      head.appendChild(a);
    }
    if (!document.querySelector('meta[name="theme-color"]')) {
      var tc = document.createElement('meta');
      tc.name = 'theme-color';
      tc.content = getComputedStyle(document.documentElement).getPropertyValue('--ek-primary').trim() || '#059669';
      head.appendChild(tc);
    }
    if (!document.querySelector('.ek-skip-link')) {
      var skip = document.createElement('a');
      skip.className = 'ek-skip-link';
      skip.href = '#main-content';
      skip.textContent = 'Aller au contenu';
      document.body.insertBefore(skip, document.body.firstChild);
      var cible = document.getElementById('main-content');
      if (!cible) {
        cible = document.querySelector('main') || document.querySelector('.container') || document.querySelector('section');
        if (cible && !cible.id) {
          cible.id = 'main-content';
          cible.setAttribute('tabindex', '-1');
        }
      }
    }
    if (!document.querySelector('script[src="/shared/pwa.js"]')) {
      var s = document.createElement('script');
      s.src = '/shared/pwa.js';
      s.defer = true;
      head.appendChild(s);
    }
  }

  /* Pack 7 — i18n : charge shared/i18n.js AVANT poser(), pour que le
     balayage initial du DOM puisse remplacer les [data-i18n] avant le
     premier rendu visible. */
  function initI18n(apres) {
    if (window.EKI18n) {
      var pref = null;
      try {
        /* Audit : session en cookie HttpOnly. On ne peut plus vérifier
           la présence d'un jeton avant l'appel ; on s'appuie sur le
           cookie CSRF (posé en parallèle) pour deviner qu'une session
           existe. Le fetch envoie le cookie session automatiquement
           (credentials par défaut = same-origin). */
        var sessionProbable = /(?:^|;\s*)ek_csrf=/.test(document.cookie || '');
        if (sessionProbable) {
          fetch('/api/client/me/language')
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (d) { if (d && d.preferredLanguage) pref = d.preferredLanguage; })
            .finally(function () { window.EKI18n.init({ preferenceServeur: pref }).finally(apres); });
          return;
        }
      } catch (_) {}
      window.EKI18n.init().finally(apres);
      return;
    }
    var s = document.createElement('script');
    s.src = '/shared/i18n.js';
    s.onload = function () { initI18n(apres); };
    s.onerror = function () { apres(); };
    document.head.appendChild(s);
  }

  /* Pack 8 — Charge aussi le module de formateurs localisés après i18n.
     EKFmt est un simple wrapper autour d'Intl.NumberFormat / DateTimeFormat
     avec un cache par langue. Idempotent : si déjà chargé, no-op. */
  function initFmt() {
    if (window.EKFmt) return;
    var s = document.createElement('script');
    s.src = '/shared/i18n-fmt.js';
    s.defer = true;
    document.head.appendChild(s);
  }

  function booter() {
    poserPwaEtA11y();
    initI18n(function () { initFmt(); poser(); });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", booter);
  } else {
    booter();
  }
})(window, document);
