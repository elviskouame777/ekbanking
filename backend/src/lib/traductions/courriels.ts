/**
 * E-mails traduits. Le français reste dans lib/mailer.ts (modèles modifiables
 * depuis l'administration) ; les autres langues sont ici. Le typage exige un
 * texte dans chaque langue pour chaque modèle et chaque événement.
 */
import type { Langue } from "../formats.js";

export type CleModele =
  | "verification_email"
  | "compte_ouvert"
  | "virement_execute"
  | "virement_rejete"
  | "carte_activee"
  | "message_conseiller"
  | "securite_alerte";

/** Les événements signalés au titulaire, tels que les routes les nomment. */
export type EvenementSecurite =
  | "Code de connexion attribué par un conseiller"
  | "Réinitialisation du mot de passe par un conseiller"
  | "Double authentification désactivée par un conseiller"
  | "Nouvelle application d'authentification enrôlée"
  | "Changement du mot de passe"
  | "Double authentification activée";

/** Valeurs de remplacement que les routes écrivent en français. */
type ValeurConnue =
  | "appareil inconnu"
  | "inconnue"
  | "bénéficiaire non renseigné"
  | "à attribuer"
  | "virtuelle"
  | "physique"
  | "Votre conseiller";

export interface TextesCourriels {
  modeles: Record<CleModele, { sujet: string; corpsHtml: string }>;
  valeurs: Record<ValeurConnue, string>;
  evenements: Record<EvenementSecurite, string>;
}

export const PIEDS: Record<Langue, string> = {
  fr: "{marque} — message automatique, merci de ne pas y répondre. Nous ne vous demanderons jamais votre mot de passe par email.",
  en: "{marque} — automated message, please do not reply. We will never ask for your password by email.",
  es: "{marque} — mensaje automático, por favor no responda. Nunca le pediremos su contraseña por correo electrónico.",
  de: "{marque} — automatische Nachricht, bitte nicht antworten. Wir fragen Sie niemals per E-Mail nach Ihrem Passwort.",
  ar: "{marque} — رسالة آلية، يرجى عدم الرد عليها. لن نطلب منك أبداً كلمة المرور عبر البريد الإلكتروني.",
  el: "{marque} — αυτόματο μήνυμα, παρακαλούμε μην απαντήσετε. Δεν θα σας ζητήσουμε ποτέ τον κωδικό σας μέσω email.",
};

type Bloc = string | string[] | { bouton: string; href: string } | { secours: string };

/** Même balisage que les modèles français : l'habillage est commun. */
function corps(titre: string, ...blocs: Bloc[]): string {
  const html = blocs.map((bloc) => {
    if (typeof bloc === "string") return `<p>${bloc}</p>`;
    if (Array.isArray(bloc)) {
      return `<ul>\n${bloc.map((ligne) => `  <li>${ligne}</li>`).join("\n")}\n</ul>`;
    }
    if ("bouton" in bloc) {
      return `<p style="margin:24px 0;"><a href="${bloc.href}" class="bouton">${bloc.bouton}</a></p>`;
    }
    return `<p style="margin:0 0 16px;font-size:13px;line-height:1.6;color:#5A6663;">${bloc.secours}<br /><span style="word-break:break-all;color:#CC2936;">{{lien}}</span></p>`;
  });
  return [`<h1>${titre}</h1>`, ...html].join("\n");
}

const ESPACE = "{{lienEspace}}";

