import nodemailer, { type Transporter } from "nodemailer";
import { env } from "./env.js";
import { getSiteSetting } from "./siteConfig.js";

/**
 * ENVOI D'E-MAILS — best effort, jamais bloquant.
 * ─────────────────────────────────────────────────────────────────────────────
 * La banque tourne aujourd'hui SANS serveur SMTP : le client ne l'a pas encore
 * branché. Ce module est donc écrit pour que l'absence de configuration soit un
 * cas NORMAL et non une panne :
 *
 *   • aucune exception n'est levée pour signaler un échec d'envoi — l'appelant
 *     reçoit { envoye: false, raison } et décide seul de la suite ;
 *   • l'inscription, la vérification et tout le reste du parcours restent
 *     pleinement fonctionnels sans SMTP (le filet de sécurité est côté admin :
 *     l'administrateur récupère le lien de vérification et le transmet lui-même) ;
 *   • l'échec est journalisé EN CLAIR côté serveur, pour que l'exploitant voie
 *     dans ses logs qu'un courrier n'est pas parti, au lieu de le découvrir par
 *     un client qui n'a rien reçu.
 */

export interface ResultatEnvoi {
  envoye: boolean;
  /** Motif lisible de l'échec. Destiné aux logs, jamais renvoyé tel quel au visiteur. */
  raison?: string;
}

export interface MessageEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
}

/** Vert de la charte EKBANKING. Les e-mails ne peuvent pas lire theme.css : la
 *  couleur est donc écrite ici, en un seul endroit, et nulle part ailleurs. */
const VERT_BANQUE = "#213A38";
const VERT_CLAIR = "#3F7A6E";
const ENCRE = "#1B2422";
const ENCRE_DOUCE = "#5A6663";
const FOND = "#F4F6F5";

/** Configuration SMTP lue à chaque appel : une variable ajoutée sur l'hébergeur
 *  prend effet au redémarrage, sans qu'un cache interne la masque. */
interface ConfigSmtp {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
}

function lireVariable(nom: string): string | undefined {
  const brut = process.env[nom];
  if (typeof brut !== "string") return undefined;
  const valeur = brut.trim();
  return valeur.length > 0 ? valeur : undefined;
}

/**
 * Assemble la configuration SMTP, ou explique ce qui manque.
 * Le port par défaut suit SMTP_SECURE (465 en TLS implicite, 587 en STARTTLS).
 */
function chargerConfig(): { config: ConfigSmtp } | { manque: string } {
  const host = lireVariable("SMTP_HOST");
  const from = lireVariable("SMTP_FROM");

  const absents: string[] = [];
  if (!host) absents.push("SMTP_HOST");
  if (!from) absents.push("SMTP_FROM");
  if (!host || !from) {
    return { manque: `configuration SMTP incomplète (${absents.join(", ")} manquant·e·s)` };
  }

  const secure = (lireVariable("SMTP_SECURE") ?? "false").toLowerCase() === "true";

  const portBrut = lireVariable("SMTP_PORT");
  let port = secure ? 465 : 587;
  if (portBrut !== undefined) {
    const n = Number(portBrut);
    if (!Number.isInteger(n) || n <= 0 || n > 65535) {
      return { manque: `SMTP_PORT invalide (« ${portBrut} »)` };
    }
    port = n;
  }

  const user = lireVariable("SMTP_USER");
  const pass = lireVariable("SMTP_PASS");
  // Un identifiant sans mot de passe (ou l'inverse) est une configuration à
  // moitié saisie : elle échouerait à l'authentification. On le dit tout de suite.
  if ((user && !pass) || (!user && pass)) {
    return { manque: "SMTP_USER et SMTP_PASS doivent être fournis ensemble" };
  }

  return { config: { host, port, secure, user, pass, from } };
}

/** Vrai si un envoi est possible en l'état de la configuration. */
export function smtpEstConfigure(): boolean {
  return "config" in chargerConfig();
}

