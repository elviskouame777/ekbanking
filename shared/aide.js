/* ======================================================================
   AIDE CONTEXTUELLE — le texte explicatif passe derrière une icône « ? »

   Chaque texte d'explication (class="hint" ou class="note") est replié
   derrière un vrai bouton « ? ». Au clic, le texte se déplie ; un second
   clic — ou la touche Échap — le replie.

   ----------------------------------------------------------------------
   CE QUI N'EST **JAMAIS** REPLIÉ, et pourquoi
   ----------------------------------------------------------------------

   1. Les RÉPONSES AUX ACTIONS : tout élément portant role="status",
      role="alert" ou aria-live, et tout .msg. Ce sont les phrases
      « virement créé », « carte bloquée », « code erroné ». Les mettre
      derrière un « ? » rendrait l'application muette : le client cliquerait
      sans jamais savoir si son opération a réussi ou échoué.

   2. Les textes qui portent un LIEN ou un CHAMP (« Pas encore de compte ?
      Ouvrir un compte », « Retour à mon espace »). Ce ne sont pas des
      explications, ce sont des chemins. Les replier les sortirait aussi de
      l'ordre de tabulation : un utilisateur au clavier perdrait la route.

   3. Les textes VIDES ou déjà masqués (hidden) au chargement : leur contenu
      est écrit par la page au moment voulu — ce sont des retours d'exécution
      déguisés, pas des explications.

   4. Les éléments marqués data-aide="non". C'est l'échappatoire explicite
      pour les textes qu'un script réécrit en cours de route (solde
      disponible, compte à rebours, nombre de codes de secours restants…) :
      les replier cacherait une donnée vivante.

   5. Les éléments de structure d'un tableau (<td>, <th>…) : les envelopper
      casserait la table.

   ----------------------------------------------------------------------
   ACCESSIBILITÉ
   ----------------------------------------------------------------------

   · Un vrai <button type="button">, donc atteignable au Tab et activable
     à l'Entrée comme à l'Espace, sans une ligne de code pour cela.
   · Zone tactile de 44×44 px au minimum (min-width / min-height, pas du
     rembourrage sur un <span>).
   · aria-expanded bascule à chaque ouverture ; aria-controls pointe l'id du
     texte révélé.
   · Intitulé accessible EXPLICITE — « Aide : les 10 chiffres remis à
     l'ouverture… » — et jamais le seul caractère « ? », qui serait annoncé
     « point d'interrogation, bouton ».
   · Échap referme et REND LE FOCUS au bouton.
   · Un texte qui sert de description à un champ (aria-describedby) n'est
     JAMAIS masqué par hidden : il est replié par rognage visuel et reste
     donc annoncé par le lecteur d'écran quand l'utilisateur entre dans le
     champ. Les autres, eux, passent par hidden : rien d'inutile ne traîne
     dans l'arbre d'accessibilité.

   Aucun innerHTML : le texte d'aide est déplacé tel quel, jamais réinterprété.
   ====================================================================== */