const en: TextesCourriels = {
  modeles: {
    verification_email: {
      sujet: "{{marque}} — confirm your email address",
      corpsHtml: corps(
        "Confirm your email address",
        "Hello {{prenom}},",
        "We have received your request to open an account with {{marque}}. Before an adviser reviews it, please confirm that this email address is yours.",
        "This link is valid for 24 hours.",
        "If you did not make any request, ignore this message: no account will be opened in your name without this confirmation.",
        { bouton: "Confirm my address", href: "{{lien}}" },
        { secours: "If the button does not work, copy this link into your browser:" }
      ),
    },
    compte_ouvert: {
      sujet: "{{marque}} — your account is open",
      corpsHtml: corps(
        "Your account is open",
        "Hello {{prenom}},",
        "Your application has been reviewed and approved. Your account is now active.",
        ["Account number: {{numeroCompte}}", "IBAN: {{iban}}", "Currency: {{devise}}"],
        { bouton: "Go to my account", href: ESPACE }
      ),
    },
    virement_execute: {
      sujet: "{{marque}} — transfer of {{montant}} {{devise}} executed",
      corpsHtml: corps(
        "Your transfer has been executed",
        "Hello {{prenom}},",
        "The following transfer was executed on {{date}}.",
        [
          "Amount: {{montant}} {{devise}}",
          "Beneficiary: {{beneficiaire}}",
          "Reference: {{reference}}",
        ],
        "The details are available in your online account.",
        { bouton: "View my transactions", href: ESPACE }
      ),
    },
    virement_rejete: {
      sujet: "{{marque}} — transfer of {{montant}} {{devise}} refused",
      corpsHtml: corps(
        "Your transfer was not executed",
        "Hello {{prenom}},",
        "The following transfer, requested on {{date}}, could not be executed.",
        [
          "Amount: {{montant}} {{devise}}",
          "Beneficiary: {{beneficiaire}}",
          "Reference: {{reference}}",
        ],
        "Reason: {{motif}}",
        "No amount has been debited from your account. You can submit a new request from your online account.",
        { bouton: "Go to my account", href: ESPACE }
      ),
    },
    carte_activee: {
      sujet: "{{marque}} — your card is active",
      corpsHtml: corps(
        "Your card is active",
        "Hello {{prenom}},",
        "Your card request has been accepted. Your {{typeCarte}} card ending in {{derniersChiffres}} is active.",
        "The full number and security code can only be viewed in your online account. {{marque}} will never ask you for them by email or phone.",
        { bouton: "View my card", href: ESPACE }
      ),
    },
    message_conseiller: {
      sujet: "{{marque}} — your adviser has written to you",
      corpsHtml: corps(
        "You have a message",
        "Hello {{prenom}},",
        "{{conseiller}} has written to you in your {{marque}} secure messaging.",
        "The content of your correspondence is never repeated in an email: it can only be read in your account, after signing in.",
        { bouton: "Read my message", href: ESPACE },
        "{{marque}} will never ask for your sign-in details, your code or your card security code by email."
      ),
    },
    securite_alerte: {
      sujet: "{{marque}} — security alert on your account",
      corpsHtml: corps(
        "Security alert",
        "Hello {{prenom}},",
        "A security event was recorded on your account on {{date}}.",
        ["Event: {{evenement}}", "Device: {{appareil}}", "IP address: {{adresseIp}}"],
        "If this was you, there is nothing to do. If not, change your password immediately and contact your adviser.",
        { bouton: "Secure my account", href: ESPACE }
      ),
    },
  },
  valeurs: {
    "appareil inconnu": "unknown device",
    inconnue: "unknown",
    "bénéficiaire non renseigné": "beneficiary not provided",
    "à attribuer": "to be assigned",
    virtuelle: "virtual",
    physique: "physical",
    "Votre conseiller": "Your adviser",
  },
  evenements: {
    "Code de connexion attribué par un conseiller": "Sign-in code assigned by an adviser",
    "Réinitialisation du mot de passe par un conseiller": "Password reset by an adviser",
    "Double authentification désactivée par un conseiller":
      "Two-factor authentication disabled by an adviser",
    "Nouvelle application d'authentification enrôlée": "New authentication app enrolled",
    "Changement du mot de passe": "Password changed",
    "Double authentification activée": "Two-factor authentication enabled",
  },
};