/**
 * Transporteur mémorisé. La clé est la configuration effective : si l'exploitant
 * change une variable et redémarre, un nouveau transporteur est créé.
 */
let transporteur: { cle: string; instance: Transporter } | null = null;

function obtenirTransporteur(config: ConfigSmtp): Transporter {
  const cle = JSON.stringify(config);
  if (transporteur && transporteur.cle === cle) return transporteur.instance;
  const instance = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: config.user && config.pass ? { user: config.user, pass: config.pass } : undefined,
    // Un SMTP injoignable ne doit pas retenir une requête HTTP indéfiniment.
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  transporteur = { cle, instance };
  return instance;
}

/**
 * Envoie un e-mail. NE LÈVE JAMAIS : tout échec (configuration absente, SMTP
 * injoignable, adresse refusée) ressort par { envoye: false, raison }.
 */
export async function envoyerEmail(message: MessageEmail): Promise<ResultatEnvoi> {
  const chargement = chargerConfig();

  if ("manque" in chargement) {
    // Journal EN CLAIR : c'est le seul endroit où l'exploitant apprend qu'un
    // courrier n'est pas parti, tant qu'aucun SMTP n'est branché.
    console.warn(
      `[mailer] E-mail NON envoyé à ${message.to} (« ${message.subject} ») — ${chargement.manque}. ` +
        `L'application reste utilisable : l'administrateur peut transmettre le lien depuis le back-office.`
    );
    return { envoye: false, raison: chargement.manque };
  }

  try {
    await obtenirTransporteur(chargement.config).sendMail({
      from: chargement.config.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
    });
    return { envoye: true };
  } catch (err) {
    const raison = err instanceof Error ? err.message : String(err);
    console.warn(
      `[mailer] Échec d'envoi à ${message.to} (« ${message.subject} ») — ${raison}. ` +
        `L'opération métier n'est PAS annulée pour autant.`
    );
    return { envoye: false, raison };
  }
}

/**
 * Racine publique utilisée pour fabriquer les liens cliquables.
 * En développement, un repli sur localhost évite d'avoir à configurer quoi que
 * ce soit ; en production, PUBLIC_BASE_URL doit pointer sur le domaine réel,
 * sinon les liens envoyés aux clients ramènent sur la machine du serveur.
 */
export function baseUrlPublique(): string {
  const fournie = lireVariable("PUBLIC_BASE_URL");
  if (fournie) return fournie.replace(/\/+$/, "");
  if (env.isProduction) {
    console.warn(
      "[mailer] PUBLIC_BASE_URL n'est pas défini en production : les liens envoyés " +
        "aux clients pointeront vers localhost et seront inutilisables."
    );
  }
  return `http://localhost:${env.port}`;
}

/** Lien d'atterrissage de la vérification d'adresse. */
export function lienVerification(token: string): string {
  return `${baseUrlPublique()}/app/verify.html?token=${encodeURIComponent(token)}`;
}

function echapper(valeur: string): string {
  return valeur.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string
  );
}

interface GabaritOptions {
  marque: string;
  titre: string;
  /** Paragraphes de corps, en texte brut : ils sont échappés avant insertion. */
  paragraphes: string[];
  bouton?: { label: string; href: string };
  /** Mention discrète en pied de message. */
  pied: string;
}

/**
 * Gabarit HTML sobre aux couleurs de la banque, avec son repli texte brut.
 * Tableaux et styles en ligne : c'est le seul balisage que les clients de
 * messagerie rendent de façon fiable (Outlook ignore une bonne part du CSS).
 */
