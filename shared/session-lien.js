/* ═══════════════════════════════════════════════════════════════════════════
   LIENS « ESPACE CLIENT » DU SITE VITRINE — RACCOURCI QUAND UNE SESSION EXISTE

   CE QUE ÇA CORRIGE. Les vingt et un liens « Accéder à mon compte », « Accéder
   à mon espace », « J'ai déjà un compte » et « Espace client » de la vitrine
   pointent tous, en dur, sur /app/login.html. Un client déjà connecté qui
   revenait par la vitrine passait donc obligatoirement par la page de
   connexion : deux feuilles de style, trois scripts et un aller-retour d'API à
   traverser avant d'atterrir enfin sur son tableau de bord. La vitrine est
   servie par le MÊME domaine que l'espace client : elle peut constater la
   session et envoyer directement au bon endroit.

   LE SENS DE LA MÉCANIQUE. Le HTML garde /app/login.html écrit en dur. Ce
   script ne fait que RACCOURCIR. S'il ne s'exécute pas — JavaScript coupé,
   fichier absent, erreur —, les liens mènent à la connexion, c'est-à-dire au
   comportement sûr d'aujourd'hui. Jamais l'inverse.

   POURQUOI L'ÉCHÉANCE EST RELUE. La seule présence d'un jeton ne suffit pas.
   dashboard.html ne renvoie PAS vers la connexion quand l'API répond 401 :
   y expédier un client dont le jeton est mort lui donnerait une page d'erreurs
   sans chemin de retour évident. Le jeton est un JWT, il porte son échéance :
   on la relit ici, et on ne raccourcit que pour une session encore vivante.
   C'est une lecture LOCALE et un simple aiguillage de confort — elle n'accorde
   aucun droit et ne remplace aucune vérification : le serveur revalide le jeton
   à chaque requête (backend/src/lib/auth.ts, requireClient).

   LE JETON RÉVOQUÉ EST TRAITÉ À LA SOURCE, PAS ICI. Un jeton non expiré mais
   révoqué côté serveur — mot de passe changé (tokenVersion) ou compte suspendu
   — passe forcément ce filtre : AUCUNE lecture locale du jeton ne peut connaître
   tokenVersion ni le statut du compte, seul le serveur les connaît. Durcir
   sessionVivante() serait donc une illusion de correctif. C'est api()
   (client-app/app.js) qui a été corrigé : un 401 sur une route de session efface
   la session et renvoie à la connexion. Toutes les pages de l'espace client en
   profitent d'un coup, et ce raccourci devient inoffensif — au pire il conduit à
   une page qui se rend elle-même à la connexion.

   PÉRIMÈTRE STRICT : ce fichier n'est chargé que par les pages de public-site/,
   et il ne touche QUE les ancres dont le href vaut exactement /app/login.html.
   Les liens « Ouvrir un compte » (/app/register.html), les liens internes de
   l'espace client et la déconnexion (app.js) sont hors d'atteinte — récrire
   celle-ci renverrait un client qui se déconnecte vers l'espace qu'il quitte.
   ═══════════════════════════════════════════════════════════════════════════ */
