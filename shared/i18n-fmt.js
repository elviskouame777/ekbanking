/**
 * OpenBanking — Formateurs localisés (Pack 8).
 *
 * Expose window.EKFmt avec :
 *   · money(cents, devise?)  — « 1 234,56 € » (FR), « €1,234.56 » (EN), …
 *   · date(d, precision?)    — « 20 janv. 2026 » (FR), « Jan 20, 2026 » (EN), …
 *   · dateTime(d)            — date + heure
 *   · num(n)                 — « 1 234,56 »
 *
 * S'appuie sur Intl.NumberFormat et Intl.DateTimeFormat natifs du
 * navigateur : couvre toutes les langues, pas besoin de table ad hoc.
 * On aligne le locale sur EKI18n.langueCourante() et on écoute
 * 'eki18n:change' pour recréer les formateurs sans redémarrer les pages.
 *
 * Choix bancaire IMPORTANT : la devise est passée par la DONNÉE (ce que
 * le compte stocke en base), pas par la langue. Un client arabe en zone
 * euro voit « 1 234,56 € » en arabe LTR, pas « 1 234,56 درهم » — la
 * langue ne change PAS la devise réelle d'un compte.
 */
(function () {
  'use strict';

  /* Mapping ISO 639-1 → BCP 47 pour que les locales soient natives.
     el = grec ancien dans certaines libs, 'el-GR' lève l'ambiguité.
     ar-SA = arabe standard + chiffres hindous (٠١٢٣…), mais la convention
     bancaire reste les chiffres LATINS — on force donc 'ar-DZ' ou 'ar-TN'
     qui utilisent ٠-٩ ou numberingSystem explicite. On garde arabe avec
     chiffres latins pour la lisibilité des relevés. */
  var LOCALES = {
    fr: 'fr-FR',
    en: 'en-GB',
    de: 'de-DE',
    es: 'es-ES',
    el: 'el-GR',
    ar: 'ar-u-nu-latn', // arabe avec chiffres latins (bancaire)
  };

  var cacheMoney = {};
  var cacheDate = {};
  var cacheDateTime = {};
  var cacheNum = {};

  function locale() {
    var c = (window.EKI18n && window.EKI18n.langueCourante()) || 'fr';
    return LOCALES[c] || 'fr-FR';
  }

  function money(cents, devise) {
    devise = devise || 'EUR';
    var l = locale();
    var k = l + ':' + devise;
    if (!cacheMoney[k]) {
      cacheMoney[k] = new Intl.NumberFormat(l, {
        style: 'currency',
        currency: devise,
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
    }
    /* cents est l'unité comptable d'OpenBanking : on divise par 100 pour
       obtenir des unités majeures (euros, dollars). */
    return cacheMoney[k].format((cents || 0) / 100);
  }

  function date(d, precision) {
    if (!(d instanceof Date)) d = new Date(d);
    var l = locale();
    var k = l + ':' + (precision || 'medium');
    if (!cacheDate[k]) {
      cacheDate[k] = new Intl.DateTimeFormat(l, {
        year: 'numeric',
        month: precision === 'long' ? 'long' : 'short',
        day: 'numeric',
      });
    }
    return cacheDate[k].format(d);
  }

  function dateTime(d) {
    if (!(d instanceof Date)) d = new Date(d);
    var l = locale();
    if (!cacheDateTime[l]) {
      cacheDateTime[l] = new Intl.DateTimeFormat(l, {
        year: 'numeric', month: 'short', day: 'numeric',
        hour: '2-digit', minute: '2-digit',
      });
    }
    return cacheDateTime[l].format(d);
  }

  function num(n) {
    var l = locale();
    if (!cacheNum[l]) {
      cacheNum[l] = new Intl.NumberFormat(l, {
        minimumFractionDigits: 0,
        maximumFractionDigits: 2,
      });
    }
    return cacheNum[l].format(Number(n) || 0);
  }

  /* Reset des caches quand la langue change. */
  document.addEventListener('eki18n:change', function () {
    cacheMoney = {}; cacheDate = {}; cacheDateTime = {}; cacheNum = {};
  });

  window.EKFmt = { money: money, date: date, dateTime: dateTime, num: num };
})();
