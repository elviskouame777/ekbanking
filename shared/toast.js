/* ==========================================================================
   OpenBanking — SYSTÈME DE TOAST PARTAGÉ
   Fichier : /shared/toast.js
   Chargement : <script src="/shared/toast.js" defer></script>

   REMPLACE les `alert()` natifs du client-app et de l'admin-panel. Dépose
   un conteneur unique sur <body>, offre un seul point d'entrée :

       EKToast.show(message, { type: 'success' | 'error' | 'warn' | 'info',
                               duration: 4000, action: { label, onClick } });

       // raccourcis :
       EKToast.ok(message)     // succès, 3 s
       EKToast.error(message)  // erreur, 6 s (plus long : on veut qu'on lise)
       EKToast.warn(message)   // avertissement, 5 s
       EKToast.info(message)   // information, 4 s

   Thématisable : les couleurs piochent dans les variables --ek-* de theme.css
   et des presets, donc un passage en « neo-sombre » ou « banque-privee »
   change l'apparence du toast sans rien à modifier ici.

   Accessibilité : aria-live="polite" sur le conteneur, role="status" pour
   les succès/info et role="alert" pour les erreurs/warn (annoncés tout de
   suite par le lecteur d'écran). Le toast peut être fermé avec Échap.

   JavaScript classique, pas de module ES, aucune dépendance.
   ========================================================================== */

(function () {
  "use strict";
  if (window.EKToast) return;

  var CONTAINER_ID = "ek-toast-container";
  var STYLE_ID = "ek-toast-style";

  function style() {
    if (document.getElementById(STYLE_ID)) return;
    var css =
      "#" + CONTAINER_ID + "{position:fixed;top:24px;right:24px;z-index:9999;display:flex;flex-direction:column;gap:10px;pointer-events:none;max-width:420px}" +
      "@media (max-width:640px){#" + CONTAINER_ID + "{top:12px;right:12px;left:12px;max-width:none}}" +
      ".ek-toast{pointer-events:auto;background:var(--ek-cream-soft,#fff);color:var(--ek-ink,#1a1a1a);border:1px solid var(--ek-cream-line,#e4e8ec);border-left:4px solid var(--ek-green,#213A38);border-radius:10px;padding:14px 18px;box-shadow:0 10px 30px rgba(0,0,0,.08),0 2px 6px rgba(0,0,0,.04);font-size:14px;line-height:1.5;display:flex;align-items:flex-start;gap:12px;transform:translateX(120%);opacity:0;transition:transform .25s cubic-bezier(.2,.9,.3,1.2),opacity .2s ease;max-width:100%}" +
      ".ek-toast.show{transform:translateX(0);opacity:1}" +
      ".ek-toast.leaving{transform:translateX(120%);opacity:0}" +
      ".ek-toast .ek-toast-body{flex:1;word-wrap:break-word}" +
      ".ek-toast .ek-toast-close{background:transparent;border:0;cursor:pointer;color:inherit;opacity:.5;padding:0;font-size:18px;line-height:1;align-self:flex-start;margin-top:-1px}" +
      ".ek-toast .ek-toast-close:hover{opacity:1}" +
      ".ek-toast .ek-toast-action{background:transparent;border:0;cursor:pointer;color:var(--ek-green,#213A38);font-weight:600;font-size:13px;padding:4px 0;margin-top:4px;text-decoration:underline;display:inline-block}" +
      ".ek-toast-ok{border-left-color:#16a34a}" +
      ".ek-toast-error{border-left-color:#dc2626}" +
      ".ek-toast-warn{border-left-color:#d97706}" +
      ".ek-toast-info{border-left-color:var(--ek-green,#213A38)}" +
      "@media (prefers-reduced-motion:reduce){.ek-toast{transition:opacity .15s ease;transform:none}.ek-toast.leaving{transform:none}}";
    var el = document.createElement("style");
    el.id = STYLE_ID;
    el.textContent = css;
    (document.head || document.documentElement).appendChild(el);
  }

  function container() {
    var c = document.getElementById(CONTAINER_ID);
    if (c) return c;
    c = document.createElement("div");
    c.id = CONTAINER_ID;
    c.setAttribute("aria-live", "polite");
    c.setAttribute("aria-atomic", "false");
    (document.body || document.documentElement).appendChild(c);
    return c;
  }

  function show(message, opts) {
    style();
    opts = opts || {};
    var type = opts.type || "info";
    var duration = typeof opts.duration === "number" ? opts.duration : (type === "error" ? 6000 : type === "warn" ? 5000 : type === "ok" ? 3000 : 4000);
    var toast = document.createElement("div");
    toast.className = "ek-toast ek-toast-" + type;
    toast.setAttribute("role", (type === "error" || type === "warn") ? "alert" : "status");

    var body = document.createElement("div");
    body.className = "ek-toast-body";
    body.textContent = String(message == null ? "" : message);
    toast.appendChild(body);

    if (opts.action && typeof opts.action.onClick === "function" && opts.action.label) {
      var act = document.createElement("button");
      act.type = "button";
      act.className = "ek-toast-action";
      act.textContent = String(opts.action.label);
      act.addEventListener("click", function () {
        try { opts.action.onClick(); } catch (e) {}
        dismiss();
      });
      body.appendChild(document.createElement("br"));
      body.appendChild(act);
    }

    var close = document.createElement("button");
    close.type = "button";
    close.className = "ek-toast-close";
    close.setAttribute("aria-label", "Fermer");
    close.textContent = "×";
    close.addEventListener("click", dismiss);
    toast.appendChild(close);

    container().appendChild(toast);
    requestAnimationFrame(function () { toast.classList.add("show"); });

    var timer = null;
    function dismiss() {
      if (timer) { clearTimeout(timer); timer = null; }
      toast.classList.add("leaving");
      setTimeout(function () { if (toast.parentNode) toast.parentNode.removeChild(toast); }, 260);
    }
    if (duration > 0) timer = setTimeout(dismiss, duration);

    return { dismiss: dismiss };
  }

  function onEsc(ev) {
    if (ev.key !== "Escape") return;
    var toasts = container().querySelectorAll(".ek-toast");
    if (toasts.length) toasts[toasts.length - 1].querySelector(".ek-toast-close").click();
  }
  document.addEventListener("keydown", onEsc);

  window.EKToast = {
    show: show,
    ok: function (m, o) { return show(m, Object.assign({}, o || {}, { type: "ok" })); },
    error: function (m, o) { return show(m, Object.assign({}, o || {}, { type: "error" })); },
    warn: function (m, o) { return show(m, Object.assign({}, o || {}, { type: "warn" })); },
    info: function (m, o) { return show(m, Object.assign({}, o || {}, { type: "info" })); },
  };
})();
