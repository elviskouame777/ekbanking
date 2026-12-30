/* ── Audit sécurité : session en cookie HttpOnly, plus en localStorage ──
   Voir en-tête du même shim côté client-app/app.js. Le JWT admin est
   désormais servi dans un cookie `ek_session` HttpOnly, invisible à
   toute XSS. Le cookie non-HttpOnly `ek_csrf` posé en parallèle est lu
   ici pour être renvoyé en en-tête X-CSRF-Token sur chaque mutation
   (double-submit). getToken() et setSession(token, admin) deviennent des
   shims no-op/rétrocompat pour les pages non encore migrées. */
const ADMIN_KEY = "ek_admin_user";

function getToken() { return null; }
function setToken(_token) { /* no-op : la session vit dans le cookie HttpOnly */ }
function getAdmin() { try { return JSON.parse(localStorage.getItem(ADMIN_KEY) || "null"); } catch { return null; } }
function setSession(a, b) {
  /* Signature rétro-compat : setSession(token, admin) → on garde admin ;
     setSession(admin) → on l'utilise directement. */
  const admin = (arguments.length >= 2) ? b : a;
  setAdmin(admin);
}
/**
 * Met à jour la copie locale de l'identité administrateur.
 *
 * Cette copie est posée à la connexion et n'est plus jamais relue du serveur :
 * après un renommage, elle garderait l'ancien nom jusqu'à la prochaine
 * déconnexion — y compris dans l'infobulle de la barre de navigation. On la
 * réécrit donc à chaque fois que le serveur nous rend une identité fraîche.
 */
function setAdmin(admin) {
  /* Sans identité, on EFFACE plutôt que de laisser en place celle du compte
     précédent : garder une fiche périmée ferait afficher le nom de quelqu'un
     d'autre dans la barre de navigation. */
  if (admin) localStorage.setItem(ADMIN_KEY, JSON.stringify(admin));
  else localStorage.removeItem(ADMIN_KEY);
}
function clearSession() {
  localStorage.removeItem(ADMIN_KEY);
}

