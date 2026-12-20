/* =====================================================================
   OpenBanking — JEU D'ICÔNES PARTAGÉ
   ---------------------------------------------------------------------
   Icônes SVG au trait, dessinées à la main sur une grille de 24×24.
   Aucune police d'icônes, aucun CDN : tout est inline, donc l'application
   fonctionne hors ligne et sous une politique de sécurité stricte.

   DEUX FAÇONS DE S'EN SERVIR
   --------------------------
   1) Déclaratif (à privilégier) — poser un attribut dans le HTML :
        <span data-icon="wallet"></span>
        <a href="#" data-icon="logout" data-icon-label="Déconnexion">…</a>
      Au chargement, chaque élément portant data-icon reçoit le SVG
      correspondant EN PREMIER ENFANT, sans toucher au reste de son contenu.

   2) Impératif — pour du markup généré par JS :
        el.innerHTML = EKIcons.svg('bell') + 'Notifications';
        el.prepend(EKIcons.node('bell'));

   ACCESSIBILITÉ
   -------------
   Une icône seule est INVISIBLE pour un lecteur d'écran si on ne fait rien.
   - Icône décorative accompagnée de texte → aria-hidden (comportement par défaut).
   - Icône SEULE porteuse de sens (bouton profil, déconnexion, cloche) → il FAUT
     un libellé : soit data-icon-label="…", soit un aria-label sur le bouton.
     Sans libellé, le bouton est muet pour une personne aveugle.

   TAILLE ET COULEUR
   -----------------
   Les icônes héritent de la couleur du texte (stroke="currentColor") et se
   dimensionnent en em : elles suivent donc automatiquement la typographie.
   Pour forcer : <span data-icon="bell" data-icon-size="20"></span> (pixels).
   ===================================================================== */

