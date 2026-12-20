/**
 * OpenBanking — Service Worker (Pack 6 PWA).
 *
 * Stratégies :
 * - NETWORK FIRST pour l'API (/api/*) : la banque est source de vérité, on
 *   ne doit JAMAIS servir un solde périmé depuis le cache. Le cache sert
 *   uniquement de bouchon « mode hors-ligne » pour afficher la dernière
 *   valeur lue, avec un badge que l'UI peut interpréter via un en-tête
 *   personnalisé X-From-Cache.
 * - CACHE FIRST pour la coquille statique (HTML/CSS/JS/polices) : rapide,
 *   fonctionne hors-ligne, invalidée à chaque bump de VERSION.
 * - PASS-THROUGH pour les requêtes POST/PUT/PATCH/DELETE : écrire au cache
 *   n'a aucun sens, et laisser croire à l'utilisateur qu'un virement a été
 *   enregistré alors que la requête n'est pas partie serait une faute.
 *
 * Portée : l'URL /sw.js est enregistrée depuis la racine, le SW contrôle
 * donc TOUT client-app/ (scope: '/'). public-site/ n'est PAS inclus
 * (strategiquement : le site vitrine ne nécessite pas de PWA).
 */

/* VERSION bumpée pour forcer une purge des caches v1 : la coquille est
   étendue aux pages des Packs 10-11 (membres, RIB QR, parrainage), qui
   restaient inaccessibles hors-ligne dans la v1. */
const VERSION = 'ekbanking-v2';
const COQUILLE = [
  '/app/dashboard.html',
  '/app/transfer.html',
  '/app/cards.html',
  '/app/budget.html',
  '/app/simulateur.html',
  '/app/beneficiaries.html',
  '/app/documents.html',
  '/app/messages.html',
  '/app/notifications.html',
  '/app/profile.html',
  /* Pack 10-11 : membres (co-titulaires / mandataires), RIB QR partageable,
     parrainage. Sans ces 3 entrées, ouvrir ces pages hors-ligne tombait
     sur le fallback dashboard. */
  '/app/membres.html',
  '/app/rib-qr.html',
  '/app/parrainage.html',
  '/app/style.css',
  '/app/app.js',
  '/app/manifest.webmanifest',
  '/shared/theme.css',
  '/shared/carte.css',
  '/shared/card-3d.css',
  '/shared/a11y.css',
  '/shared/site-config.js',
  '/shared/icons.js',
  '/shared/toast.js',
  '/shared/aide.js',
  '/shared/mobile-nav.js',
  '/shared/pied-client.js',
  '/shared/pwa.js',
  '/shared/carte.js',
  '/shared/card-3d.js',
];

self.addEventListener('install', (event) => {
  /* Précache de la coquille. On tolère les 404 individuels (un fichier
     renommé entre deux versions ne doit pas bloquer l'installation du SW).
     skipWaiting() fait passer le nouveau SW à l'activation immédiate — sans
     ça, un utilisateur avec un onglet ouvert reste sur l'ancien jusqu'à
     fermer tous ses onglets. */
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await Promise.all(COQUILLE.map(url =>
      cache.add(url).catch(() => { /* fichier manquant : on passe */ })
    ));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  /* Nettoyage des caches d'anciennes versions + claim : le SW prend la
     main sur toutes les pages déjà ouvertes sans attendre un reload. */
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  /* 1. Écritures : laisser passer, aucune mise en cache. */
  if (req.method !== 'GET') return;

  /* 2. API : network-first + fallback cache en mode offline, avec un
        header X-From-Cache injecté dans la Response de secours pour que
        l'UI puisse afficher « données hors ligne ». */
  if (url.pathname.startsWith('/api/')) {
    event.respondWith((async () => {
      try {
        const net = await fetch(req);
        /* On ne met EN CACHE que les lectures idempotentes de l'API qui
           réussissent (200), pour éviter de servir une erreur 401 ensuite
           comme s'il s'agissait d'une réponse légitime. */
        if (net.ok) {
          const cache = await caches.open(VERSION);
          cache.put(req, net.clone()).catch(() => {});
        }
        return net;
      } catch {
        const cached = await caches.match(req);
        if (cached) {
          const h = new Headers(cached.headers);
          h.set('X-From-Cache', '1');
          return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers: h });
        }
        return new Response(JSON.stringify({
          error: 'Vous êtes hors ligne. Reconnectez-vous pour effectuer cette opération.',
        }), { status: 503, headers: { 'Content-Type': 'application/json', 'X-From-Cache': 'miss' } });
      }
    })());
    return;
  }

  /* 3. Coquille statique : cache-first, revalidation en arrière-plan. */
  event.respondWith((async () => {
    const cached = await caches.match(req);
    if (cached) {
      /* Stale-while-revalidate : on sert le cache tout de suite, et on
         rafraîchit en arrière-plan. La prochaine navigation aura la
         version à jour sans jamais bloquer l'affichage. */
      fetch(req).then(net => {
        if (net.ok) caches.open(VERSION).then(c => c.put(req, net).catch(() => {}));
      }).catch(() => {});
      return cached;
    }
    try {
      const net = await fetch(req);
      if (net.ok && (url.origin === self.location.origin)) {
        const cache = await caches.open(VERSION);
        cache.put(req, net.clone()).catch(() => {});
      }
      return net;
    } catch {
      /* Page HTML offline et pas en cache : on retombe sur dashboard. */
      if (req.mode === 'navigate') {
        const fallback = await caches.match('/app/dashboard.html');
        if (fallback) return fallback;
      }
      return new Response('Hors ligne', { status: 503 });
    }
  })());
});