(function () {
  "use strict";

  var CLE_JETON = "ek_client_token";
  var CONNEXION = "/app/login.html";
  var ESPACE = "/app/dashboard.html";
  var MARQUE = "data-ek-raccourci"; // pose la trace de ce que NOUS avons changé
  /* Marge de sécurité : un jeton qui expire dans la seconde ne vaut pas la peine
     d'être suivi, et les horloges des postes clients dérivent. */
  var MARGE_MS = 60000;

  /** Même lecture que getToken() (client-app/app.js) : "undefined" et "null"
      sont des chaînes truthy laissées par un ancien défaut, pas des jetons. */
  function jeton() {
    try {
      var brut = window.localStorage.getItem(CLE_JETON);
      if (!brut || brut === "undefined" || brut === "null") return null;
      return brut;
    } catch (e) {
      return null; // stockage interdit (navigation privée stricte) : aucune session connue
    }
  }

  /** Échéance inscrite DANS le jeton, en base64url. Toute anomalie — jeton
      illisible, rôle inattendu, échéance absente — vaut « pas de session » :
      le lien reste sur la connexion, qui est le comportement sûr. */
  function sessionVivante(brut) {
    var morceaux = String(brut).split(".");
    if (morceaux.length !== 3) return false;
    var charge;
    try {
      var b64 = morceaux[1].replace(/-/g, "+").replace(/_/g, "/");
      while (b64.length % 4 !== 0) b64 += "=";
      charge = JSON.parse(window.atob(b64));
    } catch (e) {
      return false;
    }
    if (!charge || charge.role !== "CLIENT") return false;
    var echeance = Number(charge.exp);
    if (!isFinite(echeance) || echeance <= 0) return false;
    return echeance * 1000 - MARGE_MS > Date.now();
  }

  /* Bidirectionnel À DESSEIN. Un client peut se déconnecter dans un autre
     onglet, puis revenir sur celui-ci par le bouton « précédent » : les liens
     doivent alors retrouver la connexion. On ne remet en arrière que les ancres
     portant notre marque — jamais un lien qu'une autre partie du site aurait
     posé. */
  function ajuster() {
    var vivante = false;
    var brut = jeton();
    if (brut) vivante = sessionVivante(brut);

    var ancres = document.getElementsByTagName("a");
    for (var i = 0; i < ancres.length; i++) {
      var a = ancres[i];
      var href = a.getAttribute("href");
      if (vivante) {
        if (href !== CONNEXION) continue;
        a.setAttribute("href", ESPACE);
        a.setAttribute(MARQUE, "1");
      } else if (a.getAttribute(MARQUE)) {
        a.setAttribute("href", CONNEXION);
        a.removeAttribute(MARQUE);
      }
    }
  }

  /* Chargé avec `defer`, ce script s'exécute sur un document déjà analysé ;
     le test reste par prudence, il coûte une comparaison. */
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", ajuster);
  } else {
    ajuster();
  }

  /* ── ANCRES CRÉÉES APRÈS COUP ────────────────────────────────────────────
     Une passe unique ne suffit pas, et c'est la mesure qui l'a montré : le
     carrousel de la page d'accueil fabrique ses diapositives en JavaScript,
     à la réponse de /api/site-config, donc APRÈS ce script. Son lien
     « Accéder à mon espace » restait le seul, sur les vingt et un, à ramener
     un client connecté vers le formulaire de connexion.
     L'observateur ne surveille que les AJOUTS de nœuds ; ajuster() ne modifie
     que des attributs, il ne peut donc pas se rappeler lui-même. Le travail
     est reporté d'une image pour ne pas repasser sur la liste des ancres à
     chaque nœud d'un lot. */
  if (typeof window.MutationObserver === "function") {
    var prevu = false;
    var observateur = new window.MutationObserver(function (lots) {
      if (prevu) return;
      for (var i = 0; i < lots.length; i++) {
        var ajouts = lots[i].addedNodes;
        for (var j = 0; j < ajouts.length; j++) {
          var n = ajouts[j];
          if (n.nodeType !== 1) continue;
          if (n.nodeName === "A" || (n.querySelector && n.querySelector("a"))) {
            prevu = true;
            window.setTimeout(function () { prevu = false; ajuster(); }, 0);
            return;
          }
        }
      }
    });
    observateur.observe(document.documentElement, { childList: true, subtree: true });
  }

  /* Restauration depuis le cache de navigation : aucun script n'est réexécuté,
     et les liens pourraient dater d'avant une déconnexion. */
  window.addEventListener("pageshow", function (ev) {
    if (ev.persisted) ajuster();
  });

  /* Connexion ou déconnexion dans un AUTRE onglet : l'événement ne se déclenche
     que là, jamais dans l'onglet qui a écrit. */
  window.addEventListener("storage", function (ev) {
    if (!ev.key || ev.key === CLE_JETON) ajuster();
  });
})();