/* Lit le cookie CSRF posé par le serveur en parallèle de ek_session. */
function getCsrfToken() {
  const match = (document.cookie || "").match(/(?:^|;\s*)ek_csrf=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

const METHODES_SURES = new Set(["GET", "HEAD", "OPTIONS"]);

/* ─── Mode SUDO admin : revérification 2FA sur actions sensibles ───────
   Les routes /credit, /débit, /suspend, /reactivate, /reject renvoient
   401 avec code SUDO_REQUIRED, SUDO_INVALID ou SUDO_EXPIRED quand
   l'admin a activé la 2FA et n'a pas fourni (ou plus) de sudo-token
   frais. On garde le token en mémoire (pas en localStorage, qui
   survivrait à un logout et serait lisible par une XSS) et on le
   rafraîchit à la demande.

   Admins sans 2FA active : le serveur ne renvoie jamais SUDO_REQUIRED,
   ces hooks dorment. */
let sudoTokenCourant = null;
let sudoExpireAt = 0;

function sudoActif() {
  return sudoTokenCourant && Date.now() < sudoExpireAt;
}

async function obtenirSudoToken() {
  if (sudoActif()) return sudoTokenCourant;
  const code = window.prompt(
    "Action sensible — saisissez votre code 2FA (6 chiffres ou code de secours) :"
  );
  if (!code) throw new Error("Revérification annulée.");
  const r = await fetch("/api/admin/me/security/sudo", {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": getCsrfToken() || "",
    },
    body: JSON.stringify({ code: code.trim() }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.error || "Revérification refusée.");
  sudoTokenCourant = data.sudoToken;
  /* Prend une marge de 5 s sur l'expiration serveur : évite d'envoyer
     un token qui vient juste d'expirer en route. */
  sudoExpireAt = Date.now() + (data.expiresInSeconds - 5) * 1000;
  return sudoTokenCourant;
}

async function api(path, options = {}) {
  const methode = (options.method || "GET").toUpperCase();
  const csrf = METHODES_SURES.has(methode) ? null : getCsrfToken();

  /* Un envoi de fichier (FormData) part tel quel : le navigateur pose lui-même
     son Content-Type. */
  const formulaire = options.body instanceof FormData;

  async function envoyer(headersSupplementaires = {}) {
    return fetch(path, {
      ...options,
      /* Le cookie HttpOnly part automatiquement en same-origin. credentials
         explicite pour clarifier l'intention et préparer d'éventuels
         déploiements cross-subdomain futurs. */
      credentials: "same-origin",
      headers: {
        ...(options.body && !formulaire ? { "Content-Type": "application/json" } : {}),
        ...(csrf ? { "X-CSRF-Token": csrf } : {}),
        ...(sudoActif() ? { "X-Admin-Sudo": sudoTokenCourant } : {}),
        ...headersSupplementaires,
        ...(options.headers || {}),
      },
      body: options.body ? (formulaire ? options.body : JSON.stringify(options.body)) : undefined,
    });
  }

  let res = await envoyer();
  if (res.status === 401) {
    /* Un 401 avec un code sudo = la route est sensible ET soit on n'a
       pas de sudo, soit il vient d'expirer. On demande un code frais
       et on retente UNE fois. Sans ce code, on remonte l'erreur telle
       quelle (c'est une vraie expiration de session). */
    const data = await res.clone().json().catch(() => ({}));
    if (data?.code === "SUDO_REQUIRED" || data?.code === "SUDO_EXPIRED" || data?.code === "SUDO_INVALID") {
      sudoTokenCourant = null;
      sudoExpireAt = 0;
      const token = await obtenirSudoToken();
      res = await envoyer({ "X-Admin-Sudo": token });
    }
  }

  /* `fichier: true` : la réponse est un fichier à télécharger, rendue telle quelle. */
  if (options.fichier && res.ok) return res;

  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.formErrors?.[0] || data?.error || `Erreur ${res.status}`);
  return data;
}

/* Le serveur reste la source de vérité. Comme le cookie HttpOnly est
   invisible du JS, on s'appuie sur le profil local (posé au login) OU
   le cookie CSRF (posé en parallèle) pour éviter un flash de connexion
   vers une page qui va rendre 401 juste après — l'api() nettoiera alors
   et redirigera. */
function requireAuth() {
  if (!getAdmin() && !getCsrfToken()) window.location.href = "/admin/login.html";
}

async function logout() {
  try {
    await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
  } catch { /* nettoyage local obligatoire même si le serveur ne répond pas */ }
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
  /* La valeur du « Nom » est réécrite après le renommage : on garde son nœud de
     texte plutôt que de reconstruire la fiche. */
  let nomValeurNode = null;
  lignes.forEach(([libelle, valeur]) => {
    const p = document.createElement("p");
    p.style.margin = "0 0 var(--ek-sp-3)";
    const strong = document.createElement("strong");
    strong.textContent = libelle + " : ";
    const texte = document.createTextNode(String(valeur));
    if (libelle === "Nom") nomValeurNode = texte;
    p.appendChild(strong);
    p.appendChild(texte);
    modal.appendChild(p);
  });

  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = "Ces informations sont celles de la session en cours.";
  modal.appendChild(hint);

  /* ── Nom affiché aux clients ─────────────────────────────────────────
     Ce nom n'est pas une étiquette interne : c'est la signature que le
     titulaire lit au-dessus de chaque réponse dans sa messagerie, et dans
     l'e-mail qui l'en avertit. Le compte initial est créé par le seed, qui est
     idempotent : une fois le compte né, PLUS AUCUNE variable d'environnement ne
     le renomme. Cet écran est donc le seul moyen de corriger un nom déjà en
     place — et c'est ce qu'il fallait ici, puisque des clients se voyaient
     répondre par « Administrateur OpenBanking », sous une marque qui n'était même
     plus celle de la banque. */
  const sepNom = document.createElement("hr");
  sepNom.style.cssText = "border:0;border-top:1px solid var(--ek-line);margin:var(--ek-sp-5) 0;";
  modal.appendChild(sepNom);

  const titreNom = document.createElement("h4");
  titreNom.textContent = "Nom affiché aux clients";
  titreNom.style.margin = "0 0 var(--ek-sp-3)";
  modal.appendChild(titreNom);

  const formNom = document.createElement("form");
  formNom.id = "admin-name-form";
  formNom.noValidate = true;

  const labelNom = document.createElement("label");
  labelNom.setAttribute("for", "admin-display-name");
  labelNom.textContent = "Nom";
  formNom.appendChild(labelNom);

  const inputNom = document.createElement("input");
  inputNom.type = "text";
  inputNom.id = "admin-display-name";
  inputNom.required = true;
  inputNom.maxLength = 60;
  inputNom.autocomplete = "off";
  inputNom.value = admin.name || "";
  formNom.appendChild(inputNom);

  const aideNom = document.createElement("p");
  aideNom.className = "hint";
  aideNom.style.margin = "4px 0 0";
  aideNom.textContent =
    "Vos clients lisent ce nom au-dessus de vos réponses dans leur messagerie, et dans " +
    "l'e-mail qui les prévient. Les messages DÉJÀ envoyés gardent le nom sous lequel ils " +
    "sont partis : une conversation bancaire est une trace, elle n'est pas repeinte après coup.";
  formNom.appendChild(aideNom);

  /* Bouton de suggestion : son libellé porte « Conseiller <marque> », composé
     par le serveur depuis la configuration du site. Le nom de la banque n'est
     donc écrit NULLE PART ici — le jour où elle change d'enseigne, la
     suggestion suit, et l'écart avec le nom en place devient visible. */
  const suggestionBtn = document.createElement("button");
  suggestionBtn.type = "button";
  suggestionBtn.className = "secondary";
  suggestionBtn.style.cssText = "margin-top:var(--ek-sp-3);display:none;";
  formNom.appendChild(suggestionBtn);

  const retourNom = document.createElement("div");
  retourNom.className = "msg";
  retourNom.style.display = "none";
  retourNom.setAttribute("role", "status");
  retourNom.setAttribute("aria-live", "polite");
  formNom.appendChild(retourNom);

  const validerNom = document.createElement("button");
  validerNom.type = "submit";
  validerNom.textContent = "Enregistrer le nom";
  validerNom.style.marginTop = "var(--ek-sp-4)";
  formNom.appendChild(validerNom);
  modal.appendChild(formNom);

  /* Le nom affiché dans la barre de navigation (infobulle + libellé de l'icône)
     vient de la même copie locale : sans cette remise à jour, il resterait faux
     jusqu'au prochain rendu de page. */
  function rafraichirEntete(nom) {
    if (nomValeurNode) nomValeurNode.nodeValue = String(nom || "—");
    const btn = document.getElementById("admin-profile-btn");
    if (btn && nom) {
      btn.title = nom;
      /* aria-label reste « Compte administrateur » : c'est la FONCTION du
         bouton. Le nom est l'infobulle, il n'a pas à être annoncé à la place. */
    }
  }

  /** Affiche la suggestion « Conseiller <marque> » tant qu'elle n'est pas déjà appliquée. */
  function majSuggestion(suggestion, nomActuel) {
    if (!suggestion || suggestion === nomActuel) {
      suggestionBtn.style.display = "none";
      return;
    }
    suggestionBtn.textContent = "Utiliser « " + suggestion + " »";
    suggestionBtn.style.display = "";
    suggestionBtn.onclick = () => {
      inputNom.value = suggestion;
      try { inputNom.focus(); } catch { /* ignoré */ }
    };
  }

  /* Identité relue au serveur à l'ouverture : la copie de localStorage date de
     la connexion et ne verrait pas un renommage fait depuis un autre poste.
     Best-effort — si l'appel échoue, la fiche reste utilisable avec la copie
     locale, et le serveur revalidera de toute façon à l'enregistrement. */
  let nomServeur = admin.name || "";
  api("/api/admin/profile")
    .then((r) => {
      if (!backdrop.isConnected) return;
      if (r && r.admin) {
        setAdmin(r.admin);
        nomServeur = r.admin.name || "";
        if (document.activeElement !== inputNom) inputNom.value = nomServeur;
        rafraichirEntete(nomServeur);
      }
      majSuggestion(r && r.suggestion, nomServeur);
    })
    .catch(() => { /* la fiche reste utilisable sans le serveur */ });

  formNom.addEventListener("submit", async (e) => {
    e.preventDefault();
    showMsg(retourNom, "", "info");

    const valeur = inputNom.value.trim();
    if (valeur.length < 2) {
      return showMsg(retourNom, "Le nom affiché doit faire au moins 2 caractères.", "error");
    }

    validerNom.disabled = true;
    const initial = validerNom.textContent;
    validerNom.textContent = "Enregistrement…";
    try {
      const r = await api("/api/admin/profile/name", { method: "PUT", body: { name: valeur } });
      if (r && r.admin) {
        setAdmin(r.admin);
        nomServeur = r.admin.name || "";
        inputNom.value = nomServeur;
        rafraichirEntete(nomServeur);
      }
      /* La suggestion portait peut-être le nom qu'on vient d'appliquer : on la
         retire tout de suite, puis on la redemande au serveur (elle reste
         pertinente si le nom saisi diffère de « Conseiller <marque> »). */
      majSuggestion(null, nomServeur);
      api("/api/admin/profile")
        .then((p) => { if (backdrop.isConnected) majSuggestion(p && p.suggestion, nomServeur); })
        .catch(() => { /* sans importance */ });
      showMsg(retourNom, (r && r.message) || "Nom modifié.", "success");
    } catch (err) {
      showMsg(retourNom, err.message, "error");
    } finally {
      validerNom.disabled = false;
      validerNom.textContent = initial;
    }
  });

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

  /* Regroupement en 5 entrées principales — avant on en avait DIX en ligne
     (dashboard, clients, virements, bénéficiaires, cartes, alertes, messages,
     site web, sécurité, configuration), sur un back-office où chaque écran
     est un poste de travail distinct. Le regroupement colle au vocabulaire
     métier : on OPÈRE sur des dossiers (clients/virements/bénéficiaires/cartes),
     on COMMUNIQUE (alertes/messages), on paramètre (site/sécurité/config).

     Structure :
       { href, label, icon }                           → entrée simple
       { label, icon, href?, children: [...] }         → entrée déroulante
         · href facultatif : raccourci au clic sur la head (page phare du groupe)
         · children : sous-éléments { href, label, icon }
  */
  const items = [
    { href: "dashboard.html", label: "Tableau de bord", icon: "dashboard" },
    {
      label: "Opérations",
      icon: "transfer",
      /* Les virements sont la file de validation la plus tendue : clic direct. */
      href: "transfers.html",
      children: [
        { href: "transfers.html", label: "Virements", icon: "transfer" },
        { href: "clients.html", label: "Clients", icon: "users" },
        { href: "cards.html", label: "Cartes", icon: "card" },
        { href: "beneficiaries.html", label: "Bénéficiaires", icon: "users" },
      ],
    },
    {
      label: "Communication",
      icon: "mail",
      /* Messages = pastille non-lus, c'est la page d'entrée naturelle. */
      href: "messages.html",
      /* La pastille est posée sur la head du groupe, pas sur l'item interne :
         une pastille cachée dans un sous-menu ne réveille personne. */
      badgeOnHead: "nav-messages-count",
      headId: "nav-messages",
      children: [
        { href: "messages.html", label: "Messagerie clients", icon: "mail" },
        { href: "alertes.html", label: "Alertes diffusées", icon: "warning" },
      ],
    },
    ...(admin && admin.role === "SUPERADMIN"
      ? [
          { href: "banques.html", label: "Banques", icon: "wallet" },
          { href: "domaines.html", label: "Domaines", icon: "globe" },
          { href: "sauvegarde.html", label: "Sauvegarde", icon: "download" },
        ]
      : []),
    { href: "site.html", label: "Site web", icon: "globe" },
    {
      label: "Paramètres",
      icon: "settings",
      children: [
        { href: "config.html", label: "Configuration", icon: "settings" },
        { href: "security.html", label: "Sécurité", icon: "shield" },
      ],
    },
  ];

  /* Administrateur d'une seule banque : le site et les réglages communs lui
     sont refusés par le serveur, on ne les lui propose pas. */
  const deBanque = admin && admin.role === "ADMIN" && admin.bankId;
  const permis = !deBanque ? items : items
    .filter((it) => it.href !== "site.html")
    .map((it) => it.children ? { ...it, children: it.children.filter((c) => c.href !== "config.html") } : it);

  /* Le nom de l'administrateur n'est plus écrit dans la barre : il devient
     l'infobulle de l'icône de tête, qui ouvre la fiche de session. */
  const adminName = admin && admin.name ? admin.name : "Administrateur";
  /* La pastille des messages non lus est du balisage CONSTANT, écrit ici :
     aucune donnée d'API n'entre dans cette chaîne. Son contenu, lui, est
     posé en textContent par refreshAdminMessagesBadge(). */
  const PASTILLE_MESSAGES = '<i id="nav-messages-count" class="nav-count" aria-hidden="true" hidden></i>';

  function renderItem(it) {
    if (it.children && it.children.length) {
      const headActive = (it.href && active === it.href) || it.children.some((c) => c.href === active);
      const headAttrs = [
        it.headId ? `id="${it.headId}"` : "",
        `class="nav-group-head${headActive ? " active" : ""}"`,
        `href="${it.href || "#"}"`,
        `aria-haspopup="menu"`,
        `aria-expanded="false"`,
      ].filter(Boolean).join(" ");
      const children = it.children
        .map((c) => `<a href="${c.href}" role="menuitem" class="nav-group-item${active === c.href ? " active" : ""}" data-icon="${c.icon}">${esc(c.label)}</a>`)
        .join("");
      const badge = it.badgeOnHead ? PASTILLE_MESSAGES : "";
      return `<span class="nav-group"><a ${headAttrs}>${esc(it.label)}${badge}</a><div class="nav-group-panel" role="menu">${children}</div></span>`;
    }
    const id = it.href === "messages.html" ? ' id="nav-messages"' : "";
    const badge = it.href === "messages.html" ? PASTILLE_MESSAGES : "";
    const cls = active === it.href ? ' class="active" aria-current="page"' : "";
    return `<a href="${it.href}"${id}${cls} data-icon="${it.icon}">${esc(it.label)}${badge}</a>`;
  }

  el.innerHTML =
    permis.map(renderItem).join("") +
    `<button type="button" class="icon-btn" id="admin-profile-btn" data-icon="user" data-icon-size="20"` +
    ` aria-label="Compte administrateur" aria-haspopup="dialog" title="${esc(adminName)}"` +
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

  refreshAdminMessagesBadge();
}

/* =====================================================================
   PASTILLE « MESSAGES NON LUS » DE LA BARRE D'ADMINISTRATION

   Pourquoi elle existe : un client peut écrire à sa banque à tout moment,
   et un conseiller ne va pas ouvrir l'écran de messagerie « au cas où ».
   Sans ce point rouge, un message resterait sans réponse jusqu'à ce que
   quelqu'un pense à regarder — c'est-à-dire, en pratique, trop tard.

   POURQUOI ELLE S'AUTO-DÉSACTIVE. Le compteur n'a qu'un seul point
   d'appel possible côté serveur, et son chemin exact n'est pas figé au
   moment où cet écran est écrit. Plutôt que de tenir un appel qui échoue
   à chaque chargement de page — un 404 par page, dans les journaux de
   production, pour une pastille — on essaie les deux noms plausibles UNE
   SEULE FOIS PAR SESSION : au premier échec des deux, le drapeau se pose
   dans sessionStorage et plus rien n'est demandé jusqu'à la prochaine
   connexion. La barre reste parfaitement fonctionnelle sans la pastille.

   Si le serveur expose le compteur sous un troisième nom, il n'y a qu'une
   ligne à corriger : la constante ci-dessous.

   Volontairement silencieuse, comme la pastille du client : une pastille
   absente ne doit jamais afficher d'erreur ni casser un écran de travail.
   ===================================================================== */
const ROUTES_COMPTEUR_MESSAGES = [
  "/api/admin/messages/count",
  "/api/admin/conversations/count",
];
const CLE_COMPTEUR_HS = "ek_admin_messages_count_hs";

/**
 * Pose une valeur sur la pastille SANS appel réseau.
 *
 * L'écran de messagerie connaît déjà le total : il voyage dans la réponse de
 * la corbeille (`totalNonLus`), qu'il relève toutes les 30 s. Le faire
 * redemander au serveur juste pour peindre un point rouge doublerait le coût
 * de cet écran — 4 req/min au lieu de 2, sur un budget de 300 partagé par IP.
 */
function setAdminMessagesBadge(n) {
  const badge = document.getElementById("nav-messages-count");
  const lien = document.getElementById("nav-messages");
  if (!badge) return;
  const compte = Number(n) || 0;

  if (compte > 0) {
    badge.textContent = compte > 99 ? "99+" : String(compte);
    badge.hidden = false;
    /* Le libellé accessible CONTIENT le mot visible « Messages » (WCAG 2.5.3) :
       une commande vocale « clique sur Messages » continue de fonctionner. */
    const libelle = `Messages — ${compte} non lu${compte > 1 ? "s" : ""}`;
    if (lien) { lien.title = libelle; lien.setAttribute("aria-label", libelle); }
  } else {
    badge.textContent = "";
    badge.hidden = true;
    if (lien) { lien.removeAttribute("title"); lien.removeAttribute("aria-label"); }
  }
}

async function refreshAdminMessagesBadge(forcer) {
  const badge = document.getElementById("nav-messages-count");
  if (!badge || !getAdmin()) return;

  let horsService = false;
  try { horsService = sessionStorage.getItem(CLE_COMPTEUR_HS) === "1"; } catch { horsService = false; }
  if (horsService && !forcer) return;

  let data = null;
  for (const route of ROUTES_COMPTEUR_MESSAGES) {
    try {
      data = await api(route);
      break;
    } catch {
      data = null;
    }
  }

  if (!data) {
    // Aucun des chemins ne répond : on n'insistera plus de la session.
    try { sessionStorage.setItem(CLE_COMPTEUR_HS, "1"); } catch { /* mode privé */ }
    return;
  }
  try { sessionStorage.removeItem(CLE_COMPTEUR_HS); } catch { /* ignoré */ }

  /* `nonLus` est le nom servi par /api/admin/messages/count. Les autres
     écritures sont un filet pour un remaniement, pas une hésitation. */
  setAdminMessagesBadge(
    data.nonLus ?? data.unread ?? data.totalNonLus ?? data.messagesNonLus ?? data.count
  );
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

/* =====================================================================
   CONFIRMATION D'UNE SUPPRESSION DE VIREMENT EXÉCUTÉ — L'IMPACT D'ABORD

   Un virement exécuté a produit des ÉCRITURES au grand livre. Les retirer
   DÉPLACE LES SOLDES : retirer un débit fait REMONTER l'émetteur, retirer un
   crédit fait DESCENDRE le destinataire. Il n'y a pas de troisième voie —
   garder le solde en retirant la ligne donnerait un relevé dont les opérations
   ne somment plus au solde affiché.

   Cette fenêtre existe donc pour une seule raison : un conseiller qui clique ne
   doit pas DÉCOUVRIR le déplacement après coup. Elle annonce, AVANT d'agir, le
   montant, les comptes touchés, et pour CHACUN le solde avant et le solde
   après. Les chiffres viennent tous de GET …/deletion-impact : la page n'en
   calcule aucun elle-même, l'addition se fait sur la chaîne réelle, côté
   serveur. Un virement interne touche DEUX comptes, et les deux sont affichés.

   Le motif écrit est dans la MÊME fenêtre que les chiffres, volontairement :
   en deux fenêtres successives, on peut saisir le motif sans avoir lu l'impact.

   Tout est bâti en createElement/textContent — noms de titulaires, notes et
   libellés viennent de saisies clientes.

   Renvoie le motif saisi, ou null si l'administrateur renonce.
   ===================================================================== */
function promptSuppressionVirement(impact) {
  return new Promise((resolve) => {
    const rendu = document.activeElement;
    const el = (tag, opts) => {
      const n = document.createElement(tag);
      const o = opts || {};
      if (o.class) n.className = o.class;
      if (o.text !== undefined && o.text !== null) n.textContent = String(o.text);
      if (o.style) n.setAttribute("style", o.style);
      if (o.attrs) for (const k in o.attrs) n.setAttribute(k, o.attrs[k]);
      if (o.children) o.children.forEach((c) => { if (c) n.appendChild(c); });
      return n;
    };

    const backdrop = el("div", { class: "modal-backdrop" });
    const modal = el("div", {
      class: "modal modal-wide",
      attrs: { role: "dialog", "aria-modal": "true" },
    });

    const titleId = "supp-vir-" + Math.random().toString(36).slice(2, 9);
    modal.setAttribute("aria-labelledby", titleId);
    modal.appendChild(el("h3", { attrs: { id: titleId }, text: "Supprimer définitivement ce virement exécuté" }));

    // ── L'avertissement, en premier et sans détour.
    const warn = el("div", {
      style:
        "margin:0 0 var(--ek-sp-5);padding:var(--ek-sp-4) var(--ek-sp-5);" +
        "background:var(--ek-warn-bg);color:var(--ek-warn-ink);" +
        "border:1px solid var(--ek-warn-line);border-left:3px solid var(--ek-gold-warm);" +
        "border-radius:var(--ek-r-card);font-size:var(--ek-fs-sm);line-height:1.6;",
    });
    warn.appendChild(el("strong", { text: "Les soldes vont se déplacer. " }));
    warn.appendChild(document.createTextNode(
      "Ce virement a été exécuté : il a porté " + impact.nombreEcritures +
      " écriture(s) au grand livre. Les retirer du relevé les retire du calcul du solde — " +
      "retirer un débit fait remonter le compte, retirer un crédit le fait descendre. " +
      "Les chiffres ci-dessous sont ceux que les comptes porteront après l'opération. " +
      "L'action est IRRÉVERSIBLE : ni le virement ni ses écritures ne pourront être rétablis."
    ));
    modal.appendChild(warn);

    // ── Le dossier supprimé, en clair.
    const ligne = (label, valeur) =>
      el("div", {
        style: "display:flex;gap:var(--ek-sp-3);justify-content:space-between;padding:2px 0;",
        children: [
          el("span", { class: "hint", style: "margin:0;", text: label }),
          el("span", { style: "font-weight:600;text-align:right;", text: valeur }),
        ],
      });

    const resume = el("div", { style: "margin-bottom:var(--ek-sp-5);" });
    resume.appendChild(ligne("Référence", impact.reference));
    resume.appendChild(ligne("Type", impact.kind === "INTERNAL" ? "Virement interne" : "Virement externe"));
    resume.appendChild(ligne("Montant", money(impact.amount, impact.currency)));
    resume.appendChild(ligne("Demandé le", formatDate(impact.requestedAt)));
    resume.appendChild(ligne("Exécuté le", impact.executedAt ? formatDate(impact.executedAt) : "date non enregistrée"));
    if (impact.beneficiaryName) resume.appendChild(ligne("Bénéficiaire", impact.beneficiaryName));
    modal.appendChild(resume);

    // ── L'impact, compte par compte. Deux lignes pour un virement interne.
    modal.appendChild(el("h4", {
      style: "margin:0 0 var(--ek-sp-2);font-size:var(--ek-fs-sm);text-transform:uppercase;letter-spacing:.05em;",
      text: "Impact sur les soldes",
    }));

    const table = el("table");
    const head = el("tr");
    ["Compte", "Titulaire", "Solde avant", "Solde après", "Variation"].forEach((h, i) => {
      head.appendChild(el("th", { class: i >= 2 ? "num" : "", text: h }));
    });
    table.appendChild(el("thead", { children: [head] }));

    const tbody = el("tbody");
    (impact.comptes || []).forEach((c) => {
      const tr = el("tr");
      const tdc = el("td");
      tdc.appendChild(el("code", { text: c.accountNumber }));
      tdc.appendChild(el("div", {
        class: "hint",
        style: "margin-top:2px;",
        text: c.role === "EMETTEUR" ? "Émetteur (débit retiré)" : "Destinataire (crédit retiré)",
      }));
      tr.appendChild(tdc);
      tr.appendChild(el("td", { text: c.titulaire }));
      tr.appendChild(el("td", { class: "num", text: money(c.soldeAvant, c.currency) }));
      const apres = el("td", { class: "num" });
      apres.appendChild(el("strong", { text: money(c.soldeApres, c.currency) }));
      tr.appendChild(apres);
      /* `variation` est une chaîne signée servie par le serveur (« +25000 »,
         « -25000 ») : on formate sa VALEUR ABSOLUE et on repose le signe, pour
         qu'un « -1,00 » de toLocaleString ne se retrouve pas préfixé deux fois. */
      const baisse = String(c.variation).trim().startsWith("-");
      tr.appendChild(el("td", {
        class: "num",
        style: "color:" + (baisse ? "var(--ek-red)" : "var(--ek-ink)") + ";white-space:nowrap;",
        text: (baisse ? "− " : "+ ") + money(String(c.variation).replace(/^[+-]/, ""), c.currency),
      }));
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    modal.appendChild(el("div", {
      class: "table-scroll",
      // 5 colonnes : le tableau défile DANS son conteneur plutôt que de faire
      // déborder la fenêtre horizontalement sur un téléphone.
      style: "--tbl-min:520px;",
      attrs: { tabindex: "0", role: "region", "aria-label": "Impact de la suppression sur les soldes" },
      children: [table],
    }));

    // ── Les écritures qui disparaissent du relevé du client.
    const ecritures = [];
    (impact.comptes || []).forEach((c) => (c.ecritures || []).forEach((e) => ecritures.push({ c, e })));
    if (ecritures.length) {
      modal.appendChild(el("h4", {
        style: "margin:var(--ek-sp-5) 0 var(--ek-sp-2);font-size:var(--ek-fs-sm);text-transform:uppercase;letter-spacing:.05em;",
        text: "Écritures retirées du grand livre (" + ecritures.length + ")",
      }));
      const ul = el("ul", { style: "margin:0;padding-left:1.1rem;font-size:var(--ek-fs-sm);line-height:1.6;" });
      ecritures.forEach(({ c, e }) => {
        ul.appendChild(el("li", {
          text:
            c.accountNumber + " · " + (e.type === "CREDIT" ? "Crédit" : "Débit") + " de " +
            money(e.amount, c.currency) + " le " + formatDate(e.createdAt) +
            " (solde après : " + money(e.balanceAfter, c.currency) + ")" +
            (e.note ? " — " + e.note : ""),
        }));
      });
      modal.appendChild(ul);
      modal.appendChild(el("p", {
        class: "hint",
        /* La dernière phrase n'est pas une précaution de style : aucune route
           d'administration ne sert AuditLog et aucune page du back-office ne
           l'affiche. Annoncer « consigné au journal » sans dire qu'aucun écran
           ne le lit laisserait croire au conseiller qu'il pourra retrouver le
           dossier lui-même. Tant qu'un panneau « Journal d'audit » n'existe pas,
           la seule réponse honnête est celle-ci. */
        text: "Ces lignes disparaîtront du relevé, de l'historique et des « Dernières opérations » du client. Elles seront consignées au journal d'audit, qui en sera la seule trace — aucun écran du back-office ne le lit aujourd'hui : sa relecture passe par l'exploitant de la base.",
      }));
    }

    // ── Le motif écrit, obligatoire.
    const champId = titleId + "-motif";
    modal.appendChild(el("label", { attrs: { for: champId }, text: "Motif écrit (obligatoire)" }));
    const motif = el("textarea", { attrs: { id: champId, rows: "3" } });
    modal.appendChild(motif);
    modal.appendChild(el("p", {
      class: "hint",
      text: "Le virement supprimé n'existera plus : ce motif est la seule explication qui lui survivra, au journal d'audit, avec votre nom.",
    }));
    const erreur = el("p", {
      style: "margin:var(--ek-sp-2) 0 0;color:var(--ek-red);font-size:var(--ek-fs-sm);display:none;",
      attrs: { role: "alert" },
    });
    modal.appendChild(erreur);

    const actions = el("div", { class: "actions", style: "justify-content:flex-end;" });
    const cancel = el("button", { class: "secondary", text: "Annuler", attrs: { type: "button" } });
    const ok = el("button", { class: "danger", text: "Supprimer définitivement", attrs: { type: "button" } });
    actions.appendChild(cancel);
    actions.appendChild(ok);
    modal.appendChild(actions);

    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    const cleanup = (value) => {
      document.removeEventListener("keydown", onKey, true);
      if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      try { if (rendu && rendu.focus) rendu.focus(); } catch (e) { /* ignoré */ }
      resolve(value);
    };
    const onKey = (e) => { if (e.key === "Escape") { e.preventDefault(); cleanup(null); } };
    document.addEventListener("keydown", onKey, true);
    cancel.addEventListener("click", () => cleanup(null));
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) cleanup(null); });
    ok.addEventListener("click", () => {
      const valeur = motif.value.trim();
      // Même seuil que le serveur (routes/adminTransferDeletion.ts) : l'écran
      // n'invente pas une règle, il évite un aller-retour pour la même réponse.
      if (valeur.length < 5) {
        erreur.textContent = "Un motif écrit est obligatoire (5 caractères minimum).";
        erreur.style.display = "block";
        try { motif.focus(); } catch (e) { /* ignoré */ }
        return;
      }
      cleanup(valeur);
    });

    // Le bouton neutre prend le focus : jamais l'action destructrice sous Entrée.
    try { cancel.focus(); } catch (e) { /* ignoré */ }
  });
}

/**
 * Modale « Carte activée » qui remplace le alert() historique où PAN
 * et CVV s'affichaient en clair dans une boîte screenshotable / loggeable.
 *
 * Défenses posées :
 *  · PAN et CVV masqués par défaut (••••), 4 derniers du PAN seuls visibles.
 *  · Bouton « Révéler 15 s » par champ, puis remasquage automatique.
 *  · Bouton « Copier » qui pousse la valeur dans le presse-papier sans
 *    jamais l'afficher — utile pour un conseiller qui colle dans un SMS
 *    client sans que la valeur apparaisse à l'écran.
 *  · Fermeture explicite (le conseiller choisit son moment).
 *
 * C'est un compromis : le PAN et le CVV restent récupérables via les
 * devtools (c'est inévitable dès que l'UI les manipule), mais plus par
 * un simple screenshot / un passant derrière l'épaule.
 */
function revealCardSensitive(data) {
  return new Promise((resolve) => {
    const pan = String(data.cardNumber || "");
    const cvv = String(data.cvv || "");
    const exp = `${String(data.expiryMonth || "").padStart(2, "0")}/${data.expiryYear || ""}`;
    const dernier4 = pan.slice(-4);
    const panMasque = pan.length > 4 ? ("•".repeat(pan.length - 4) + dernier4) : "••••";
    const cvvMasque = "•".repeat(Math.max(3, cvv.length));

    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";
    backdrop.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="card-sensitive-title" style="min-width:min(420px, 92vw);">
        <h3 id="card-sensitive-title">Carte activée</h3>
        <p class="hint" style="margin-top:0;">
          Communiquez ces informations au client en personne, par courrier ou par SMS sécurisé.
          Les champs sensibles sont masqués par défaut.
        </p>
        <div style="display:grid; grid-template-columns:auto 1fr auto auto; gap:var(--ek-sp-2) var(--ek-sp-3); align-items:center; margin-top:var(--ek-sp-4);">
          <strong>Numéro</strong>
          <code id="pan-field" style="font-size:1.05em; letter-spacing:0.05em;">${esc(panMasque)}</code>
          <button type="button" class="secondary" data-reveal="pan">Révéler 15 s</button>
          <button type="button" class="secondary" data-copy="pan">Copier</button>

          <strong>CVV</strong>
          <code id="cvv-field" style="font-size:1.05em; letter-spacing:0.15em;">${esc(cvvMasque)}</code>
          <button type="button" class="secondary" data-reveal="cvv">Révéler 15 s</button>
          <button type="button" class="secondary" data-copy="cvv">Copier</button>

          <strong>Expiration</strong>
          <code style="font-size:1.05em;">${esc(exp)}</code>
          <span></span><span></span>
        </div>
        <p class="hint" id="card-sensitive-msg" role="status" aria-live="polite" style="min-height:1.4em;"></p>
        <div class="actions" style="margin-top:var(--ek-sp-5); justify-content:flex-end;">
          <button type="button" id="card-sensitive-close">Fermer</button>
        </div>
      </div>`;
    document.body.appendChild(backdrop);

    const panEl = backdrop.querySelector("#pan-field");
    const cvvEl = backdrop.querySelector("#cvv-field");
    const msgEl = backdrop.querySelector("#card-sensitive-msg");
    let panTimer = null;
    let cvvTimer = null;

    const remasquer = (quoi) => {
      if (quoi === "pan") panEl.textContent = panMasque;
      if (quoi === "cvv") cvvEl.textContent = cvvMasque;
    };
    const flash = (txt) => {
      msgEl.textContent = txt;
      setTimeout(() => { if (msgEl.textContent === txt) msgEl.textContent = ""; }, 3000);
    };

    backdrop.querySelectorAll("[data-reveal]").forEach((b) => {
      b.addEventListener("click", () => {
        const quoi = b.getAttribute("data-reveal");
        if (quoi === "pan") {
          panEl.textContent = pan;
          if (panTimer) clearTimeout(panTimer);
          panTimer = setTimeout(() => remasquer("pan"), 15_000);
        } else {
          cvvEl.textContent = cvv;
          if (cvvTimer) clearTimeout(cvvTimer);
          cvvTimer = setTimeout(() => remasquer("cvv"), 15_000);
        }
      });
    });
    backdrop.querySelectorAll("[data-copy]").forEach((b) => {
      b.addEventListener("click", async () => {
        const quoi = b.getAttribute("data-copy");
        const valeur = quoi === "pan" ? pan : cvv;
        try {
          await navigator.clipboard.writeText(valeur);
          flash(quoi === "pan" ? "Numéro copié." : "CVV copié.");
        } catch (e) {
          flash("Copie refusée par le navigateur.");
        }
      });
    });
    const cleanup = () => {
      if (panTimer) clearTimeout(panTimer);
      if (cvvTimer) clearTimeout(cvvTimer);
      document.body.removeChild(backdrop);
      resolve();
    };
    backdrop.querySelector("#card-sensitive-close").addEventListener("click", cleanup);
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
