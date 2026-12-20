/* ==========================================================================
   OpenBanking — INTERACTIONS DE LA CARTE BANCAIRE 3D
   Fichier : /shared/card-3d.js
   Chargement : <script src="/shared/card-3d.js" defer></script>

   Pour chaque .ek-card3d présent sur la page :
     · ajoute role="button", tabindex="0" si absents,
     · flip au clic, à Entrée, ou à Espace,
     · aria-pressed mis à jour pour les lecteurs d'écran,
     · aria-label contextuel (« Afficher le CVV » / « Masquer le CVV »).

   Idempotent : un attribut data-ek-card3d-bound empêche le double-binding
   si le JS est injecté plusieurs fois (navigation SPA, hot reload).

   JavaScript classique, aucune dépendance.
   ========================================================================== */

(function () {
  "use strict";
  if (window.EKCard3D) return;

  function bindCard(card) {
    if (card.dataset.ekCard3dBound === "1") return;
    card.dataset.ekCard3dBound = "1";
    if (!card.hasAttribute("role")) card.setAttribute("role", "button");
    if (!card.hasAttribute("tabindex")) card.setAttribute("tabindex", "0");
    card.setAttribute("aria-pressed", "false");
    updateLabel(card);
    card.addEventListener("click", function (ev) {
      if (ev.target && ev.target.closest && ev.target.closest("a,button,input,textarea,select")) return;
      toggle(card);
    });
    card.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" || ev.key === " " || ev.key === "Spacebar") {
        ev.preventDefault();
        toggle(card);
      }
    });
  }

  function toggle(card) {
    var flipped = card.classList.toggle("flipped");
    card.setAttribute("aria-pressed", flipped ? "true" : "false");
    updateLabel(card);
  }

  function updateLabel(card) {
    var flipped = card.classList.contains("flipped");
    var current = card.getAttribute("aria-label") || "";
    if (/CVV|verso|recto|dos/i.test(current)) return;
    card.setAttribute("aria-label", flipped ? "Carte affichée au verso, montre le CVV" : "Carte affichée au recto, cliquer pour voir le CVV");
  }

  function bindAll(root) {
    root = root || document;
    var cards = root.querySelectorAll(".ek-card3d");
    for (var i = 0; i < cards.length; i++) bindCard(cards[i]);
  }

  function init() { bindAll(document); }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  /* API publique pour binder une carte créée dynamiquement (après un fetch
     qui ajoute une nouvelle carte à la liste). */
  window.EKCard3D = { bind: bindAll, toggle: toggle };
})();
