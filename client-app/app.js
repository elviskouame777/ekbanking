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
   NAVIGATION CLIENT
   ---------------------------------------------------------------------
   Chaque entrée porte son icône (data-icon), remplie par shared/icons.js.
   Le NOM du client n'est plus écrit : il est remplacé par une icône de
   tête menant au profil. La déconnexion et les notifications sont elles
   aussi des icônes SEULES — elles portent donc obligatoirement un
   libellé accessible (data-icon-label) et une infobulle (title).
   ===================================================================== */

const NAV_ITEMS = [
  { href: "dashboard.html", label: "Comptes", icon: "wallet" },
  { href: "beneficiaries.html", label: "Bénéficiaires", icon: "users" },
  { href: "transfer.html", label: "Virements", icon: "transfer" },
  { href: "cards.html", label: "Cartes", icon: "card" },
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
    a.setAttribute("data-icon", item.icon);
    a.appendChild(document.createTextNode(item.label));
    if (active === item.href) {
      a.className = "active";
      a.setAttribute("aria-current", "page");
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
}

/**
 * Met à jour la pastille des notifications non lues.
 * Volontairement silencieuse : une pastille absente ne doit jamais casser
 * la page ni afficher d'erreur au client.
 */
async function refreshNotificationBadge() {
  const badge = document.getElementById("nav-bell-count");
  const bell = document.getElementById("nav-bell");
  if (!badge || !getToken()) return;

  let unread = 0;
  try {
    const data = await api("/api/client/notifications/count");
    unread = Number(data && data.unread) || 0;
  } catch {
    return; // compteur indisponible : on laisse la pastille en l'état
  }

  if (unread > 0) {
    badge.textContent = unread > 99 ? "99+" : String(unread);
    badge.hidden = false;
    const libelle = `Notifications — ${unread} non lue${unread > 1 ? "s" : ""}`;
    if (bell) { bell.title = libelle; bell.setAttribute("aria-label", libelle); }
  } else {
    badge.textContent = "";
    badge.hidden = true;
    if (bell) { bell.title = "Notifications"; bell.setAttribute("aria-label", "Notifications"); }
  }
}
