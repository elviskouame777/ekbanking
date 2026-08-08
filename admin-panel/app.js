const TOKEN_KEY = "ek_admin_token";
const ADMIN_KEY = "ek_admin_user";

function getToken() { return localStorage.getItem(TOKEN_KEY); }
function getAdmin() { try { return JSON.parse(localStorage.getItem(ADMIN_KEY) || "null"); } catch { return null; } }
function setSession(token, admin) {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(ADMIN_KEY, JSON.stringify(admin));
}
function clearSession() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(ADMIN_KEY);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}),
      ...(options.headers || {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.formErrors?.[0] || data?.error || `Erreur ${res.status}`);
  return data;
}

function requireAuth() {
  if (!getToken()) window.location.href = "/admin/login.html";
}

function logout() {
  clearSession();
  window.location.href = "/admin/login.html";
}

/**
 * Échappe une donnée avant de l'insérer dans du HTML.
 *
 * TOUT ce qui vient de l'API est saisi par un client (nom, email, motif de virement)
 * et doit être traité comme du texte, jamais comme du balisage : sans cet échappement,
 * un motif contenant <img src=x onerror=...> s'exécutait dans la page de l'admin et
 * pouvait lui voler son jeton. Les pages construites avec make()/textContent sont
 * déjà sûres ; celle-ci sert aux gabarits en innerHTML.
 */
function esc(value) {
  return String(value === undefined || value === null ? "" : value).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );
}