const es: TextesCourriels = {
  modeles: {
    verification_email: {
      sujet: "{{marque}} — confirme su dirección de correo",
      corpsHtml: corps(
        "Confirme su dirección de correo",
        "Hola {{prenom}}:",
        "Hemos recibido su solicitud de apertura de cuenta en {{marque}}. Antes de que un asesor la examine, confirme que esta dirección de correo es suya.",
        "Este enlace es válido durante 24 horas.",
        "Si usted no ha hecho ninguna solicitud, ignore este mensaje: no se abrirá ninguna cuenta a su nombre sin esta confirmación.",
        { bouton: "Confirmar mi dirección", href: "{{lien}}" },
        { secours: "Si el botón no funciona, copie este enlace en su navegador:" }
      ),
    },
    compte_ouvert: {
      sujet: "{{marque}} — su cuenta está abierta",
      corpsHtml: corps(
        "Su cuenta está abierta",
        "Hola {{prenom}}:",
        "Su expediente ha sido examinado y aprobado. Su cuenta ya está activa.",
        ["Número de cuenta: {{numeroCompte}}", "IBAN: {{iban}}", "Divisa: {{devise}}"],
        { bouton: "Acceder a mi cuenta", href: ESPACE }
      ),
    },
    virement_execute: {
      sujet: "{{marque}} — transferencia de {{montant}} {{devise}} ejecutada",
      corpsHtml: corps(
        "Su transferencia se ha ejecutado",
        "Hola {{prenom}}:",
        "La siguiente transferencia se ejecutó el {{date}}.",
        [
          "Importe: {{montant}} {{devise}}",
          "Beneficiario: {{beneficiaire}}",
          "Referencia: {{reference}}",
        ],
        "El detalle de la operación puede consultarse en su área de cliente.",
        { bouton: "Ver mis operaciones", href: ESPACE }
      ),
    },
    virement_rejete: {
      sujet: "{{marque}} — transferencia de {{montant}} {{devise}} rechazada",
      corpsHtml: corps(
        "Su transferencia no se ha ejecutado",
        "Hola {{prenom}}:",
        "La siguiente transferencia, solicitada el {{date}}, no se ha podido ejecutar.",
        [
          "Importe: {{montant}} {{devise}}",
          "Beneficiario: {{beneficiaire}}",
          "Referencia: {{reference}}",
        ],
        "Motivo: {{motif}}",
        "No se ha cargado ningún importe en su cuenta. Puede presentar una nueva solicitud desde su área de cliente.",
        { bouton: "Acceder a mi cuenta", href: ESPACE }
      ),
    },
    carte_activee: {
      sujet: "{{marque}} — su tarjeta está activa",
      corpsHtml: corps(
        "Su tarjeta está activa",
        "Hola {{prenom}}:",
        "Su solicitud de tarjeta ha sido aceptada. Su tarjeta {{typeCarte}} terminada en {{derniersChiffres}} está activa.",
        "El número completo y el código de seguridad solo pueden consultarse en su área de cliente. {{marque}} nunca se los pedirá por correo ni por teléfono.",
        { bouton: "Ver mi tarjeta", href: ESPACE }
      ),
    },
    message_conseiller: {
      sujet: "{{marque}} — su asesor le ha escrito",
      corpsHtml: corps(
        "Tiene un mensaje",
        "Hola {{prenom}}:",
        "{{conseiller}} le ha escrito en su mensajería segura de {{marque}}.",
        "El contenido de su correspondencia nunca se reproduce en un correo: solo puede leerse en su área, después de iniciar sesión.",
        { bouton: "Leer mi mensaje", href: ESPACE },
        "{{marque}} nunca le pedirá por correo sus datos de acceso, su código ni el código de seguridad de su tarjeta."
      ),
    },
    securite_alerte: {
      sujet: "{{marque}} — alerta de seguridad en su cuenta",
      corpsHtml: corps(
        "Alerta de seguridad",
        "Hola {{prenom}}:",
        "Se ha registrado un evento de seguridad en su cuenta el {{date}}.",
        ["Evento: {{evenement}}", "Dispositivo: {{appareil}}", "Dirección IP: {{adresseIp}}"],
        "Si ha sido usted, no tiene que hacer nada. En caso contrario, cambie su contraseña de inmediato y contacte con su asesor.",
        { bouton: "Proteger mi cuenta", href: ESPACE }
      ),
    },
  },
  valeurs: {
    "appareil inconnu": "dispositivo desconocido",
    inconnue: "desconocida",
    "bénéficiaire non renseigné": "beneficiario no indicado",
    "à attribuer": "pendiente de asignación",
    virtuelle: "virtual",
    physique: "física",
    "Votre conseiller": "Su asesor",
  },
  evenements: {
    "Code de connexion attribué par un conseiller": "Código de acceso asignado por un asesor",
    "Réinitialisation du mot de passe par un conseiller":
      "Restablecimiento de la contraseña por un asesor",
    "Double authentification désactivée par un conseiller":
      "Doble autenticación desactivada por un asesor",
    "Nouvelle application d'authentification enrôlée":
      "Nueva aplicación de autenticación registrada",
    "Changement du mot de passe": "Cambio de contraseña",
    "Double authentification activée": "Doble autenticación activada",
  },
};

