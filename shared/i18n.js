/**
 * OpenBanking — Internationalisation.
 *
 * Expose window.EKI18n : init(), t(), setLangue(), langueCourante(), estRtl(),
 * languesDisponibles, appliquerAuDom().
 *
 * La langue vient de la banque affichée (réglage du super admin). Si la banque
 * laisse le choix : ?lang=XX, puis le choix gardé sur l'appareil, puis la
 * préférence du client, puis la langue de la banque.
 *
 * Deux dictionnaires par langue :
 *   · /shared/i18n/<code>.json       — clés [data-i18n] (menu, libellés communs)
 *   · /shared/i18n/pages-<code>.json — « texte français » → traduction, appliqué
 *     à tout le texte des pages, y compris ce que les scripts ajoutent ensuite.
 *
 * Une phrase coupée par des balises est traduite d'un bloc : les balises y
 * deviennent <0>…</0> (ou <0/>), et les éléments d'origine sont déplacés dans la
 * traduction. Aucun HTML n'est jamais interprété.
 */
(function () {
  'use strict';
  if (window.EKI18n) return;

  var LANGUES = [
    { code: 'fr', label: 'Français', natif: 'Français', dir: 'ltr', drapeau: '🇫🇷' },
    { code: 'en', label: 'Anglais', natif: 'English', dir: 'ltr', drapeau: '🇬🇧' },
    { code: 'es', label: 'Espagnol', natif: 'Español', dir: 'ltr', drapeau: '🇪🇸' },
    { code: 'de', label: 'Allemand', natif: 'Deutsch', dir: 'ltr', drapeau: '🇩🇪' },
    { code: 'ar', label: 'Arabe', natif: 'العربية', dir: 'rtl', drapeau: '🇸🇦' },
    { code: 'el', label: 'Grec', natif: 'Ελληνικά', dir: 'ltr', drapeau: '🇬🇷' },
  ];
  var CODES = LANGUES.map(function (l) { return l.code; });
  var SOURCE = 'fr';
  var CLE_STOCKAGE = 'ekbanking:langue';
  var MARQUE_SOURCE = 'OpenBanking';

  var INLINE = { A: 1, STRONG: 1, EM: 1, B: 1, I: 1, SPAN: 1, BR: 1, SMALL: 1, SUP: 1, SUB: 1,
    ABBR: 1, CODE: 1, U: 1, MARK: 1, KBD: 1, TIME: 1, Q: 1, CITE: 1 };
  var IGNORES = { SCRIPT: 1, STYLE: 1, TEXTAREA: 1, NOSCRIPT: 1, SVG: 1, CANVAS: 1 };
  var ATTRIBUTS = ['placeholder', 'title', 'aria-label', 'alt', 'label'];
  var LETTRES = /[A-Za-zÀ-ÿ]/;

  var dicoCourant = {};
  var dicoFallback = {};
  var pages = null;
  var motifs = [];
  var langueActive = SOURCE;
  var reglage = { language: SOURCE, languageChoice: true };
  var observateur = null;
  var pret = null;
  /* Montants d'illustration : ordre de grandeur des monnaies à gros chiffres. */
  var ECHELLE = { XOF: 500, XAF: 500, KMF: 500, GNF: 5000, CDF: 2000, NGN: 1000, KRW: 1000,
    DZD: 100, JPY: 100, KES: 100, INR: 50, GHS: 10, MAD: 10 };

  function connue(code) { return !!code && CODES.indexOf(code) !== -1; }

  function determiner(preferenceServeur) {
    var banque = connue(reglage.language) ? reglage.language : SOURCE;
    if (!reglage.languageChoice) return banque;
    var url = new URLSearchParams(location.search).get('lang');
    if (connue(url)) {
      try { localStorage.setItem(CLE_STOCKAGE, url); } catch (_) {}
      return url;
    }
    var stocke = null;
    try { stocke = localStorage.getItem(CLE_STOCKAGE); } catch (_) {}
    if (connue(stocke)) return stocke;
    if (connue(preferenceServeur)) return preferenceServeur;
    return banque;
  }

  function charger(fichier) {
    return fetch('/shared/i18n/' + fichier + '.json', { cache: 'no-cache' })
      .then(function (r) { if (!r.ok) throw new Error('404'); return r.json(); })
      .catch(function () { return {}; });
  }

  function resoudre(dico, cle) {
    if (!dico) return null;
    if (dico[cle] !== undefined) return dico[cle];
    var ref = dico;
    var parties = cle.split('.');
    for (var i = 0; i < parties.length; i++) {
      if (ref && typeof ref === 'object' && parties[i] in ref) ref = ref[parties[i]];
      else return null;
    }
    return typeof ref === 'string' ? ref : null;
  }

  function t(cle, vars) {
    var s = resoudre(dicoCourant, cle);
    if (s == null) s = resoudre(dicoFallback, cle);
    if (s == null) s = cle;
    if (!vars) return s;
    return s.replace(/\{\{(\w+)\}\}/g, function (m, k) {
      return vars[k] != null ? String(vars[k]) : m;
    });
  }

  /* ── Traduction du texte des pages ─────────────────────────────────── */

  function marque() {
    var cfg = window.EKSite && window.EKSite.config;
    return (cfg && cfg.brand && cfg.brand.full) || MARQUE_SOURCE;
  }

  function compacter(s) { return String(s).replace(/\s+/g, ' ').trim(); }

  /* Traduction d'un texte compacté, ou null. */
  function chercher(texte) {
    if (!pages || !texte || !LETTRES.test(texte)) return null;
    var nom = marque();
    var cle = nom === MARQUE_SOURCE ? texte : texte.split(nom).join(MARQUE_SOURCE);
    var trouve = Object.prototype.hasOwnProperty.call(pages, cle) ? pages[cle] : null;
    for (var i = 0; trouve == null && i < motifs.length; i++) {
      var m = motifs[i].regle.exec(cle);
      if (!m) continue;
      var motif = motifs[i];
      var valeurs = m.slice(1);
      trouve = motif.traduction.replace(/(.?)\{(\d)\}/g, function (tout, avant, n) {
        var v = valeurs[motif.ordre.indexOf(n)];
        if (v === undefined) return tout;
        /* « message{1} » : la marque du pluriel français n'est gardée que si la
           traduction la colle elle aussi à un mot latin. */
        if (motif.colles[n] && (v === 's' || v === '')) return avant + (/[A-Za-z]/.test(avant) ? v : '');
        return avant + (pages[v] || v);
      });
    }
    return trouve == null ? null : trouve.split(MARQUE_SOURCE).join(nom);
  }

  /* Texte avec ses espaces de bord conservés. */
  function traduireChaine(s) {
    var r = chercher(compacter(s));
    if (r == null) return s;
    return /^\s*/.exec(s)[0] + r + /\s*$/.exec(s)[0];
  }

  function opaque(el) {
    var ek = el.getAttribute('data-ek');
    return el.tagName === 'BR' || ek === 'brand' || ek === 'brand-full' ||
      !LETTRES.test(el.textContent || '');
  }

  function ignore(el) {
    return !!IGNORES[el.tagName.toUpperCase()] || el.id === 'ek-langue' ||
      el.getAttribute('data-ek') === 'brand' || el.getAttribute('data-traduire') === 'non';
  }

  /* Une icône (balise sans texte, ou SVG) ne coupe pas une phrase. */
  function toutInline(el) {
    for (var i = 0; i < el.children.length; i++) {
      var c = el.children[i];
      if (c.tagName.toUpperCase() === 'SVG') continue;
      if (!INLINE[c.tagName]) return false;
      if (!opaque(c) && !toutInline(c)) return false;
    }
    return true;
  }

  function estBloc(el) {
    if (!el.children.length) return false;
    var texteDirect = false;
    for (var n = el.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3 && LETTRES.test(n.nodeValue)) { texteDirect = true; break; }
    }
    return texteDirect && toutInline(el);
  }

  function serialiser(el, elements) {
    var s = '';
    for (var n = el.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3) s += n.nodeValue;
      else if (n.nodeType === 1) {
        var i = elements.push(n) - 1;
        if (opaque(n)) s += '<' + i + '/>';
        else s += '<' + i + '>' + serialiser(n, elements) + '</' + i + '>';
      }
    }
    return s;
  }

  /* Replace les éléments d'origine dans la phrase traduite. */
  function reconstruire(el, traduction, elements) {
    var jetons = traduction.split(/(<\/?\d+\/?>)/);
    var vus = {};
    for (var k = 1; k < jetons.length; k += 2) vus[jetons[k].replace(/\D/g, '')] = 1;
    if (Object.keys(vus).length !== elements.length) return false;
    elements.forEach(function (e) {
      if (opaque(e)) return;
      while (e.firstChild) e.removeChild(e.firstChild);
    });
    while (el.firstChild) el.removeChild(el.firstChild);
    var pile = [el];
    jetons.forEach(function (j, rang) {
      var parent = pile[pile.length - 1];
      if (rang % 2 === 0) { if (j) parent.appendChild(document.createTextNode(j)); return; }
      if (j.charAt(1) === '/') { if (pile.length > 1) pile.pop(); return; }
      var e = elements[Number(j.replace(/\D/g, ''))];
      if (!e) return;
      parent.appendChild(e);
      if (j.charAt(j.length - 2) !== '/') pile.push(e);
    });
    return true;
  }

  function traduireAttributs(el) {
    ATTRIBUTS.forEach(function (a) {
      var v = el.getAttribute(a);
      if (!v) return;
      var r = traduireChaine(v);
      if (r !== v) el.setAttribute(a, r);
    });
    if (el.tagName === 'INPUT' && /^(submit|button|reset)$/.test(el.type) && el.value) {
      var r = traduireChaine(el.value);
      if (r !== el.value) el.value = r;
    }
  }

  function sansAccents(s) {
    return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[’']/g, ' ');
  }

  /* <option value="FR">France</option> : le nom du pays vient du navigateur. */
  function traduirePays(option) {
    var code = option.value;
    if (!/^[A-Z]{2}$/.test(code) || typeof Intl.DisplayNames !== 'function') return false;
    var m = /^(\+?[\d ]*\s+)?(.*)$/.exec(compacter(option.textContent));
    var francais = new Intl.DisplayNames(['fr'], { type: 'region' }).of(code);
    if (!m || !m[2] || !francais) return false;
    var a = sansAccents(m[2]);
    var b = sansAccents(francais);
    /* Une longue liste de codes à deux lettres est une liste de pays : le code
       suffit, même quand notre libellé diffère de celui du navigateur. */
    var liste = option.closest('select');
    if ((!liste || liste.options.length < 30) && a.indexOf(b) === -1 && b.indexOf(a) === -1) return false;
    var nom = new Intl.DisplayNames([langueActive], { type: 'region' }).of(code);
    option.textContent = (m[1] || '') + nom;
    return true;
  }

  function traduireNoeud(n) {
    if (n.nodeType === 3) {
      if (n.parentNode && n.parentNode.nodeType === 1 && ignore(n.parentNode)) return;
      var r = traduireChaine(n.nodeValue);
      if (r !== n.nodeValue) n.nodeValue = r;
      return;
    }
    if (n.nodeType !== 1) return;
    traduireAttributs(n);
    if (ignore(n) || (n.tagName === 'OPTION' && traduirePays(n))) return;
    if (estBloc(n)) {
      var elements = [];
      var cible = chercher(compacter(serialiser(n, elements)));
      if (cible != null && reconstruire(n, cible, elements)) {
        elements.forEach(traduireAttributs);
        return;
      }
    }
    for (var c = n.firstChild; c; ) {
      var suivant = c.nextSibling;
      traduireNoeud(c);
      c = suivant;
    }
  }

  var OBSERVE = { childList: true, subtree: true, characterData: true,
    attributes: true, attributeFilter: ATTRIBUTS };

  function surMutation(lot) {
    observateur.disconnect();
    var faits = new Set();
    lot.forEach(function (m) {
      var element = m.target.nodeType === 1 ? m.target : m.target.parentNode;
      if (element && element.closest && element.closest('[data-traduire="non"]')) return;
      if (m.type === 'attributes') traduireAttributs(m.target);
      else if (m.type === 'characterData') traduireNoeud(m.target);
      else if (m.addedNodes.length && !faits.has(m.target) && m.target.isConnected) {
        faits.add(m.target);
        traduireNoeud(m.target);
      }
    });
    observateur.observe(document.body, OBSERVE);
  }

  function preparerMotifs() {
    motifs = [];
    Object.keys(pages).forEach(function (cle) {
      /* Trop peu de texte fixe : le motif avalerait n'importe quelle phrase. */
      var fixe = cle.replace(/\{\d\}/g, '').match(/[A-Za-zÀ-ÿ]/g);
      if (!/\{\d\}/.test(cle) || !fixe || fixe.length < 5) return;
      var ordre = [];
      var colles = {};
      var source = cle.split(/(\{\d\})/).map(function (p, rang, morceaux) {
        var m = /^\{(\d)\}$/.exec(p);
        if (m) {
          ordre.push(m[1]);
          /* Collée à un mot, la partie variable peut être vide (singulier). */
          if (!/[A-Za-zÀ-ÿ]$/.test(morceaux[rang - 1] || '')) return '(.+?)';
          colles[m[1]] = true;
          return '(.*?)';
        }
        return p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }).join('');
      motifs.push({ regle: new RegExp('^' + source + '$'), traduction: pages[cle], ordre: ordre,
        colles: colles, poids: cle.length });
    });
    motifs.sort(function (a, b) { return b.poids - a.poids; });
  }

  function traduirePage() {
    document.title = document.title.split(' — ').map(function (p) {
      return traduireChaine(p);
    }).join(' — ');
    traduireNoeud(document.body);
    observateur = new MutationObserver(surMutation);
    observateur.observe(document.body, OBSERVE);
    ['alert', 'confirm'].forEach(function (nom) {
      var origine = window[nom].bind(window);
      window[nom] = function (message) { return origine(traduireChaine(String(message))); };
    });
  }

  /* <span data-ek-montant="+320000"> : montant d'exemple en centimes, affiché
     dans la monnaie de la banque. */
  function ecrireMontants() {
    var site = window.EKSite;
    var devise = site && site.currency && site.currency();
    if (!devise) return;
    document.querySelectorAll('[data-ek-montant]').forEach(function (el) {
      var brut = el.getAttribute('data-ek-montant');
      var valeur = (Number(brut) / 100) * (ECHELLE[devise] || 1);
      try {
        var base = new Intl.NumberFormat(site.locale(devise), { style: 'currency', currency: devise });
        var centimes = base.resolvedOptions().maximumFractionDigits > 0 && valeur % 1 !== 0 ? 2 : 0;
        var texte = new Intl.NumberFormat(site.locale(devise), { style: 'currency', currency: devise,
          minimumFractionDigits: centimes, maximumFractionDigits: centimes }).format(Math.abs(valeur));
        var signe = brut.charAt(0) === '+' ? '+ ' : brut.charAt(0) === '-' ? '− ' : '';
        el.textContent = signe + texte;
      } catch (_) {}
    });
  }

  /* ── Boot et choix ─────────────────────────────────────────────────── */

  function appliquerAuDom(racine) {
    (racine || document).querySelectorAll('[data-i18n]').forEach(function (el) {
      var vars = null;
      var brut = el.getAttribute('data-i18n-vars');
      if (brut) { try { vars = JSON.parse(brut); } catch (_) {} }
      var valeur = t(el.getAttribute('data-i18n'), vars);
      var attr = el.getAttribute('data-i18n-attr');
      if (attr) el.setAttribute(attr, valeur);
      else el.textContent = valeur;
    });
  }

  function estRtl() {
    var l = LANGUES.filter(function (x) { return x.code === langueActive; })[0];
    return !!(l && l.dir === 'rtl');
  }

  function orienter() {
    document.documentElement.setAttribute('lang', langueActive);
    document.documentElement.setAttribute('dir', estRtl() ? 'rtl' : 'ltr');
    if (estRtl() && !document.getElementById('ek-i18n-rtl')) {
      var l = document.createElement('link');
      l.id = 'ek-i18n-rtl';
      l.rel = 'stylesheet';
      l.href = '/shared/i18n-rtl.css';
      document.head.appendChild(l);
    }
  }

  /* Menu de choix de la langue, si la banque le permet. */
  function poserChoix() {
    /* Dans l'espace connecté, le choix est sur la page Profil. */
    if (!reglage.languageChoice || document.getElementById('ek-langue') ||
        document.querySelector('.topbar')) return;
    var choix = document.createElement('select');
    choix.id = 'ek-langue';
    choix.setAttribute('aria-label', 'Language');
    LANGUES.forEach(function (l) {
      var o = document.createElement('option');
      o.value = l.code;
      o.textContent = l.natif;
      choix.appendChild(o);
    });
    choix.value = langueActive;
    choix.addEventListener('change', function () { setLangue(choix.value); });
    var entete = document.querySelector('.header-right');
    var style = 'font:500 13px/1.2 system-ui,sans-serif;padding:6px 8px;border-radius:999px;' +
      'border:1px solid rgba(0,0,0,.15);background:#fff;color:#111;cursor:pointer;' +
      'width:auto;min-width:0;margin:0;height:auto;';
    if (entete) entete.insertBefore(choix, entete.firstChild);
    else {
      /* En haut de page, pour ne couvrir aucun champ en défilant. */
      style += 'position:absolute;right:12px;top:calc(12px + env(safe-area-inset-top,0px));' +
        'z-index:900;box-shadow:0 4px 16px rgba(0,0,0,.12);';
      document.body.appendChild(choix);
    }
    choix.style.cssText = style;
  }

  function activer(code) {
    langueActive = connue(code) ? code : SOURCE;
    orienter();
    var taches = [charger(langueActive)];
    if (langueActive !== SOURCE) taches.push(charger('pages-' + langueActive));
    try { localStorage.setItem('ekbanking:langue-active', langueActive); } catch (_) {}
    return Promise.all(taches).then(function (r) {
      dicoCourant = r[0];
      appliquerAuDom();
      ecrireMontants();
      if (r[1]) {
        pages = r[1];
        preparerMotifs();
        traduirePage();
      }
      poserChoix();
      document.dispatchEvent(new CustomEvent('eki18n:change', { detail: { code: langueActive } }));
    });
  }

  /* La page est traduite une fois : changer de langue la recharge. */
  function setLangue(code) {
    if (!connue(code) || !reglage.languageChoice) return Promise.resolve();
    try { localStorage.setItem(CLE_STOCKAGE, code); } catch (_) {}
    if (code === langueActive) return Promise.resolve();
    var url = new URL(location.href);
    url.searchParams.delete('lang');
    /* Le délai laisse partir l'enregistrement de la préférence (page Profil). */
    setTimeout(function () { location.replace(url.href); }, 400);
    return Promise.resolve();
  }

  /* Langue enregistrée par le client. Le cookie ek_csrf indique une session
     probable : on n'interroge pas le serveur pour un visiteur. */
  function preferenceDuClient() {
    if (!/(?:^|;\s*)ek_csrf=/.test(document.cookie || '')) return Promise.resolve(null);
    return fetch('/api/client/me/language')
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { return (d && d.preferredLanguage) || null; })
      .catch(function () { return null; });
  }

  function init() {
    if (pret) return pret;
    var config = window.EKSite && window.EKSite.ready ? window.EKSite.ready : Promise.resolve(null);
    pret = Promise.all([config, charger(SOURCE), preferenceDuClient()]).then(function (r) {
      dicoFallback = r[1];
      if (r[0] && r[0].locale) reglage = r[0].locale;
      return activer(determiner(r[2]));
    });
    return pret;
  }

  window.EKI18n = {
    init: init,
    t: t,
    setLangue: setLangue,
    langueCourante: function () { return langueActive; },
    choixAutorise: function () { return !!reglage.languageChoice; },
    estRtl: estRtl,
    traduire: traduireChaine,
    languesDisponibles: LANGUES.slice(),
    appliquerAuDom: appliquerAuDom,
  };
})();