function money(amount, currency = "XOF") {
  const n = Number(amount);
  return `${n.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

function formatDate(iso) {
  return new Date(iso).toLocaleString("fr-FR", { dateStyle: "medium", timeStyle: "short" });
}

function showMsg(el, text, type = "info") {
  el.textContent = text;
  el.className = `msg ${type}`;
  el.style.display = text ? "block" : "none";
}

/* =====================================================================
   NOM D'UN FICHIER TÉLÉCHARGÉ — CELUI DU SERVEUR, JAMAIS CELUI DU CLIENT

   Les pièces du dossier et les justificatifs de virement sont déposés PAR
   LE CLIENT, qui en choisit librement le nom ET l'extension. Poser ce nom
   dans `a.download` faisait atterrir « RIB.exe » ou « attestation.hta »
   dans le dossier « Téléchargements » d'un employé de la banque, sur un
   bouton libellé « Ouvrir la pièce » — et les en-têtes de protection du
   serveur (attachment, nosniff, CSP sandbox) n'y pouvaient rien : ils
   gouvernent une navigation, pas un fetch() suivi d'un a.download.

   Le serveur compose désormais un nom sûr (libellé de la pièce +
   extension RÉELLE, prouvée par les octets) et le pose dans
   Content-Disposition. C'est CELUI-LÀ qu'on lit ici. Jumeau exact de
   ekNomDepuisEntete() dans client-app/app.js.
   ===================================================================== */
function ekNomDepuisEntete(entete, repli) {
  if (!entete) return repli;
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(entete);
  if (!m || !m[1]) return repli;
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

/**
 * Petite fiche d'information sur l'administrateur connecté.
 *
 * Il n'existe pas de page « profil administrateur » : l'icône de tête de la
 * barre de navigation ouvre donc cette fiche plutôt que de pointer vers un lien
 * mort. Toutes les valeurs sont posées en textContent — le nom et l'email
 * viennent de la base et ne doivent jamais être interprétés comme du balisage.
 */
function showAdminCard() {
  const admin = getAdmin() || {};
  const opener = document.activeElement;

  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";

  const modal = document.createElement("div");
  modal.className = "modal";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-labelledby", "admin-card-title");

  const title = document.createElement("h3");
  title.id = "admin-card-title";
  title.textContent = "Compte administrateur";
  modal.appendChild(title);

  const ROLES = { SUPERADMIN: "Super-administrateur", ADMIN: "Administrateur", VIEWER: "Lecture seule" };
  const lignes = [
    ["Nom", admin.name || "—"],
    ["Adresse email", admin.email || "—"],
    ["Rôle", ROLES[admin.role] || admin.role || "—"],
  ];
  lignes.forEach(([libelle, valeur]) => {
    const p = document.createElement("p");
    p.style.margin = "0 0 var(--ek-sp-3)";
    const strong = document.createElement("strong");
    strong.textContent = libelle + " : ";
    p.appendChild(strong);
    p.appendChild(document.createTextNode(String(valeur)));
    modal.appendChild(p);
  });

  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = "Ces informations sont celles de la session en cours.";
  modal.appendChild(hint);

  /* ── Changement du mot de passe ──────────────────────────────────────
     Le premier administrateur est créé par le seed avec un mot de passe issu
     d'une variable d'environnement, qui reste donc visible dans la console de
     l'hébergeur. Cet écran est ce qui rend applicable la consigne « changez-le
     dès la première connexion » du guide de déploiement. */
  const sep = document.createElement("hr");
  sep.style.cssText = "border:0;border-top:1px solid var(--ek-line);margin:var(--ek-sp-5) 0;";
  modal.appendChild(sep);

  const sousTitre = document.createElement("h4");
  sousTitre.textContent = "Changer mon mot de passe";
  sousTitre.style.margin = "0 0 var(--ek-sp-3)";
  modal.appendChild(sousTitre);

  const form = document.createElement("form");
  form.id = "admin-password-form";
  form.noValidate = true;

  const champ = (id, libelle, aide) => {
    const l = document.createElement("label");
    l.setAttribute("for", id);
    l.textContent = libelle;
    const i = document.createElement("input");
    i.type = "password";
    i.id = id;
    i.required = true;
    i.autocomplete = id === "admin-current-pw" ? "current-password" : "new-password";
    form.appendChild(l);
    form.appendChild(i);
    if (aide) {
      const h = document.createElement("p");
      h.className = "hint";
      h.textContent = aide;
      h.style.margin = "4px 0 0";
      form.appendChild(h);
    }
    return i;
  };

  const actuel = champ("admin-current-pw", "Mot de passe actuel");
  const nouveau = champ("admin-new-pw", "Nouveau mot de passe", "10 caractères minimum.");
  const confirme = champ("admin-confirm-pw", "Confirmer le nouveau mot de passe");

  const retour = document.createElement("div");
  retour.className = "msg";
  retour.style.display = "none";
  retour.setAttribute("role", "status");
  retour.setAttribute("aria-live", "polite");
  form.appendChild(retour);

  const valider = document.createElement("button");
  valider.type = "submit";
  valider.textContent = "Modifier le mot de passe";
  valider.style.marginTop = "var(--ek-sp-4)";
  form.appendChild(valider);
  modal.appendChild(form);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    showMsg(retour, "", "info");

    if (nouveau.value.length < 10) {
      return showMsg(retour, "Le nouveau mot de passe doit faire au moins 10 caractères.", "error");
    }
    if (nouveau.value !== confirme.value) {
      return showMsg(retour, "Les deux nouveaux mots de passe ne correspondent pas.", "error");
    }

    valider.disabled = true;
    const initial = valider.textContent;
    valider.textContent = "Modification…";
    try {
      const r = await api("/api/admin/profile/password", {
        method: "PUT",
        body: { currentPassword: actuel.value, newPassword: nouveau.value },
      });
      showMsg(retour, r.message || "Mot de passe modifié.", "success");
      form.reset();
    } catch (err) {
      showMsg(retour, err.message, "error");
    } finally {
      valider.disabled = false;
      valider.textContent = initial;
    }
  });

  const actions = document.createElement("div");
  actions.className = "actions";
  actions.style.marginTop = "var(--ek-sp-5)";
  actions.style.justifyContent = "flex-end";

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "secondary";
  closeBtn.textContent = "Fermer";
  actions.appendChild(closeBtn);
  modal.appendChild(actions);
  backdrop.appendChild(modal);

  function close() {
    document.removeEventListener("keydown", onKey, true);
    if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
    if (opener && typeof opener.focus === "function") {
      try { opener.focus(); } catch { /* ignoré */ }
    }
  }
  function onKey(e) { if (e.key === "Escape") { e.preventDefault(); close(); } }

  closeBtn.addEventListener("click", close);
  backdrop.addEventListener("mousedown", (e) => { if (e.target === backdrop) close(); });
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(backdrop);
  /* Les deux textes explicatifs de cette fenêtre sont construits ici, bien
     après le chargement de la page : on rejoue la passe de shared/aide.js sur
     le sous-arbre. Sans EKAide ils restent affichés en clair. */
  if (window.EKAide && typeof EKAide.apply === "function") {
    try { EKAide.apply(backdrop); } catch { /* une aide ne casse pas la fenêtre */ }
  }
  try { closeBtn.focus(); } catch { /* ignoré */ }
}

function renderNav(active) {
  const admin = getAdmin();
  const el = document.getElementById("nav");
  if (!el) return;
  /* [href, libellé, icône] — l'icône accompagne un texte : elle reste
     décorative (aria-hidden posé par EKIcons), on ne la libelle donc pas. */
  const items = [
    ["dashboard.html", "Tableau de bord", "dashboard"],
    ["clients.html", "Clients", "users"],
    ["transfers.html", "Virements", "transfer"],
    ["beneficiaries.html", "Bénéficiaires", "users"],
    ["cards.html", "Cartes", "card"],
    ["site.html", "Site web", "globe"],
    ["config.html", "Configuration", "settings"],
  ];
  /* Le nom de l'administrateur n'est plus écrit dans la barre : il devient
     l'infobulle de l'icône de tête, qui ouvre la fiche de session.
     Ces deux icônes sont SEULES, donc elles DOIVENT être libellées. Le libellé
     est porté par le bouton/lien (aria-label), pas par le SVG (data-icon-label) :
     mesuré dans l'arbre d'accessibilité de Chrome, un data-icon-label produit
     ici « bouton Compte administrateur » PUIS « image Compte administrateur »,
     c'est-à-dire l'information annoncée deux fois. Avec aria-label sur l'hôte,
     le SVG reste décoratif (aria-hidden posé par défaut par EKIcons) et le nom
     n'est annoncé qu'une fois. Le title reste l'infobulle à la souris. */
  const adminName = admin && admin.name ? admin.name : "Administrateur";
  el.innerHTML =
    items
      .map(
        ([href, label, icon]) =>
          `<a href="${href}" class="${active === href ? "active" : ""}"${active === href ? ' aria-current="page"' : ""} data-icon="${icon}">${esc(label)}</a>`
      )
      .join("") +
    `<button type="button" class="icon-btn" id="admin-profile-btn" data-icon="user" data-icon-size="20"` +
    ` aria-label="Compte administrateur" aria-haspopup="dialog" title="${esc(adminName)}"` +
    /* Un <button> n'hérite pas de la couleur des liens de la barre verte : sans
       cela, l'icône serait encre foncée sur vert foncé, donc illisible. */
    ` style="color:var(--text);"></button>` +
    `<a href="#" id="logout-link" class="icon-btn" data-icon="logout" data-icon-size="20" aria-label="Déconnexion" title="Déconnexion"></a>`;

  document.getElementById("logout-link").addEventListener("click", (e) => { e.preventDefault(); logout(); });
  const profileBtn = document.getElementById("admin-profile-btn");
  if (profileBtn) profileBtn.addEventListener("click", () => { try { showAdminCard(); } catch { /* la nav reste utilisable */ } });

  /* icons.js est chargé après site-config.js sur chaque page ; la garde évite
     une exception si un gabarit oubliait la balise. */
  if (window.EKIcons && typeof window.EKIcons.apply === "function") {
    try { window.EKIcons.apply(el); } catch { /* nav sans icônes plutôt que nav cassée */ }
  }
}

/** Petite modale : demande une raison texte avant une action (rejet/blocage/ajustement). */
/**
 * Confirmation d'un acte IRRÉVERSIBLE. Résout true si l'administrateur
 * confirme, false s'il annule ou appuie sur Échap.
 *
 * Volontairement bâti en createElement plutôt qu'en innerHTML : le libellé et
 * le détail viennent d'un appelant qui peut y avoir mis une donnée de l'API
 * (un numéro de compte, un nom). En textContent, la question ne se pose pas.
 */
function promptConfirm(title, detail, confirmLabel = "Confirmer") {
  return new Promise((resolve) => {
    const rendu = document.activeElement;

    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";

    const modal = document.createElement("div");
    modal.className = "modal";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");

    const h = document.createElement("h3");
    h.id = "confirm-title-" + Math.random().toString(36).slice(2, 9);
    h.textContent = title;
    modal.setAttribute("aria-labelledby", h.id);
    modal.appendChild(h);

    if (detail) {
      const p = document.createElement("p");
      p.className = "hint";
      p.textContent = detail;
      modal.appendChild(p);
    }

    const actions = document.createElement("div");
    actions.className = "actions";
    actions.style.marginTop = "var(--ek-sp-5)";
    actions.style.justifyContent = "flex-end";

    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "secondary";
    cancel.textContent = "Annuler";

    const ok = document.createElement("button");
    ok.type = "button";
    ok.className = "danger";
    ok.textContent = confirmLabel;

    actions.appendChild(cancel);
    actions.appendChild(ok);
    modal.appendChild(actions);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    const cleanup = (value) => {
      document.removeEventListener("keydown", onKey, true);
      if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      // Le focus revient d'où il venait : sans cela il repart sur <body> et
      // l'utilisateur au clavier perd sa place dans le tableau.
      try { if (rendu && rendu.focus) rendu.focus(); } catch (e) { /* ignoré */ }
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); cleanup(false); }
    };

    document.addEventListener("keydown", onKey, true);
    cancel.addEventListener("click", () => cleanup(false));
    ok.addEventListener("click", () => cleanup(true));
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) cleanup(false); });

    // Le bouton neutre prend le focus : on n'arme jamais l'action destructrice
    // sous la touche Entrée d'un administrateur qui ouvre la fenêtre au clavier.
    try { cancel.focus(); } catch (e) { /* ignoré */ }
  });
}

function promptReason(title, fieldLabel = "Raison") {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";
    backdrop.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="reason-title">
        <h3 id="reason-title">${esc(title)}</h3>
        <label for="reason-input">${esc(fieldLabel)}</label>
        <textarea id="reason-input" rows="3" autofocus></textarea>
        <p class="hint">Cette mention est enregistrée avec la décision et communiquée au client.</p>
        <div class="actions" style="margin-top:var(--ek-sp-5); justify-content:flex-end;">
          <button type="button" class="secondary" id="reason-cancel">Annuler</button>
          <button type="button" id="reason-ok">Confirmer</button>
        </div>
      </div>`;
    document.body.appendChild(backdrop);
    const cleanup = (value) => { document.body.removeChild(backdrop); resolve(value); };
    backdrop.querySelector("#reason-cancel").addEventListener("click", () => cleanup(null));
    backdrop.querySelector("#reason-ok").addEventListener("click", () => {
      const value = backdrop.querySelector("#reason-input").value.trim();
      if (!value) return;
      cleanup(value);
    });
  });
}