const de: TextesCourriels = {
  modeles: {
    verification_email: {
      sujet: "{{marque}} — bestätigen Sie Ihre E-Mail-Adresse",
      corpsHtml: corps(
        "Bestätigen Sie Ihre E-Mail-Adresse",
        "Guten Tag {{prenom}},",
        "Ihr Antrag auf Kontoeröffnung bei {{marque}} ist bei uns eingegangen. Bevor ein Berater ihn prüft, bestätigen Sie bitte, dass diese E-Mail-Adresse Ihnen gehört.",
        "Dieser Link ist 24 Stunden gültig.",
        "Falls Sie keinen Antrag gestellt haben, ignorieren Sie diese Nachricht: Ohne diese Bestätigung wird kein Konto auf Ihren Namen eröffnet.",
        { bouton: "Adresse bestätigen", href: "{{lien}}" },
        {
          secours:
            "Falls die Schaltfläche nicht funktioniert, kopieren Sie diesen Link in Ihren Browser:",
        }
      ),
    },
    compte_ouvert: {
      sujet: "{{marque}} — Ihr Konto ist eröffnet",
      corpsHtml: corps(
        "Ihr Konto ist eröffnet",
        "Guten Tag {{prenom}},",
        "Ihr Antrag wurde geprüft und genehmigt. Ihr Konto ist jetzt aktiv.",
        ["Kontonummer: {{numeroCompte}}", "IBAN: {{iban}}", "Währung: {{devise}}"],
        { bouton: "Zu meinem Konto", href: ESPACE }
      ),
    },
    virement_execute: {
      sujet: "{{marque}} — Überweisung über {{montant}} {{devise}} ausgeführt",
      corpsHtml: corps(
        "Ihre Überweisung wurde ausgeführt",
        "Guten Tag {{prenom}},",
        "Die folgende Überweisung wurde am {{date}} ausgeführt.",
        [
          "Betrag: {{montant}} {{devise}}",
          "Empfänger: {{beneficiaire}}",
          "Referenz: {{reference}}",
        ],
        "Die Einzelheiten finden Sie in Ihrem Kundenbereich.",
        { bouton: "Meine Umsätze ansehen", href: ESPACE }
      ),
    },
    virement_rejete: {
      sujet: "{{marque}} — Überweisung über {{montant}} {{devise}} abgelehnt",
      corpsHtml: corps(
        "Ihre Überweisung wurde nicht ausgeführt",
        "Guten Tag {{prenom}},",
        "Die folgende, am {{date}} beauftragte Überweisung konnte nicht ausgeführt werden.",
        [
          "Betrag: {{montant}} {{devise}}",
          "Empfänger: {{beneficiaire}}",
          "Referenz: {{reference}}",
        ],
        "Grund: {{motif}}",
        "Ihr Konto wurde nicht belastet. Sie können in Ihrem Kundenbereich einen neuen Auftrag erteilen.",
        { bouton: "Zu meinem Konto", href: ESPACE }
      ),
    },
    carte_activee: {
      sujet: "{{marque}} — Ihre Karte ist aktiv",
      corpsHtml: corps(
        "Ihre Karte ist aktiv",
        "Guten Tag {{prenom}},",
        "Ihr Kartenantrag wurde angenommen. Ihre {{typeCarte}} Karte mit der Endung {{derniersChiffres}} ist aktiv.",
        "Die vollständige Nummer und die Prüfziffer sind nur in Ihrem Kundenbereich einsehbar. {{marque}} wird Sie niemals per E-Mail oder Telefon danach fragen.",
        { bouton: "Meine Karte ansehen", href: ESPACE }
      ),
    },
    message_conseiller: {
      sujet: "{{marque}} — Ihr Berater hat Ihnen geschrieben",
      corpsHtml: corps(
        "Sie haben eine Nachricht",
        "Guten Tag {{prenom}},",
        "{{conseiller}} hat Ihnen in Ihrem sicheren Postfach bei {{marque}} geschrieben.",
        "Der Inhalt Ihrer Korrespondenz wird nie in einer E-Mail wiedergegeben: Er ist nur nach der Anmeldung in Ihrem Kundenbereich lesbar.",
        { bouton: "Nachricht lesen", href: ESPACE },
        "{{marque}} wird Sie niemals per E-Mail nach Ihren Zugangsdaten, Ihrem Code oder der Prüfziffer Ihrer Karte fragen."
      ),
    },
    securite_alerte: {
      sujet: "{{marque}} — Sicherheitshinweis zu Ihrem Konto",
      corpsHtml: corps(
        "Sicherheitshinweis",
        "Guten Tag {{prenom}},",
        "Am {{date}} wurde ein sicherheitsrelevantes Ereignis in Ihrem Konto erfasst.",
        ["Ereignis: {{evenement}}", "Gerät: {{appareil}}", "IP-Adresse: {{adresseIp}}"],
        "Falls Sie das selbst waren, müssen Sie nichts tun. Andernfalls ändern Sie sofort Ihr Passwort und wenden Sie sich an Ihren Berater.",
        { bouton: "Konto absichern", href: ESPACE }
      ),
    },
  },
  valeurs: {
    "appareil inconnu": "unbekanntes Gerät",
    inconnue: "unbekannt",
    "bénéficiaire non renseigné": "Empfänger nicht angegeben",
    "à attribuer": "wird noch vergeben",
    virtuelle: "virtuelle",
    physique: "physische",
    "Votre conseiller": "Ihr Berater",
  },
  evenements: {
    "Code de connexion attribué par un conseiller": "Anmeldecode von einem Berater vergeben",
    "Réinitialisation du mot de passe par un conseiller":
      "Passwort von einem Berater zurückgesetzt",
    "Double authentification désactivée par un conseiller":
      "Zwei-Faktor-Authentifizierung von einem Berater deaktiviert",
    "Nouvelle application d'authentification enrôlée": "Neue Authentifizierungs-App eingerichtet",
    "Changement du mot de passe": "Passwort geändert",
    "Double authentification activée": "Zwei-Faktor-Authentifizierung aktiviert",
  },
};

