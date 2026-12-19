const TOKEN_KEY = "ek_client_token";
const USER_KEY = "ek_client_user";

/* Un navigateur ayant subi l'ancien bug porte encore la chaîne "undefined" dans
   son stockage : elle est truthy, donc elle rouvrirait la boucle de redirection
   à la première visite après correctif. On la traite comme une absence de jeton
   — le client retombe simplement sur le formulaire de connexion. */
function getToken() {
  const brut = localStorage.getItem(TOKEN_KEY);
  if (!brut || brut === "undefined" || brut === "null") return null;
  return brut;
}
function getUser() { try { return JSON.parse(localStorage.getItem(USER_KEY) || "null"); } catch { return null; } }
/* Garde-fou : SANS jeton, on n'écrit RIEN.
   localStorage.setItem convertit tout en chaîne : appelé avec `undefined` — ce
   que renvoyait une réponse de connexion en deux temps (twoFactorRequired, sans
   token) — il écrivait la chaîne littérale "undefined", que getToken() rendait
   ensuite comme un jeton parfaitement truthy. requireAuth() laissait passer,
   l'API répondait 401 sur `Bearer undefined`, clearSession() renvoyait à la
   connexion : le client bouclait indéfiniment. Un appel sans jeton est un bug
   d'appelant, jamais une session : on le refuse ici, une fois pour toutes. */
function setSession(token, user) {
  if (!token || typeof token !== "string") return false;
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user ?? null));
  return true;
}
/* Remplace le jeton SANS toucher au profil mémorisé.
   Sert après un changement de mot de passe : le serveur invalide toutes les
   sessions ouvertes (y compris celle-ci) et renvoie un jeton frais — sans ce
   remplacement, la page se déconnecterait juste après le changement réussi. */
function setToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
}
function clearSession() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}

/* =====================================================================
   UN 401 SUR UNE ROUTE DE SESSION = LA SESSION EST MORTE

   Ce que faisait ce code : lever une exception, et rien d'autre. Le jeton
   restait en stock. Un jeton non expiré mais RÉVOQUÉ côté serveur — mot de
   passe changé (tokenVersion incrémenté) ou compte suspendu — laissait donc
   le client sur un tableau de bord qui affichait son nom, ses cartes vides
   et « Session expirée, veuillez vous reconnecter » au milieu ; et comme le
   jeton restait en stock, chaque retour par la vitrine (shared/session-lien.js)
   le ramenait au même endroit. La page de connexion, elle, savait se soigner :
   son script de <head> efface un jeton refusé. Toutes les autres non.

   ⚠️ LE FILTRE SUR /api/auth/ N'EST PAS UNE PRÉCAUTION DÉCORATIVE. La
   connexion elle-même répond 401 sur un mot de passe faux et sur un code à
   six chiffres faux. Sans cette exclusion, une faute de frappe rechargerait
   la page de connexion et emporterait le message d'erreur : le client
   verrait un formulaire vide, sans savoir ce qui s'est passé. Ces routes
   n'ont pas de session à perdre — elles servent à en obtenir une.

   ⚠️ On ne redirige QUE si un jeton a réellement été envoyé. Un 401 sur une
   requête anonyme ne dit rien d'une session : il n'y en avait pas.
   ===================================================================== */
