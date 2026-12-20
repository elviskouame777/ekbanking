/**
 * OpenBanking — Internationalisation (Pack 7).
 *
 * Module AUTONOME, aucune dépendance. Expose window.EKI18n avec :
 *   · init()                   — à appeler au boot
 *   · t(cle, vars?)            — traduit une clé, interpole {{var}}
 *   · setLangue(code)          — change la langue (persisté localStorage)
 *   · langueCourante()         — code ISO (fr, en, de, ar, es, el)
 *   · estRtl()                 — true pour l'arabe
 *   · languesDisponibles       — [{code, label, dir}]
 *
 * Choix de conception :
 * - Dictionnaires chargés PAR JSON depuis /shared/i18n/<code>.json. Pas de
 *   catalogue monolithique inline dans le JS : on peut mettre à jour une
 *   traduction sans toucher au code. Le navigateur cache le JSON entre
 *   navigations.
 * - Le FRANÇAIS reste la source : les clés absentes d'une autre langue
 *   retombent sur fr.json, qui agit comme contrat d'interface. Cette
 *   stratégie a un coût (chargement de 2 JSON si langue ≠ fr) mais rend
 *   toute traduction manquante INVISIBLE au titulaire (pas de "key.not.found").
 * - Auto-remplacement des éléments [data-i18n="cle"] au boot. Supporte
 *   data-i18n-attr="attr" pour poser dans un attribut (placeholder, aria-label)
 *   et data-i18n-vars='{"n":"5"}' pour interpoler.
 * - RTL : si la langue est rtl, pose dir="rtl" sur <html> et charge
 *   /shared/i18n-rtl.css qui inverse les marges/padding directionnels.
 */