const ar: TextesCourriels = {
  modeles: {
    verification_email: {
      sujet: "{{marque}} — أكّد عنوان بريدك الإلكتروني",
      corpsHtml: corps(
        "أكّد عنوان بريدك الإلكتروني",
        "مرحباً {{prenom}}،",
        "لقد استلمنا طلبك لفتح حساب لدى {{marque}}. قبل أن يدرسه أحد المستشارين، يرجى تأكيد أن عنوان البريد الإلكتروني هذا يخصك.",
        "هذا الرابط صالح لمدة 24 ساعة.",
        "إذا لم تقدّم أي طلب، فتجاهل هذه الرسالة: لن يُفتح أي حساب باسمك دون هذا التأكيد.",
        { bouton: "تأكيد عنواني", href: "{{lien}}" },
        { secours: "إذا لم يعمل الزر، انسخ هذا الرابط في متصفحك:" }
      ),
    },
    compte_ouvert: {
      sujet: "{{marque}} — تم فتح حسابك",
      corpsHtml: corps(
        "تم فتح حسابك",
        "مرحباً {{prenom}}،",
        "تمت دراسة ملفك والموافقة عليه. أصبح حسابك الآن نشطاً.",
        ["رقم الحساب: {{numeroCompte}}", "IBAN: {{iban}}", "العملة: {{devise}}"],
        { bouton: "الدخول إلى حسابي", href: ESPACE }
      ),
    },
    virement_execute: {
      sujet: "{{marque}} — تم تنفيذ تحويل بقيمة {{montant}} {{devise}}",
      corpsHtml: corps(
        "تم تنفيذ تحويلك",
        "مرحباً {{prenom}}،",
        "تم تنفيذ التحويل التالي بتاريخ {{date}}.",
        ["المبلغ: {{montant}} {{devise}}", "المستفيد: {{beneficiaire}}", "المرجع: {{reference}}"],
        "يمكنك الاطلاع على تفاصيل العملية في مساحة العميل.",
        { bouton: "عرض عملياتي", href: ESPACE }
      ),
    },
    virement_rejete: {
      sujet: "{{marque}} — رُفض تحويل بقيمة {{montant}} {{devise}}",
      corpsHtml: corps(
        "لم يُنفذ تحويلك",
        "مرحباً {{prenom}}،",
        "تعذر تنفيذ التحويل التالي المطلوب بتاريخ {{date}}.",
        ["المبلغ: {{montant}} {{devise}}", "المستفيد: {{beneficiaire}}", "المرجع: {{reference}}"],
        "السبب: {{motif}}",
        "لم يُخصم أي مبلغ من حسابك. يمكنك تقديم طلب جديد من مساحة العميل.",
        { bouton: "الدخول إلى حسابي", href: ESPACE }
      ),
    },
    carte_activee: {
      sujet: "{{marque}} — بطاقتك مفعّلة",
      corpsHtml: corps(
        "بطاقتك مفعّلة",
        "مرحباً {{prenom}}،",
        "تم قبول طلب البطاقة. بطاقتك {{typeCarte}} المنتهية بالأرقام {{derniersChiffres}} مفعّلة.",
        "لا يمكن الاطلاع على الرقم الكامل ورمز الأمان إلا من مساحة العميل. لن يطلبهما منك {{marque}} أبداً عبر البريد الإلكتروني أو الهاتف.",
        { bouton: "عرض بطاقتي", href: ESPACE }
      ),
    },
    message_conseiller: {
      sujet: "{{marque}} — راسلك مستشارك",
      corpsHtml: corps(
        "لديك رسالة",
        "مرحباً {{prenom}}،",
        "كتب إليك {{conseiller}} في بريدك الآمن لدى {{marque}}.",
        "لا يُنقل محتوى مراسلاتك في البريد الإلكتروني أبداً: لا يمكن قراءته إلا من مساحتك بعد تسجيل الدخول.",
        { bouton: "قراءة رسالتي", href: ESPACE },
        "لن يطلب منك {{marque}} أبداً بيانات الدخول أو رمزك أو رمز أمان بطاقتك عبر البريد الإلكتروني."
      ),
    },
    securite_alerte: {
      sujet: "{{marque}} — تنبيه أمني بشأن حسابك",
      corpsHtml: corps(
        "تنبيه أمني",
        "مرحباً {{prenom}}،",
        "سُجل حدث أمني على حسابك بتاريخ {{date}}.",
        ["الحدث: {{evenement}}", "الجهاز: {{appareil}}", "عنوان IP: {{adresseIp}}"],
        "إذا كنت أنت من قام بهذا الإجراء، فلا داعي لأي خطوة. وإلا فغيّر كلمة المرور فوراً واتصل بمستشارك.",
        { bouton: "تأمين حسابي", href: ESPACE }
      ),
    },
  },
  valeurs: {
    "appareil inconnu": "جهاز غير معروف",
    inconnue: "غير معروف",
    "bénéficiaire non renseigné": "مستفيد غير محدد",
    "à attribuer": "سيُمنح لاحقاً",
    virtuelle: "الافتراضية",
    physique: "المادية",
    "Votre conseiller": "مستشارك",
  },
  evenements: {
    "Code de connexion attribué par un conseiller": "رمز دخول منحه أحد المستشارين",
    "Réinitialisation du mot de passe par un conseiller":
      "إعادة تعيين كلمة المرور من قبل أحد المستشارين",
    "Double authentification désactivée par un conseiller":
      "تعطيل المصادقة الثنائية من قبل أحد المستشارين",
    "Nouvelle application d'authentification enrôlée": "تسجيل تطبيق مصادقة جديد",
    "Changement du mot de passe": "تغيير كلمة المرور",
    "Double authentification activée": "تفعيل المصادقة الثنائية",
  },
};