async function api(path, options = {}) {
  const jetonEnvoye = getToken();
  const res = await fetch(path, {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(jetonEnvoye ? { Authorization: `Bearer ${jetonEnvoye}` } : {}),
      ...(options.headers || {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));

  if (res.status === 401 && jetonEnvoye && String(path).indexOf("/api/auth/") !== 0) {
    clearSession();
    /* replace() et non href : la page morte ne doit pas rester dans
       l'historique, sinon le bouton « précédent » y ramène. */
    window.location.replace("/app/login.html");
    // On lève quand même : l'appelant ne doit pas continuer avec des données
    // absentes pendant le temps que met la navigation à s'engager.
    throw new Error(data?.error || "Session expirée : reconnectez-vous.");
  }

  if (!res.ok) throw new Error(data?.error?.formErrors?.[0] || data?.error || `Erreur ${res.status}`);
  return data;
}

function requireAuth() {
  if (!getToken()) window.location.href = "/app/login.html";
}

function logout() {
  clearSession();
  window.location.href = "/app/login.html";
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
   TÉLÉCHARGEMENT D'UN FICHIER AUTHENTIFIÉ (PDF, pièce du dossier…)
   ---------------------------------------------------------------------
   Un <a href> ordinaire ne peut pas porter l'en-tête Authorization : il
   faut donc passer par fetch, puis fabriquer un lien de téléchargement
   sur le blob reçu.

   Ces trois fonctions vivent ICI, dans le script chargé par toutes les
   pages, parce que TROIS écrans en ont besoin : le tableau de bord
   (relevé, attestation d'IBAN), les virements (avis de virement) et le
   dossier client (relecture d'une pièce déposée). dashboard.html et
   profile.html portent encore chacun leur copie locale d'un helper
   équivalent, antérieure à celui-ci ; elles continuent de fonctionner
   telles quelles — les noms sont volontairement distincts pour qu'aucune
   déclaration ne se marche dessus.
   ===================================================================== */

/** Nom de fichier proposé par le serveur (Content-Disposition), à défaut le nôtre. */
function ekNomDepuisEntete(entete, repli) {
  if (!entete) return repli;
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(entete);
  if (!m || !m[1]) return repli;
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

/** Message lisible tiré d'une réponse d'erreur JSON (objet zod compris). */
async function ekMessageErreur(res) {
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  const brut = data && data.error;
  if (typeof brut === "string" && brut.trim()) return brut;
  if (brut && brut.formErrors && brut.formErrors[0]) return brut.formErrors[0];
  if (brut && brut.fieldErrors) {
    const premier = Object.values(brut.fieldErrors)[0];
    if (premier && premier[0]) return premier[0];
  }
  if (res.status === 401) return "Session expirée : reconnectez-vous pour obtenir ce document.";
  if (res.status === 404) return "Ce document est introuvable.";
  return `Le document n'a pas pu être édité (erreur ${res.status}).`;
}

/**
 * Télécharge un fichier servi par une route authentifiée.
 * NE LÈVE JAMAIS : le message part dans la zone d'état passée en argument,
 * et les boutons sont toujours réactivés — un échec ne doit pas laisser
 * l'écran figé sur un bouton mort.
 *
 * @param {string}      url        route à appeler
 * @param {string}      nomParDefaut nom du fichier si le serveur n'en propose pas
 * @param {HTMLElement} statusEl   zone .msg role="status" où écrire
 * @param {Array}       boutons    boutons à désactiver pendant l'appel
 * @param {string}      succes     phrase affichée une fois le fichier reçu
 */
async function ekTelechargerFichier(url, nomParDefaut, statusEl, boutons, succes) {
  const liste = boutons || [];
  const rendre = () => liste.forEach((b) => { if (b) b.disabled = false; });
  liste.forEach((b) => { if (b) b.disabled = true; });
  if (statusEl) showMsg(statusEl, "Préparation du document… quelques secondes.", "info");

  let res;
  try {
    res = await fetch(url, {
      headers: getToken() ? { Authorization: `Bearer ${getToken()}` } : {},
      cache: "no-store",
    });
  } catch {
    if (statusEl) showMsg(statusEl, "Serveur injoignable : le document n'a pas pu être obtenu.", "error");
    rendre();
    return false;
  }

  if (!res.ok) {
    if (statusEl) showMsg(statusEl, await ekMessageErreur(res), "error");
    rendre();
    return false;
  }

  let blob;
  try {
    blob = await res.blob();
  } catch {
    if (statusEl) showMsg(statusEl, "Document reçu mais illisible. Réessayez dans un instant.", "error");
    rendre();
    return false;
  }

  const nom = ekNomDepuisEntete(res.headers.get("Content-Disposition"), nomParDefaut);
  const objectUrl = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = nom;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    /* Révocation différée : Firefox annule un téléchargement dont l'URL
       d'objet disparaît dans le même tour de boucle. */
    setTimeout(() => URL.revokeObjectURL(objectUrl), 4000);
  }

  if (statusEl) showMsg(statusEl, `${succes} Fichier : ${nom}`, "success");
  rendre();
  return true;
}

/* =====================================================================
   NAVIGATION CLIENT
   ---------------------------------------------------------------------
   Chaque entrée porte son icône (data-icon), remplie par shared/icons.js.
   Le NOM du client n'est plus écrit : il est remplacé par une icône de
   tête menant au profil. La déconnexion et les notifications sont elles
   aussi des icônes SEULES — elles portent donc obligatoirement un
   libellé accessible (data-icon-label) et une infobulle (title).
   ===================================================================== */

const NAV_ITEMS = [
  { href: "dashboard.html", label: "Comptes", icon: "wallet", i18nKey: "nav.accounts" },
  { href: "beneficiaries.html", label: "Bénéficiaires", icon: "users", i18nKey: "nav.beneficiaries" },
  { href: "transfer.html", label: "Virements", icon: "transfer", i18nKey: "nav.transfers" },
  { href: "cards.html", label: "Cartes", icon: "card", i18nKey: "nav.cards" },
  /* Pack 10 — Membres du compte. */
  { href: "membres.html", label: "Membres", icon: "users" },
  /* Pack 11 — RIB QR + Parrainage. */
  { href: "rib-qr.html", label: "Mon RIB", icon: "qr" },
  { href: "parrainage.html", label: "Parrainage", icon: "users" },
  /* Pack 5 — Simulateur de prêt. */
  { href: "simulateur.html", label: "Simulateur prêt", icon: "calculator", i18nKey: "nav.simulator" },
  /* Pack 4 — Budget. */
  { href: "budget.html", label: "Budget", icon: "chart", i18nKey: "nav.budget" },
  { href: "documents.html", label: "Mon dossier", icon: "document", i18nKey: "nav.documents" },
  { href: "messages.html", label: "Messages", icon: "mail", id: "nav-messages", badgeId: "nav-messages-count", i18nKey: "nav.messages" },
];

/**
 * Remplit les [data-icon] d'un sous-arbre. Si la page a oublié d'inclure
 * shared/icons.js, on le charge à la volée ; si même cela échoue (réseau,
 * fichier absent), les boutons-icônes reçoivent leur libellé en texte
 * plutôt que de rester vides et muets.
 */
function applyIcons(root) {
  const scope = root || document;
  if (window.EKIcons && typeof window.EKIcons.apply === "function") {
    try { window.EKIcons.apply(scope); } catch { iconTextFallback(scope); }
    return;
  }
  let script = document.getElementById("ek-icons-script");
  if (!script) {
    script = document.createElement("script");
    script.id = "ek-icons-script";
    script.src = "/shared/icons.js";
    document.head.appendChild(script);
  }
  script.addEventListener("load", () => {
    if (window.EKIcons) { try { window.EKIcons.apply(scope); } catch { iconTextFallback(scope); } }
    else iconTextFallback(scope);
  });
  script.addEventListener("error", () => iconTextFallback(scope));
}

/** Dernier recours : un bouton-icône vide redevient un libellé lisible. */
function iconTextFallback(scope) {
  const nodes = (scope || document).querySelectorAll("[data-icon-label]");
  nodes.forEach((el) => {
    if (el.querySelector("svg") || el.textContent.trim()) return;
    el.appendChild(document.createTextNode(el.getAttribute("data-icon-label")));
  });
}

/** Bouton rond de la barre de navigation (icône seule, donc libellée). */
function navIconLink(href, id, icon, label) {
  const a = document.createElement("a");
  a.href = href;
  a.id = id;
  a.className = "icon-btn";
  a.setAttribute("data-icon", icon);
  a.setAttribute("data-icon-label", label);
  a.title = label;
  // .nav a impose un padding vertical : on le neutralise pour garder le rond.
  a.style.padding = "0";
  return a;
}

function renderNav(active) {
  const user = getUser();
  const el = document.getElementById("nav");
  if (!el) return;

  el.replaceChildren();

  // Les libellés sont écrits ici, jamais reçus de l'API.
  // Pas de <span> autour du texte : .nav span est réservé (theme.css) et
  // forcerait la couleur du libellé.
  NAV_ITEMS.forEach((item) => {
    const a = document.createElement("a");
    a.href = item.href;
    if (item.id) a.id = item.id;
    a.setAttribute("data-icon", item.icon);
    /* Pack 7 — i18n : le libellé est résolu à l'affichage via EKI18n.t(),
       avec fallback immédiat sur le texte français si i18n n'est pas
       disponible (script non chargé, dictionnaire absent). */
    const texte = (window.EKI18n && item.i18nKey) ? window.EKI18n.t(item.i18nKey) : item.label;
    a.appendChild(document.createTextNode(texte));
    if (item.i18nKey) a.setAttribute("data-i18n", item.i18nKey);
    if (active === item.href) {
      a.className = "active";
      a.setAttribute("aria-current", "page");
    }
    /* Pastille de comptage sur une entrée TEXTE (« Messages »).
       <i> et non <span> : theme.css force la couleur de tout .nav span, et le
       masque même sous 520px. La pastille est aria-hidden — le compte est
       repris dans l'aria-label du lien, pour n'être annoncé qu'une fois. */
    if (item.badgeId) {
      const pastille = document.createElement("i");
      pastille.id = item.badgeId;
      pastille.className = "nav-count";
      pastille.hidden = true;
      pastille.setAttribute("aria-hidden", "true");
      a.appendChild(pastille);
    }
    el.appendChild(a);
  });

  // --- Cloche des notifications + pastille des non-lues ------------------
  const bell = navIconLink("notifications.html", "nav-bell", "bell", "Notifications");
  if (active === "notifications.html") bell.setAttribute("aria-current", "page");
  // <i> et non <span> : theme.css force la couleur de tout .nav span.
  const badge = document.createElement("i");
  badge.id = "nav-bell-count";
  badge.className = "badge-count";
  badge.style.fontStyle = "normal";
  badge.hidden = true;
  // Le compte est déjà repris dans le libellé du lien : muet ici.
  badge.setAttribute("aria-hidden", "true");
  bell.appendChild(badge);
  el.appendChild(bell);

  // --- Profil : l'icône de tête REMPLACE le nom écrit --------------------
  const profile = navIconLink("profile.html", "nav-profile", "user", "Mon profil");
  // Le prénom vient de la base : posé en propriété title, jamais interpolé
  // dans du HTML (un nom contenant des chevrons injecterait sinon du balisage).
  if (user && user.firstName) profile.title = `Mon profil — ${user.firstName}`;
  if (active === "profile.html") profile.setAttribute("aria-current", "page");
  el.appendChild(profile);

  // --- Déconnexion : #logout-link et son écouteur survivent -------------
  const link = navIconLink("#", "logout-link", "logout", "Déconnexion");
  link.addEventListener("click", (e) => { e.preventDefault(); logout(); });
  el.appendChild(link);

  applyIcons(el);
  refreshNotificationBadge();
  poserAlertes();
}

/* =====================================================================
   ALERTES DE LA BANQUE — une ligne ici, aucune dans les huit pages

   L'administration écrit une annonce ; elle s'affiche en BANNIÈRE sous la
   barre de navigation, ou en FENÊTRE si elle est urgente. Tout est construit
   par /shared/alertes-client.js : ce fichier ne fait que l'appeler.

   POURQUOI L'APPEL VIT DANS renderNav() ET NON DANS HUIT BALISES <script>.
   renderNav() est appelé par EXACTEMENT les huit pages authentifiées de
   l'espace client, et par aucune autre : la bannière couvre donc tout
   l'espace client sans qu'un seul fichier HTML soit touché, et il n'existe
   aucun risque qu'une page nouvelle « oublie » la bannière — si elle a une
   navigation, elle a les annonces. Les écrans d'authentification (connexion,
   inscription, vérification, approbation QR, enrôlement) n'appellent pas
   renderNav() : ils n'affichent donc pas d'annonce, ce qui est la bonne
   réponse — une annonce s'adresse à un titulaire connu.

   LE MODULE EST CHARGÉ À LA VOLÉE, exactement comme applyIcons() charge le
   catalogue d'icônes : les pages n'ont pas à connaître ce fichier. S'il ne
   se charge pas (réseau, fichier absent), il ne se passe RIEN — pas
   d'erreur à l'écran, pas de trou dans la mise en page. Le sens du défaut
   est le bon : une annonce manquante est une gêne, une page cassée serait
   un client hors de ses comptes.
   ===================================================================== */
function poserAlertes() {
  if (window.EKAlertes && typeof window.EKAlertes.poser === "function") {
    try { window.EKAlertes.poser(); } catch { /* jamais d'erreur à l'écran */ }
    return;
  }
  /* Déjà en cours de chargement : le module se pose tout seul à son
     exécution (il vérifie la présence de #nav et du jeton). On ne demande
     donc pas un second téléchargement. */
  if (document.getElementById("ek-alertes-script")) return;
  const script = document.createElement("script");
  script.id = "ek-alertes-script";
  script.src = "/shared/alertes-client.js";
  document.head.appendChild(script);
}

/**
 * Pose (ou retire) un compte sur une pastille de la barre.
 * Retourné à part parce que DEUX entrées en portent une : la cloche et
 * l'entrée « Messages ». Une seule écriture, donc pas de dérive entre ce que
 * l'œil voit et ce que le lecteur d'écran annonce.
 */
function setNavBadge(badgeId, hostId, count, libelleZero, libelleUn, libellePluriel) {
  const badge = document.getElementById(badgeId);
  const host = document.getElementById(hostId);
  if (!badge) return;

  if (count > 0) {
    badge.textContent = count > 99 ? "99+" : String(count);
    badge.hidden = false;
    const libelle = `${count > 1 ? libellePluriel : libelleUn}`.replace("{n}", String(count));
    if (host) { host.title = libelle; host.setAttribute("aria-label", libelle); }
    return;
  }

  badge.textContent = "";
  badge.hidden = true;
  if (!host) return;
  /* Retour à zéro. Une entrée ICÔNE SEULE (la cloche) doit garder son libellé,
     sinon elle redevient muette. Une entrée TEXTE, elle, se suffit : lui poser
     un aria-label et une infobulle qui répètent le mot déjà écrit n'ajoute
     rien et fait apparaître une bulle d'aide vide de sens au survol. */
  if (host.classList.contains("icon-btn")) {
    host.title = libelleZero;
    host.setAttribute("aria-label", libelleZero);
  } else {
    host.removeAttribute("title");
    host.removeAttribute("aria-label");
  }
}

/**
 * Met à jour les pastilles de la barre : notifications non lues (cloche) et
 * messages non lus (entrée « Messages »).
 *
 * UN SEUL APPEL RÉSEAU POUR LES DEUX. Le compteur de messages voyage dans la
 * charge utile de /api/client/notifications/count, déjà appelée une fois par
 * rendu de page. Un second endpoint aurait doublé le coût de CHAQUE page de
 * l'espace client — 300 req/min par IP sur /api/, ce n'est pas un budget qu'on
 * dépense pour une pastille (voir shared/messagerie.js §5).
 *
 * Volontairement silencieuse : une pastille absente ne doit jamais casser
 * la page ni afficher d'erreur au client. Si le serveur ne sert pas encore le
 * champ des messages, la pastille reste simplement cachée.
 */
async function refreshNotificationBadge() {
  if (!getToken()) return;
  if (!document.getElementById("nav-bell-count") && !document.getElementById("nav-messages-count")) return;

  let data;
  try {
    data = await api("/api/client/notifications/count");
  } catch {
    return; // compteur indisponible : on laisse les pastilles en l'état
  }

  const unread = Number(data && data.unread) || 0;
  setNavBadge(
    "nav-bell-count", "nav-bell", unread,
    "Notifications", "Notifications — 1 non lue", "Notifications — {n} non lues"
  );

  /* Le nom du champ n'est pas encore figé côté serveur : on accepte les trois
     écritures plausibles plutôt que d'exiger la bonne. Zéro coût, et la
     pastille ne dépend pas d'un accord de nommage. */
  const messages =
    Number(data && (data.messagesNonLus ?? data.unreadMessages ?? data.messages)) || 0;
  /* Le libellé accessible CONTIENT le mot visible « Messages » : c'est ce
     qu'exige WCAG 2.5.3, et c'est ce qui permet à une commande vocale de
     dire « clique sur Messages » quand la pastille affiche 3. */
  setNavBadge(
    "nav-messages-count", "nav-messages", messages,
    "Messages", "Messages — 1 non lu", "Messages — {n} non lus"
  );
}
