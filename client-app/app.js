/* ── Audit sécurité : session en cookie HttpOnly, plus en localStorage ──
   Le JWT n'est plus stocké côté JS : le serveur le pose en cookie
   `ek_session` HttpOnly, invisible à toute XSS. Le navigateur l'envoie
   automatiquement à chaque fetch same-origin (credentials: "same-origin").

   Le PROFIL utilisateur reste en localStorage (c'est juste un affichage :
   nom, email, numéro client — déjà visibles dans le DOM dès qu'on est
   connecté). Le serveur reste la source de vérité ; `requireAuth()` dit
   « probablement connecté », mais c'est le 401 d'une vraie requête qui
   tranche — logique inchangée.

   Contre le CSRF, le serveur pose en parallèle un cookie `ek_csrf`
   NON-HttpOnly que ce fichier lit via document.cookie et renvoie dans
   l'en-tête `X-CSRF-Token` sur chaque mutation. Un attaquant tiers ne
   peut pas lire ce cookie depuis son origine, donc ne peut pas fabriquer
   l'en-tête → les POST forgés depuis une page piégée sont rejetés 403
   par le serveur. */
const USER_KEY = "ek_client_user";
const CSRF_COOKIE_NAME = "ek_csrf";

function getUser() { try { return JSON.parse(localStorage.getItem(USER_KEY) || "null"); } catch { return null; } }

/* Shims rétrocompatibles pour les pages qui n'ont pas encore été migrées.
   Depuis la bascule cookie HttpOnly, JAMAIS de JWT côté JS :
   - getToken() renvoie null. Les sites `Bearer ${getToken()}` n'ajouteront
     donc PAS de header Authorization (le ternaire `getToken() ? … : {}`
     retombe sur {}), et le navigateur enverra le cookie de session tout
     seul. En conséquence il ne faut JAMAIS écrire `Authorization: "Bearer "
     + getToken()` sans garde ternaire, sinon on produit "Bearer null".
   - setToken() devient no-op : le serveur pose directement le nouveau
     cookie dans sa réponse (Set-Cookie après un changement de mot de passe,
     par exemple), le JS n'a plus rien à stocker.
   - setSession(token, user) : si on reçoit deux arguments (ancien usage),
     on IGNORE le premier et on garde le profil. Si un seul, c'est l'usage
     moderne (profil seul). */
function getToken() { return null; }
function setToken(_token) { /* no-op : la session vit dans le cookie HttpOnly */ }
function setSession(a, b) {
  const user = (arguments.length >= 2) ? b : a;
  localStorage.setItem(USER_KEY, JSON.stringify(user ?? null));
  return true;
}
function clearSession() {
  localStorage.removeItem(USER_KEY);
}

/* Lit le cookie CSRF posé par le serveur. document.cookie n'expose PAS
   `ek_session` (HttpOnly), seulement `ek_csrf`. Renvoie null si absent :
   une mutation sans CSRF partira sans en-tête et le serveur répondra 403. */
