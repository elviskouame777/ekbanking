/**
 * OpenBanking — Enregistrement du Service Worker + bouton « Installer l'app ».
 *
 * Appelé depuis toutes les pages authentifiées via une balise <script>. Le
 * SW n'est enregistré QUE côté HTTPS (ou localhost), parce que
 * navigator.serviceWorker est désactivé en HTTP par la spec PWA. En HTTP
 * dev sans TLS, le script est inerte — l'UI reste identique.
 *
 * L'événement beforeinstallprompt est capturé pour dérouler nous-mêmes le
 * bouton d'installation (iOS Safari n'envoie PAS cet événement : on cache
 * le bouton sur ce navigateur et on reste muet, l'ajout à l'écran d'accueil
 * y passe par Partager → Ajouter à l'écran d'accueil et nous n'avons pas
 * la main dessus).
 */
(function () {
  'use strict';

  /* Enregistrement du service worker : silencieux en cas d'échec pour ne
     jamais polluer la console du titulaire. */
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    window.addEventListener('load', function () {
      /* Scope '/app/' : le service worker ne contrôle que l'espace
         authentifié du titulaire, pas le site vitrine ni l'admin. Le
         fichier /app/sw.js est servi par Fastify via fastifyStatic avec
         prefix '/app/' (voir backend/src/server.ts). */
      navigator.serviceWorker.register('/app/sw.js', { scope: '/app/' }).catch(function () {});
    });
  }

  /* Bouton « Installer » posé en bas à droite quand le navigateur propose
     l'installation. Chrome/Edge/Android émettent beforeinstallprompt ;
     iOS Safari ne l'émet PAS — pas de bouton proposé sur iOS. */
  var deferredPrompt = null;
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    deferredPrompt = e;
    poserBouton();
  });

  /* Nom de la banque affichée (site-config.js), sinon le nom d'origine. */
  function marque() {
    var cfg = window.EKSite && window.EKSite.config;
    return (cfg && cfg.brand && cfg.brand.full) || 'OpenBanking';
  }

  function poserBouton() {
    if (document.getElementById('ek-pwa-install')) return;
    var b = document.createElement('button');
    b.id = 'ek-pwa-install';
    b.type = 'button';
    b.textContent = '📱 Installer l\'application';
    b.setAttribute('aria-label', 'Installer ' + marque() + ' sur cet appareil');
    b.style.cssText = [
      'position:fixed', 'bottom:76px', 'right:16px', 'z-index:9000',
      'padding:12px 18px', 'border-radius:999px',
      'background:var(--ek-primary,#059669)', 'color:#fff', 'border:0',
      'box-shadow:0 8px 24px rgba(5,150,105,.35)',
      'font-size:14px', 'font-weight:600', 'cursor:pointer',
    ].join(';');
    b.addEventListener('click', async function () {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      var choice = await deferredPrompt.userChoice.catch(function () { return { outcome: 'dismissed' }; });
      deferredPrompt = null;
      b.remove();
      if (choice.outcome === 'accepted' && window.EKToast) {
        EKToast.ok(marque() + ' est désormais installée sur votre appareil.');
      }
    });
    document.body.appendChild(b);
  }

  /* Une fois installée, Chrome émet appinstalled : on peut retirer le
     bouton si on l'avait laissé, et confirmer visuellement. */
  window.addEventListener('appinstalled', function () {
    var b = document.getElementById('ek-pwa-install');
    if (b) b.remove();
    if (window.EKToast) EKToast.ok('Application ajoutée à votre écran d\'accueil.');
  });
})();