const el: TextesCourriels = {
  modeles: {
    verification_email: {
      sujet: "{{marque}} — επιβεβαιώστε τη διεύθυνση email σας",
      corpsHtml: corps(
        "Επιβεβαιώστε τη διεύθυνση email σας",
        "Γεια σας {{prenom}},",
        "Λάβαμε το αίτημά σας για άνοιγμα λογαριασμού στην {{marque}}. Πριν το εξετάσει ένας σύμβουλος, επιβεβαιώστε ότι αυτή η διεύθυνση email σας ανήκει.",
        "Ο σύνδεσμος ισχύει για 24 ώρες.",
        "Αν δεν κάνατε κανένα αίτημα, αγνοήστε αυτό το μήνυμα: κανένας λογαριασμός δεν θα ανοίξει στο όνομά σας χωρίς αυτή την επιβεβαίωση.",
        { bouton: "Επιβεβαίωση διεύθυνσης", href: "{{lien}}" },
        {
          secours: "Αν το κουμπί δεν λειτουργεί, αντιγράψτε τον σύνδεσμο στο πρόγραμμα περιήγησης:",
        }
      ),
    },
    compte_ouvert: {
      sujet: "{{marque}} — ο λογαριασμός σας άνοιξε",
      corpsHtml: corps(
        "Ο λογαριασμός σας άνοιξε",
        "Γεια σας {{prenom}},",
        "Ο φάκελός σας εξετάστηκε και εγκρίθηκε. Ο λογαριασμός σας είναι πλέον ενεργός.",
        ["Αριθμός λογαριασμού: {{numeroCompte}}", "IBAN: {{iban}}", "Νόμισμα: {{devise}}"],
        { bouton: "Στον λογαριασμό μου", href: ESPACE }
      ),
    },
    virement_execute: {
      sujet: "{{marque}} — εκτελέστηκε μεταφορά {{montant}} {{devise}}",
      corpsHtml: corps(
        "Η μεταφορά σας εκτελέστηκε",
        "Γεια σας {{prenom}},",
        "Η παρακάτω μεταφορά εκτελέστηκε στις {{date}}.",
        ["Ποσό: {{montant}} {{devise}}", "Δικαιούχος: {{beneficiaire}}", "Αναφορά: {{reference}}"],
        "Τα στοιχεία της συναλλαγής είναι διαθέσιμα στον χώρο πελάτη.",
        { bouton: "Οι κινήσεις μου", href: ESPACE }
      ),
    },
    virement_rejete: {
      sujet: "{{marque}} — απορρίφθηκε μεταφορά {{montant}} {{devise}}",
      corpsHtml: corps(
        "Η μεταφορά σας δεν εκτελέστηκε",
        "Γεια σας {{prenom}},",
        "Η παρακάτω μεταφορά, που ζητήθηκε στις {{date}}, δεν ήταν δυνατό να εκτελεστεί.",
        ["Ποσό: {{montant}} {{devise}}", "Δικαιούχος: {{beneficiaire}}", "Αναφορά: {{reference}}"],
        "Αιτία: {{motif}}",
        "Δεν χρεώθηκε κανένα ποσό από τον λογαριασμό σας. Μπορείτε να υποβάλετε νέο αίτημα από τον χώρο πελάτη.",
        { bouton: "Στον λογαριασμό μου", href: ESPACE }
      ),
    },
    carte_activee: {
      sujet: "{{marque}} — η κάρτα σας είναι ενεργή",
      corpsHtml: corps(
        "Η κάρτα σας είναι ενεργή",
        "Γεια σας {{prenom}},",
        "Το αίτημα κάρτας έγινε δεκτό. Η {{typeCarte}} κάρτα σας που λήγει σε {{derniersChiffres}} είναι ενεργή.",
        "Ο πλήρης αριθμός και ο κωδικός ασφαλείας εμφανίζονται μόνο στον χώρο πελάτη. Η {{marque}} δεν θα σας τους ζητήσει ποτέ με email ή τηλέφωνο.",
        { bouton: "Η κάρτα μου", href: ESPACE }
      ),
    },
    message_conseiller: {
      sujet: "{{marque}} — ο σύμβουλός σας σάς έγραψε",
      corpsHtml: corps(
        "Έχετε ένα μήνυμα",
        "Γεια σας {{prenom}},",
        "{{conseiller}} σας έγραψε στα ασφαλή μηνύματα της {{marque}}.",
        "Το περιεχόμενο της αλληλογραφίας σας δεν αναγράφεται ποτέ σε email: διαβάζεται μόνο στον χώρο σας, μετά τη σύνδεση.",
        { bouton: "Ανάγνωση μηνύματος", href: ESPACE },
        "Η {{marque}} δεν θα σας ζητήσει ποτέ με email τα στοιχεία σύνδεσης, τον κωδικό σας ή τον κωδικό ασφαλείας της κάρτας."
      ),
    },
    securite_alerte: {
      sujet: "{{marque}} — ειδοποίηση ασφαλείας για τον λογαριασμό σας",
      corpsHtml: corps(
        "Ειδοποίηση ασφαλείας",
        "Γεια σας {{prenom}},",
        "Στις {{date}} καταγράφηκε ένα συμβάν ασφαλείας στον λογαριασμό σας.",
        ["Συμβάν: {{evenement}}", "Συσκευή: {{appareil}}", "Διεύθυνση IP: {{adresseIp}}"],
        "Αν ήσασταν εσείς, δεν χρειάζεται καμία ενέργεια. Διαφορετικά, αλλάξτε αμέσως τον κωδικό σας και επικοινωνήστε με τον σύμβουλό σας.",
        { bouton: "Ασφάλιση λογαριασμού", href: ESPACE }
      ),
    },
  },
  valeurs: {
    "appareil inconnu": "άγνωστη συσκευή",
    inconnue: "άγνωστη",
    "bénéficiaire non renseigné": "δικαιούχος που δεν δηλώθηκε",
    "à attribuer": "θα αποδοθεί",
    virtuelle: "εικονική",
    physique: "φυσική",
    "Votre conseiller": "Ο σύμβουλός σας",
  },
  evenements: {
    "Code de connexion attribué par un conseiller": "Απόδοση κωδικού σύνδεσης από σύμβουλο",
    "Réinitialisation du mot de passe par un conseiller": "Επαναφορά κωδικού από σύμβουλο",
    "Double authentification désactivée par un conseiller":
      "Απενεργοποίηση ελέγχου δύο παραγόντων από σύμβουλο",
    "Nouvelle application d'authentification enrôlée": "Εγγραφή νέας εφαρμογής ταυτοποίησης",
    "Changement du mot de passe": "Αλλαγή κωδικού",
    "Double authentification activée": "Ενεργοποίηση ελέγχου δύο παραγόντων",
  },
};

export const COURRIELS: Record<Exclude<Langue, "fr">, TextesCourriels> = { en, es, de, ar, el };