export function gabaritEmail(options: GabaritOptions): { html: string; text: string } {
  const { marque, titre, paragraphes, bouton, pied } = options;

  const corpsHtml = paragraphes
    .map(
      (p) =>
        `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${ENCRE};">${echapper(p)}</p>`
    )
    .join("");

  const boutonHtml = bouton
    ? `<p style="margin:24px 0;">
         <a href="${echapper(bouton.href)}"
            style="display:inline-block;padding:13px 26px;border-radius:8px;background:${VERT_BANQUE};
                   color:#FFFFFF;font-size:15px;font-weight:600;text-decoration:none;">${echapper(bouton.label)}</a>
       </p>
       <p style="margin:0 0 16px;font-size:13px;line-height:1.6;color:${ENCRE_DOUCE};">
         Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur :<br />
         <span style="word-break:break-all;color:${VERT_CLAIR};">${echapper(bouton.href)}</span>
       </p>`
    : "";

  const html = `<!doctype html>
<html lang="fr">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>${echapper(titre)}</title></head>
<body style="margin:0;padding:0;background:${FOND};">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${FOND};padding:28px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#FFFFFF;border-radius:14px;overflow:hidden;border:1px solid #E1E6E4;">
        <tr><td style="background:${VERT_BANQUE};padding:22px 28px;">
          <span style="font-size:19px;font-weight:700;letter-spacing:0.04em;color:#FFFFFF;">${echapper(marque)}</span>
        </td></tr>
        <tr><td style="padding:28px;font-family:Arial,Helvetica,sans-serif;">
          <h1 style="margin:0 0 18px;font-size:20px;line-height:1.35;color:${VERT_BANQUE};">${echapper(titre)}</h1>
          ${corpsHtml}
          ${boutonHtml}
        </td></tr>
        <tr><td style="padding:18px 28px;border-top:1px solid #E1E6E4;font-family:Arial,Helvetica,sans-serif;">
          <p style="margin:0;font-size:12px;line-height:1.6;color:${ENCRE_DOUCE};">${echapper(pied)}</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  // Repli texte : certains clients (et beaucoup de filtres anti-spam) ne lisent
  // que celui-ci. Il porte la même information, lien compris.
  const text = [
    marque,
    "",
    titre,
    "",
    ...paragraphes,
    ...(bouton ? ["", `${bouton.label} : ${bouton.href}`] : []),
    "",
    pied,
  ].join("\n");

  return { html, text };
}

/** Nom affiché de la banque, lu dans la configuration (jamais une constante). */
async function nomDeLaBanque(): Promise<string> {
  try {
    const setting = await getSiteSetting();
    const nom = `${setting.brandPrefix}${setting.brandSuffix}`.trim();
    return nom || "EKBANKING";
  } catch {
    // La marque ne doit pas empêcher un e-mail de partir.
    return "EKBANKING";
  }
}

/**
 * Courrier de vérification d'adresse. Renvoie l'indicateur d'envoi ;
 * l'appelant ne doit RIEN en déduire dans sa réponse HTTP (ne pas révéler
 * au visiteur si l'infrastructure d'envoi fonctionne ou non).
 */
export async function envoyerEmailVerification(
  destinataire: string,
  prenom: string,
  token: string
): Promise<ResultatEnvoi> {
  const marque = await nomDeLaBanque();
  const lien = lienVerification(token);

  const { html, text } = gabaritEmail({
    marque,
    titre: "Confirmez votre adresse email",
    paragraphes: [
      `Bonjour ${prenom},`,
      `Votre demande d'ouverture de compte chez ${marque} a bien été reçue. Avant qu'un conseiller ne l'examine, confirmez que cette adresse email vous appartient.`,
      "Ce lien est valable 24 heures.",
      "Si vous n'êtes à l'origine d'aucune demande, ignorez ce message : aucun compte ne sera ouvert à votre nom sans cette confirmation.",
    ],
    bouton: { label: "Confirmer mon adresse", href: lien },
    pied: `${marque} — message automatique, merci de ne pas y répondre. Nous ne vous demanderons jamais votre mot de passe par email.`,
  });

  return envoyerEmail({ to: destinataire, subject: `${marque} — confirmez votre adresse email`, html, text });
}