function getCsrfToken() {
  const match = (document.cookie || "").match(/(?:^|;\s*)ek_csrf=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

/* Les méthodes sûres (GET/HEAD/OPTIONS) ne portent pas de CSRF.
   Pour tout le reste, on envoie l'en-tête quand on le trouve. */
const METHODES_SURES = new Set(["GET", "HEAD", "OPTIONS"]);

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
  const methode = (options.method || "GET").toUpperCase();
  const csrf = METHODES_SURES.has(methode) ? null : getCsrfToken();
  /* Signal qu'une session a probablement été ouverte dans ce navigateur.
     Le cookie HttpOnly n'est pas lisible en JS, donc on s'appuie sur la
     présence du profil en localStorage (posé au login) OU du cookie CSRF
     (posé en parallèle du cookie session). L'un ou l'autre présent →
     « on avait une session », donc un 401 veut dire qu'elle a expiré. */
  const session_probable = !!(getUser() || getCsrfToken());

  const res = await fetch(path, {
    ...options,
    /* Indispensable : sans credentials le navigateur n'envoie pas le
       cookie HttpOnly. "same-origin" suffit — l'app, l'admin et l'API
       sont servis par le même host. */
    credentials: "same-origin",
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(csrf ? { "X-CSRF-Token": csrf } : {}),
      ...(options.headers || {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));

  if (res.status === 401 && session_probable && String(path).indexOf("/api/auth/") !== 0) {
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

/* Le serveur reste la source de vérité : getUser() est un indicateur
   local qu'une session A ÉTÉ ouverte dans ce navigateur. Si le cookie
   HttpOnly a été nettoyé (logout ailleurs, suspension, expiration), api()
   recevra 401 et redirigera — ici on évite juste un flash de page vide. */
function requireAuth() {
  if (!getUser() && !getCsrfToken()) window.location.href = "/app/login.html";
}

/* Logout propre : prévient le serveur pour qu'il expire les deux cookies
   via Set-Cookie Max-Age=0. Sans cet aller-retour, le navigateur garderait
   le cookie jusqu'à expiration naturelle du JWT (12 h). */
async function logout() {
  try {
    await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
  } catch { /* même si le serveur est injoignable, on nettoie localement */ }
  clearSession();
  window.location.href = "/app/login.html";
}

/** Format d'affichage des nombres et des dates : celui de la langue choisie. */
function formatLocal(devise) {
  return window.EKSite ? window.EKSite.locale(devise) : "fr-FR";
}

function money(amount, currency) {
  const devise = currency || (window.EKSite && window.EKSite.currency()) || "XOF";
  const n = Number(amount);
  const decimales = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
  try {
    return n.toLocaleString(formatLocal(devise), { style: "currency", currency: devise, ...decimales });
  } catch {
    return `${n.toLocaleString(formatLocal(devise), decimales)} ${devise}`;
  }
}

function formatDate(iso) {
  return new Date(iso).toLocaleString(formatLocal(), { dateStyle: "medium", timeStyle: "short" });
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
      /* Audit : session en cookie HttpOnly, voir en-tête du fichier. */
      credentials: "same-origin",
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

/* Regroupement en 6 entrées principales — avant on en avait ONZE sur une
   seule ligne, l'utilisateur ne retrouvait rien. La hiérarchie est celle
   d'une banque en ligne classique : Comptes → Virer → Cartes → Services
   (outils satellites) → Dossier → Messagerie. Les enfants s'affichent
   dans un menu déroulant au survol ou au focus clavier. */
const NAV_ITEMS = [
  { href: "dashboard.html", label: "Comptes", icon: "wallet", i18nKey: "nav.accounts" },
  {
    label: "Virer",
    icon: "transfer",
    /* Raccourci au clic sur l'entrée parent : la page la plus utilisée du
       groupe. Le sous-menu reste disponible pour les deux autres. */
    href: "transfer.html",
    children: [
      { href: "transfer.html", label: "Nouveau virement", icon: "transfer", i18nKey: "nav.transfers" },
      { href: "beneficiaries.html", label: "Bénéficiaires", icon: "users", i18nKey: "nav.beneficiaries" },
      { href: "rib-qr.html", label: "Mon RIB", icon: "qr" },
    ],
  },
  { href: "cards.html", label: "Cartes", icon: "card", i18nKey: "nav.cards" },
  {
    label: "Services",
    icon: "chart",
    children: [
      { href: "membres.html", label: "Membres du compte", icon: "users" },
      { href: "parrainage.html", label: "Parrainage", icon: "users" },
      { href: "simulateur.html", label: "Simulateur de prêt", icon: "calculator", i18nKey: "nav.simulator" },
      { href: "budget.html", label: "Budget", icon: "chart", i18nKey: "nav.budget" },
    ],
  },
  { href: "documents.html", label: "Mon dossier", icon: "document", i18nKey: "nav.documents" },
  { href: "messages.html", label: "Messagerie", icon: "mail", id: "nav-messages", badgeId: "nav-messages-count", i18nKey: "nav.messages" },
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
  //
  // Un item avec children[] devient un bouton déroulant : au survol/focus,
  // un menu absolute s'ouvre sous lui. L'item parent reste cliquable si on
  // lui a donné un href (raccourci vers la page phare du groupe) ; sinon
  // c'est un <button>, inerte au clic hors sous-menu.
  /* Le dictionnaire peut ne pas être encore chargé : on garde alors le libellé. */
  const libelleMenu = (entree) => {
    if (window.EKI18n && entree.i18nKey) {
      const traduit = window.EKI18n.t(entree.i18nKey);
      if (traduit !== entree.i18nKey) return traduit;
    }
    return entree.label;
  };

  NAV_ITEMS.forEach((item) => {
    const texte = libelleMenu(item);

    if (item.children && item.children.length) {
      /* Wrapper .nav-group — porte le sous-menu, intercepte le survol. */
      const group = document.createElement("span");
      group.className = "nav-group";

      const head = document.createElement("a");
      head.href = item.href || "#";
      if (!item.href) {
        head.setAttribute("role", "button");
        head.addEventListener("click", (e) => e.preventDefault());
      }
      head.className = "nav-group-head";
      head.setAttribute("aria-haspopup", "menu");
      head.setAttribute("aria-expanded", "false");
      head.appendChild(document.createTextNode(texte));
      /* Chevron dessiné en CSS (::after) : pas d'icône SVG supplémentaire
         à charger pour un signe aussi minime. */
      /* Souligné noir si un des enfants est la page courante. */
      const activeChild = item.children.some((c) => c.href === active);
      if (activeChild || (item.href && active === item.href)) {
        head.classList.add("active");
      }
      group.appendChild(head);

      const panel = document.createElement("div");
      panel.className = "nav-group-panel";
      panel.setAttribute("role", "menu");
      item.children.forEach((child) => {
        const link = document.createElement("a");
        link.href = child.href;
        link.className = "nav-group-item";
        link.setAttribute("role", "menuitem");
        link.setAttribute("data-icon", child.icon || "chevron");
        const childText = libelleMenu(child);
        link.appendChild(document.createTextNode(childText));
        if (child.i18nKey) link.setAttribute("data-i18n", child.i18nKey);
        if (active === child.href) {
          link.classList.add("active");
          link.setAttribute("aria-current", "page");
        }
        panel.appendChild(link);
      });
      group.appendChild(panel);

      /* Ouverture au focus clavier de la head, fermeture quand le focus
         quitte le groupe entier. Le hover est géré en CSS pur. */
      head.addEventListener("focus", () => head.setAttribute("aria-expanded", "true"));
      group.addEventListener("focusout", (e) => {
        if (!group.contains(e.relatedTarget)) {
          head.setAttribute("aria-expanded", "false");
        }
      });

      el.appendChild(group);
      return;
    }

    const a = document.createElement("a");
    a.href = item.href;
    if (item.id) a.id = item.id;
    a.setAttribute("data-icon", item.icon);
    a.appendChild(document.createTextNode(texte));
    if (item.i18nKey) a.setAttribute("data-i18n", item.i18nKey);
    if (active === item.href) {
      a.className = "active";
      a.setAttribute("aria-current", "page");
    }
    /* Pastille de comptage sur une entrée TEXTE (« Messagerie »).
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
  if (!getUser()) return;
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