(function () {
  "use strict";

  /* Corps des icônes : uniquement l'intérieur du <svg>, grille 24×24,
     tracé au trait (fill="none") pour rester lisible à toute taille. */
  var CHEMINS = {
    /* ── Navigation client ───────────────────────────── */
    wallet:
      '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H18a2 2 0 0 1 2 2v1"/><path d="M3 7.5V17a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2H5.5A2.5 2.5 0 0 1 3 7.5Z"/><circle cx="16.5" cy="13" r="1.25"/>',
    users:
      '<path d="M16 19v-1.5a3.5 3.5 0 0 0-3.5-3.5h-5A3.5 3.5 0 0 0 4 17.5V19"/><circle cx="10" cy="8" r="3.25"/><path d="M20 19v-1.5a3.5 3.5 0 0 0-2.6-3.38"/><path d="M15.5 5.13a3.25 3.25 0 0 1 0 5.74"/>',
    transfer:
      '<path d="M4 8h13"/><path d="m14 5 3 3-3 3"/><path d="M20 16H7"/><path d="m10 13-3 3 3 3"/>',
    card:
      '<rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M2.5 10h19"/><path d="M6 15h3"/>',
    /* Pack 4 — Icône « budget ». */
    chart:
      '<path d="M4 20V10"/><path d="M12 20V4"/><path d="M20 20v-7"/><path d="M3.5 20.5h17"/>',
    /* Pack 5 — Icône « calculator » pour le simulateur. */
    calculator:
      '<rect x="5" y="3" width="14" height="18" rx="2"/><rect x="7.5" y="5.5" width="9" height="3.5" rx="0.5"/><circle cx="9" cy="12.5" r="0.75"/><circle cx="12" cy="12.5" r="0.75"/><circle cx="15" cy="12.5" r="0.75"/><circle cx="9" cy="15.5" r="0.75"/><circle cx="12" cy="15.5" r="0.75"/><circle cx="15" cy="15.5" r="0.75"/><circle cx="9" cy="18.5" r="0.75"/><circle cx="12" cy="18.5" r="0.75"/><circle cx="15" cy="18.5" r="0.75"/>',
    /* Pack 11 — Icône « qr » : trois carrés de repérage + motif. */
    qr:
      '<rect x="3" y="3" width="6" height="6" rx="0.5"/><rect x="15" y="3" width="6" height="6" rx="0.5"/><rect x="3" y="15" width="6" height="6" rx="0.5"/><rect x="5" y="5" width="2" height="2" fill="currentColor"/><rect x="17" y="5" width="2" height="2" fill="currentColor"/><rect x="5" y="17" width="2" height="2" fill="currentColor"/><path d="M11 3v4M15 11h4M11 15v6M15 15v2M19 15v2M11 11h2M13 13h2M17 13h2"/>',
    user:
      '<circle cx="12" cy="8" r="3.5"/><path d="M5 19.5v-1A4.5 4.5 0 0 1 9.5 14h5a4.5 4.5 0 0 1 4.5 4.5v1"/>',
    bell:
      '<path d="M18 8.5a6 6 0 1 0-12 0c0 5-2 6.5-2 6.5h16s-2-1.5-2-6.5Z"/><path d="M13.7 19a2 2 0 0 1-3.4 0"/>',
    logout:
      '<path d="M9.5 20H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h3.5"/><path d="M15 16.5 19.5 12 15 7.5"/><path d="M19.5 12H9"/>',

    /* ── Navigation admin ────────────────────────────── */
    dashboard:
      '<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>',
    globe:
      '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/><path d="M12 3.5c2.2 2.3 3.4 5.3 3.4 8.5S14.2 18.2 12 20.5c-2.2-2.3-3.4-5.3-3.4-8.5S9.8 5.8 12 3.5Z"/>',
    shield:
      '<path d="M12 3.5 5 6.2v5c0 4.2 2.9 8.1 7 9.3 4.1-1.2 7-5.1 7-9.3v-5L12 3.5Z"/><path d="m9.2 12 2 2 3.6-3.8"/>',

    /* ── Actions ─────────────────────────────────────── */
    download:
      '<path d="M12 3.5v11"/><path d="m8 11 4 4 4-4"/><path d="M4.5 17.5v1A2.5 2.5 0 0 0 7 21h10a2.5 2.5 0 0 0 2.5-2.5v-1"/>',
    document:
      '<path d="M13.5 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9l-5.5-5.5Z"/><path d="M13.5 3.5V9H19"/><path d="M9 13.5h6"/><path d="M9 17h4"/>',
    eye: '<path d="M2.5 12S6 6.5 12 6.5 21.5 12 21.5 12 18 17.5 12 17.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.75"/>',
    "eye-off":
      '<path d="M10 6.8a8.6 8.6 0 0 1 2-.3c6 0 9.5 5.5 9.5 5.5a16 16 0 0 1-2.6 3.1"/><path d="M6.4 8.2A15.9 15.9 0 0 0 2.5 12S6 17.5 12 17.5c1.3 0 2.5-.26 3.6-.68"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="m4 4 16 16"/>',
    copy: '<rect x="9" y="9" width="11.5" height="11.5" rx="2"/><path d="M6.5 15H5a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 5 3.5h8.5A1.5 1.5 0 0 1 15 5v1.5"/>',
    edit: '<path d="M17 3.5 20.5 7 8.5 19H5v-3.5L17 3.5Z"/><path d="m14.5 6 3.5 3.5"/>',
    trash:
      '<path d="M4 6.5h16"/><path d="M9.5 6.5V5a1.5 1.5 0 0 1 1.5-1.5h2A1.5 1.5 0 0 1 14.5 5v1.5"/><path d="M6.5 6.5 7.3 19a2 2 0 0 0 2 1.9h5.4a2 2 0 0 0 2-1.9l.8-12.5"/>',
    plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7"/>',
    close: '<path d="M6 6l12 12"/><path d="M18 6 6 18"/>',
    lock: '<rect x="4.5" y="10" width="15" height="10.5" rx="2"/><path d="M8 10V7.5a4 4 0 0 1 8 0V10"/>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 6.5 8.5 6 8.5-6"/>',
    settings:
      '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.2 5.2l1.6 1.6M17.2 17.2l1.6 1.6M18.8 5.2l-1.6 1.6M6.8 17.2l-1.6 1.6"/>',
    info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5"/><path d="M12 7.6h.01"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5.2l3.2 1.9"/>',
    /* Trombone — bouton « joindre un fichier » de la messagerie. */
    paperclip:
      '<path d="M20 11.5 12.4 19a4.6 4.6 0 0 1-6.5-6.5l7.9-7.9a3.1 3.1 0 0 1 4.4 4.4l-7.9 7.9a1.6 1.6 0 0 1-2.2-2.2l7.2-7.2"/>',
    /* Double coche « lu » des bulles envoyées (une seule pour « remis »). */
    "check-double": '<path d="m2.5 12.5 4 4L14 9"/><path d="m11 16.5 1 1L21.5 8"/>',
    /* ── Triangle d'avertissement ─────────────────────────────────────
       Porté par les ALERTES CLIENTS (shared/alertes-client.js) : bannière
       d'annonce et fenêtre urgente. Il vit ICI, dans le catalogue, et non
       en SVG recopié dans une page — c'est ce qui garantit que toutes les
       icônes du produit gardent le même trait, la même grille et le même
       réglage d'accessibilité. Un SVG collé dans un fichier de page est
       une icône qui, au premier retouchage du jeu, restera en arrière.

       Dessiné sur la même grille 24×24 et au même trait que `info`, dont
       il reprend mot pour mot la barre et le point (`M12 …v… / M12 …h.01`)
       : les deux niveaux d'une alerte se lisent alors comme deux membres
       d'une même famille, pas comme deux pictogrammes empruntés ailleurs.
       Les coins sont arrondis par de petits arcs (rayon 1,5), sans quoi
       les pointes d'un triangle au trait s'affinent en épines à 16 px. */
    warning:
      '<path d="M10.7 4.1 2.9 17.5a1.5 1.5 0 0 0 1.3 2.3h15.6a1.5 1.5 0 0 0 1.3-2.3L13.3 4.1a1.5 1.5 0 0 0-2.6 0Z"/><path d="M12 9.4v4.3"/><path d="M12 16.7h.01"/>',
  };

  var TAILLE_PAR_DEFAUT = "1.05em";

  function balise(nom, opts) {
    opts = opts || {};
    var corps = CHEMINS[nom];
    if (!corps) return "";
    var taille = opts.size ? String(opts.size) + "px" : TAILLE_PAR_DEFAUT;
    var libelle = opts.label;
    var acces = libelle
      ? ' role="img" aria-label="' + String(libelle).replace(/"/g, "&quot;") + '"'
      : ' aria-hidden="true" focusable="false"';
    return (
      '<svg class="ek-icon ek-icon-' + nom + '" viewBox="0 0 24 24" width="' + taille + '" height="' + taille + '"' +
      ' fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"' +
      acces + ">" + corps + "</svg>"
    );
  }

  function noeud(nom, opts) {
    var html = balise(nom, opts);
    if (!html) return null;
    var d = document.createElement("div");
    d.innerHTML = html;
    return d.firstElementChild;
  }

  /** Remplit tous les [data-icon] d'un sous-arbre. Idempotent. */
  function appliquer(racine) {
    var cible = racine || document;
    var elements = cible.querySelectorAll("[data-icon]");
    for (var i = 0; i < elements.length; i++) {
      var el = elements[i];
      if (el.getAttribute("data-icon-done") === "1") continue;
      var svg = noeud(el.getAttribute("data-icon"), {
        size: el.getAttribute("data-icon-size") || null,
        label: el.getAttribute("data-icon-label") || null,
      });
      if (!svg) continue;
      el.insertBefore(svg, el.firstChild);
      el.setAttribute("data-icon-done", "1");
    }
  }

  window.EKIcons = {
    svg: balise,
    node: noeud,
    apply: appliquer,
    names: Object.keys(CHEMINS),
    has: function (n) {
      return Object.prototype.hasOwnProperty.call(CHEMINS, n);
    },
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      appliquer();
    });
  } else {
    appliquer();
  }
})();