(function () {
  'use strict';

  var CODES = ['fr', 'en', 'de', 'ar', 'es', 'el'];
  var LANGUES = [
    { code: 'fr', label: 'Français',  natif: 'Français',   dir: 'ltr', drapeau: '🇫🇷' },
    { code: 'en', label: 'Anglais',   natif: 'English',    dir: 'ltr', drapeau: '🇬🇧' },
    { code: 'de', label: 'Allemand',  natif: 'Deutsch',    dir: 'ltr', drapeau: '🇩🇪' },
    { code: 'ar', label: 'Arabe',     natif: 'العربية',    dir: 'rtl', drapeau: '🇸🇦' },
    { code: 'es', label: 'Espagnol',  natif: 'Español',    dir: 'ltr', drapeau: '🇪🇸' },
    { code: 'el', label: 'Grec',      natif: 'Ελληνικά',   dir: 'ltr', drapeau: '🇬🇷' },
  ];
  var FALLBACK = 'fr';
  var CLE_STOCKAGE = 'ekbanking:langue';

  var dicoCourant = {};
  var dicoFallback = {};
  var langueActive = FALLBACK;

  /* Détermine la langue à utiliser au boot.
     Priorité (décroissante) :
     1. Paramètre d'URL ?lang=XX  — pour partage de lien préconfiguré
     2. localStorage               — choix précédent du titulaire
     3. Préférence serveur         — champ User.preferredLanguage posé en DB
     4. navigator.language          — langue du navigateur
     5. Fallback français
     Le choix est ensuite PERSISTÉ dans localStorage. */
  function determiner(preferenceServeur) {
    var params = new URLSearchParams(location.search);
    var urlLang = params.get('lang');
    if (urlLang && CODES.indexOf(urlLang) !== -1) return urlLang;
    var stocke = null;
    try { stocke = localStorage.getItem(CLE_STOCKAGE); } catch (_) {}
    if (stocke && CODES.indexOf(stocke) !== -1) return stocke;
    if (preferenceServeur && CODES.indexOf(preferenceServeur) !== -1) return preferenceServeur;
    var nav = (navigator.language || '').toLowerCase().split('-')[0];
    if (CODES.indexOf(nav) !== -1) return nav;
    return FALLBACK;
  }

  /* Charge un dictionnaire. Les JSON sont servis en statique depuis
     /shared/i18n/<code>.json par Fastify fastifyStatic. */
  function charger(code) {
    return fetch('/shared/i18n/' + code + '.json', { cache: 'force-cache' })
      .then(function (r) { if (!r.ok) throw new Error('404'); return r.json(); })
      .catch(function () { return {}; });
  }

  /* Résout une clé « a.b.c » dans un dictionnaire plat ou arborescent.
     On accepte les deux pour laisser au traducteur le choix du style. */
  function resoudre(dico, cle) {
    if (!dico) return null;
    if (dico[cle] !== undefined) return dico[cle];
    var parties = cle.split('.');
    var ref = dico;
    for (var i = 0; i < parties.length; i++) {
      if (ref && typeof ref === 'object' && parties[i] in ref) ref = ref[parties[i]];
      else return null;
    }
    return typeof ref === 'string' ? ref : null;
  }

  function interpoler(s, vars) {
    if (!s || !vars) return s;
    return s.replace(/\{\{(\w+)\}\}/g, function (m, k) {
      return vars[k] != null ? String(vars[k]) : m;
    });
  }

  function t(cle, vars) {
    var s = resoudre(dicoCourant, cle);
    if (s == null) s = resoudre(dicoFallback, cle);
    if (s == null) s = cle; // visibilité : si une clé manque, on la voit
    return interpoler(s, vars);
  }

  /* Remplace le TEXTE visible OU un ATTRIBUT selon data-i18n-attr. Les
     éléments sans data-i18n-attr voient leur textContent remplacé (safe
     vis-à-vis de XSS : textContent n'évalue jamais de HTML). */
  function appliquerAuDom(racine) {
    (racine || document).querySelectorAll('[data-i18n]').forEach(function (el) {
      var cle = el.getAttribute('data-i18n');
      var attr = el.getAttribute('data-i18n-attr');
      var vars = null;
      var raw = el.getAttribute('data-i18n-vars');
      if (raw) { try { vars = JSON.parse(raw); } catch (_) {} }
      var val = t(cle, vars);
      if (attr) el.setAttribute(attr, val);
      else el.textContent = val;
    });
    /* Attribute lang/dir au document pour accessibilité + CSS RTL. */
    document.documentElement.setAttribute('lang', langueActive);
    document.documentElement.setAttribute('dir', estRtl() ? 'rtl' : 'ltr');
  }

  function estRtl() {
    var l = LANGUES.find(function (x) { return x.code === langueActive; });
    return !!(l && l.dir === 'rtl');
  }

  /* Charge et applique une langue. Idempotent. */
  function setLangue(code) {
    if (CODES.indexOf(code) === -1) code = FALLBACK;
    langueActive = code;
    try { localStorage.setItem(CLE_STOCKAGE, code); } catch (_) {}

    /* Pose/retire la feuille RTL. Avantage de charger dynamiquement :
       les utilisateurs non-arabe n'ont pas 100 règles CSS d'inversion
       qu'ils n'utilisent pas. */
    var rtlLink = document.getElementById('ek-i18n-rtl');
    if (estRtl() && !rtlLink) {
      var l = document.createElement('link');
      l.id = 'ek-i18n-rtl';
      l.rel = 'stylesheet';
      l.href = '/shared/i18n-rtl.css';
      document.head.appendChild(l);
    } else if (!estRtl() && rtlLink) {
      rtlLink.remove();
    }

    return charger(code).then(function (d) {
      dicoCourant = d;
      appliquerAuDom();
      document.dispatchEvent(new CustomEvent('eki18n:change', { detail: { code: code } }));
    });
  }

  /* Boot : charge le fallback français (toujours), puis la langue active. */
  function init(opts) {
    opts = opts || {};
    return charger(FALLBACK).then(function (fr) {
      dicoFallback = fr;
      var cible = determiner(opts.preferenceServeur);
      return setLangue(cible);
    });
  }

  window.EKI18n = {
    init: init,
    t: t,
    setLangue: setLangue,
    langueCourante: function () { return langueActive; },
    estRtl: estRtl,
    languesDisponibles: LANGUES.slice(),
    appliquerAuDom: appliquerAuDom,
  };
})();
