/**
 * EKBANKING — EPC QR (Pack 11).
 *
 * Génère la chaîne au format « EPC QR » (ou « SEPA QR », ou « GiroCode »),
 * standard européen EBA pour qu'une banque puisse pré-remplir un virement
 * SEPA en scannant un code 2D. Supporté par toutes les grandes banques
 * européennes et par la plupart des apps de wallet.
 *
 * Format (lignes séparées par \n, encodage UTF-8) :
 *   BCD                                       — magic, fixe
 *   002                                       — version
 *   1                                         — character set (1 = UTF-8)
 *   SCT                                       — identifiant de code (SEPA Credit Transfer)
 *   <BIC>                                     — BIC (optionnel en v2)
 *   <Nom du bénéficiaire>                     — max 70 caractères
 *   <IBAN>
 *   <EUR12.34>                                — montant (EUR + 0.01-999999999.99)
 *   <Purpose>                                 — code (optionnel)
 *   <Référence>                               — remittance structurée (max 25)
 *   <Communication libre>                     — remittance libre (max 140)
 *   <Informations complémentaires>           — optionnel
 *
 * Les champs vides SONT OBLIGATOIRES (ligne vide) pour que le parseur
 * côté banque réceptrice compte les positions.
 */

export type EpcQrInput = {
  /** Nom à inscrire comme bénéficiaire. Si absent, « Titulaire ». */
  nomBeneficiaire: string;
  /** IBAN bénéficiaire. OBLIGATOIRE. Sans espaces. */
  iban: string;
  /** BIC (optionnel). Si absent, chaîne vide — accepté par la v2. */
  bic?: string | null;
  /** Montant EUR (nombre décimal, 2 décimales). 0 ou null = vide. */
  montantEuros?: number | null;
  /** Communication libre. Max 140 caractères. */
  motif?: string | null;
};

/**
 * Formate la chaîne EPC QR. À passer ensuite à qrcode.toString()/toSvg().
 *
 * Note : on N'INCLUT PAS la devise ni le pays — EPC QR est SEPA-only et
 * donc euros-only. Les comptes XOF (banque UEMOA) n'ont pas d'EPC QR
 * standard : on produit alors un format non-standard « EK » documenté
 * dans le code qui permet quand même le scan interne, en attendant que
 * la BCEAO publie un standard équivalent.
 */
export function formaterEpcQr(input: EpcQrInput, deviseCompte: string): string {
  if (deviseCompte === "EUR") {
    const lignes = [
      "BCD",
      "002",
      "1",
      "SCT",
      (input.bic ?? "").trim().toUpperCase(),
      limiter(input.nomBeneficiaire, 70),
      input.iban.replace(/\s+/g, "").toUpperCase(),
      input.montantEuros && input.montantEuros > 0
        ? "EUR" + input.montantEuros.toFixed(2)
        : "",
      "",
      "",
      limiter(input.motif ?? "", 140),
    ];
    return lignes.join("\n");
  }
  /* Format interne EKBANKING pour les devises non-euro.
     Marqué par un préfixe « EKBANK-RIB » pour que le scanneur du PACK
     11 côté client puisse l'interpréter. Ne pas remplacer par un EPC
     QR avec devise forcée EUR : un titulaire européen qui scannerait
     verrait sa banque proposer un virement en EUR vers un compte XOF. */
  const lignes = [
    "EKBANK-RIB",
    "v1",
    deviseCompte,
    limiter(input.nomBeneficiaire, 70),
    input.iban.replace(/\s+/g, "").toUpperCase(),
    input.montantEuros && input.montantEuros > 0
      ? input.montantEuros.toFixed(2)
      : "",
    limiter(input.motif ?? "", 140),
  ];
  return lignes.join("\n");
}

function limiter(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max);
}

/** Génère un code de parrainage unique.
 *
 *  8 caractères, alphabet restreint : chiffres 2-9 (évite 0/1), consonnes
 *  B-Z sauf voyelles et sauf I/O/L (ambiguïté visuelle). Résultat : 28
 *  caractères possibles, ≈ 377 milliards de combinaisons sur 8 caractères.
 *  Cette entropie suffit largement : on ne génère que quelques milliers
 *  de codes maximum dans la vie de la banque. */
export function genererCodeParrainage(): string {
  const alphabet = "23456789BCDFGHJKMNPQRSTVWXYZ";
  let code = "";
  for (let i = 0; i < 8; i++) {
    const n = Math.floor(Math.random() * alphabet.length);
    code += alphabet[n];
  }
  return code;
}