(function (window, document) {
  "use strict";

  if (window.EKAide) return;

  /* Toute la famille des textes explicatifs du projet. Il n'existe AUCUNE
     classe « note » nue : le projet décline le mot (zone-note, form-note,
     foot-note, contact-note…), et un simple `.note` n'en attraperait pas un
     seul. « note-cell » est volontairement absent : c'est une cellule de
     tableau qui porte une DONNÉE (la note d'un virement), pas une explication. */
  var SELECTEUR = [
    ".hint",
    ".note",
    ".zone-note",
    ".form-note",
    ".foot-note",
    ".contact-note",
    ".rub-contact-note",
    ".choix-note",
    ".rule-note"
  ].join(", ");

  /* Balises qu'on peut envelopper sans casser la mise en page environnante. */
  var BALISES_OK = { P: 1, DIV: 1, SPAN: 1, OL: 1, UL: 1, SMALL: 1 };

  /* Balises dont un enfant direct ne peut PAS être enveloppé (structure de
     tableau, éléments de liste…). */
  var PARENTS_INTERDITS = { TR: 1, TABLE: 1, THEAD: 1, TBODY: 1, TFOOT: 1, SELECT: 1, OPTGROUP: 1 };

  var FOCUSABLES = "a[href], button, input, select, textarea, [tabindex]";

  var compteur = 0;

  /* ------------------------------------------------------------------
     Décision : ce texte doit-il passer derrière un « ? » ?
     ------------------------------------------------------------------ */
  function estEligible(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.getAttribute("data-ek-aide") === "fait") return false;   // déjà traité
    if (el.getAttribute("data-aide") === "non") return false;       // opt-out explicite

    if (!BALISES_OK[el.tagName]) return false;
    if (el.parentNode && PARENTS_INTERDITS[el.parentNode.nodeName]) return false;

    /* Réponses aux actions et régions vivantes : intouchables. */
    if (el.classList.contains("msg")) return false;
    if (el.hasAttribute("role")) return false;
    if (el.hasAttribute("aria-live")) return false;

    /* Déjà masqué, ou encore vide : contenu piloté par la page. */
    if (el.hasAttribute("hidden")) return false;
    if (!el.textContent || el.textContent.trim() === "") return false;

    /* Chemins de navigation et champs : on ne les sort pas du flux ni de
       l'ordre de tabulation. */
    if (el.querySelector && el.querySelector(FOCUSABLES)) return false;

    /* Un texte replié dans un texte replié n'aurait aucun sens. */
    if (el.closest && el.closest(".ek-aide")) return false;

    return true;
  }

  /* ------------------------------------------------------------------
     Ce texte est-il la description accessible d'un champ ?
     ------------------------------------------------------------------ */
  function estDescriptionDeChamp(id) {
    if (!id) return false;
    var porteurs = document.querySelectorAll("[aria-describedby]");
    for (var i = 0; i < porteurs.length; i++) {
      var liste = (porteurs[i].getAttribute("aria-describedby") || "").split(/\s+/);
      for (var j = 0; j < liste.length; j++) {
        if (liste[j] === id) return true;
      }
    }
    return false;
  }

  /* Intitulé du bouton : le début du texte, coupé proprement sur un mot. */
  function intitule(texte) {
    var aide = window.EKI18n ? window.EKI18n.traduire("Aide") : "Aide";
    var brut = String(texte || "").replace(/\s+/g, " ").trim();
    if (!brut) return aide;
    if (brut.length <= 70) return aide + " : " + brut;
    var coupe = brut.slice(0, 70);
    var espace = coupe.lastIndexOf(" ");
    if (espace > 30) coupe = coupe.slice(0, espace);
    return aide + " : " + coupe + "…";
  }

  function idUnique(el) {
    if (el.id) return el.id;
    compteur += 1;
    el.id = "ek-aide-txt-" + compteur;
    return el.id;
  }

  /* ------------------------------------------------------------------
     Transformation d'un texte
     ------------------------------------------------------------------ */
  function transformer(el) {
    var id = idUnique(el);
    var description = estDescriptionDeChamp(id);

    /* Le conteneur suit la nature du texte : en ligne pour un <span>, en
       bloc pour le reste — sans quoi une mention en fin de phrase passerait
       à la ligne. */
    var enLigne = el.tagName === "SPAN" || el.tagName === "SMALL";
    var boite = document.createElement(enLigne ? "span" : "div");
    boite.className = "ek-aide" + (enLigne ? " ek-aide--en-ligne" : "");

    var bouton = document.createElement("button");
    bouton.type = "button";
    bouton.className = "ek-aide-bouton";
    bouton.setAttribute("aria-expanded", "false");
    bouton.setAttribute("aria-controls", id);
    bouton.title = "Afficher l'aide";

    var marque = document.createElement("span");
    marque.setAttribute("aria-hidden", "true");
    marque.textContent = "?";
    bouton.appendChild(marque);

    var nom = document.createElement("span");
    nom.className = "visually-hidden";
    nom.textContent = intitule(el.textContent);
    bouton.appendChild(nom);
    /* La traduction peut arriver après : l'intitulé suit le texte. */
    document.addEventListener("eki18n:change", function () {
      nom.textContent = intitule(el.textContent);
    });

    /* On insère la boîte à la place exacte du texte, puis on y range le
       texte : aucune autre position dans le document n'est modifiée. */
    el.parentNode.insertBefore(boite, el);
    boite.appendChild(bouton);
    boite.appendChild(el);

    el.classList.add("ek-aide-texte");
    el.setAttribute("data-ek-aide", "fait");

    /* DEUX techniques de repli, et le choix compte :
       · description d'un champ  → rognage visuel (.ek-aide-texte--rogne).
         Le nœud reste dans l'arbre d'accessibilité : le lecteur d'écran
         continue de l'annoncer à l'entrée dans le champ, comme avant.
       · texte ordinaire         → hidden. Il disparaît de l'arbre et de
         l'ordre de tabulation, ce qui est exactement voulu. */
    var replier, deplier;
    if (description) {
      el.classList.add("ek-aide-texte--rogne");
      replier = function () { el.classList.add("ek-aide-texte--rogne"); };
      deplier = function () { el.classList.remove("ek-aide-texte--rogne"); };
    } else {
      el.hidden = true;
      replier = function () { el.hidden = true; };
      deplier = function () { el.hidden = false; };
    }

    function ouvert() { return bouton.getAttribute("aria-expanded") === "true"; }

    function basculer(versOuvert) {
      bouton.setAttribute("aria-expanded", versOuvert ? "true" : "false");
      bouton.title = versOuvert ? "Masquer l'aide" : "Afficher l'aide";
      boite.classList.toggle("est-ouvert", versOuvert);
      if (versOuvert) deplier(); else replier();
    }

    bouton.addEventListener("click", function () { basculer(!ouvert()); });

    /* Échap referme et rend le focus au bouton : l'utilisateur au clavier ne
       se retrouve jamais posé sur un texte qui vient de disparaître.
       L'écoute est portée par la boîte, pas par le document : une seule aide
       se ferme, et jamais la fenêtre modale qui l'entoure. */
    boite.addEventListener("keydown", function (e) {
      if (e.key !== "Escape" && e.key !== "Esc") return;
      if (!ouvert()) return;
      e.stopPropagation();
      e.preventDefault();
      basculer(false);
      try { bouton.focus(); } catch (err) { /* ignoré */ }
    });
  }

  /* ------------------------------------------------------------------
     Application à un sous-arbre
     ------------------------------------------------------------------ */
  function apply(root) {
    var scope = root || document;
    if (!scope || typeof scope.querySelectorAll !== "function") return 0;
    var faits = 0;
    var noeuds = scope.querySelectorAll(SELECTEUR);
    for (var i = 0; i < noeuds.length; i++) {
      if (!estEligible(noeuds[i])) continue;
      try {
        transformer(noeuds[i]);
        faits += 1;
      } catch (err) {
        /* Un texte récalcitrant ne vaut pas une page cassée : il reste
           simplement affiché en clair, comme avant. */
      }
    }
    return faits;
  }

  window.EKAide = { apply: apply };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { apply(document); });
  } else {
    apply(document);
  }
})(window, document);
