/**
 * Langue des documents PDF et des e-mails.
 *
 * La règle est celle du site (shared/i18n.js) : la langue de la banque du client,
 * remplacée par sa préférence quand la banque autorise le choix.
 */
import { prisma } from "./prisma.js";
import { bornerLangue } from "./devises.js";
import type { Langue } from "./formats.js";
import { SINGLETON_ID } from "./siteConfig.js";
import { SELECTION_BANQUE, type BanqueHote } from "./banques.js";

interface Reglage {
  language: string | null;
  languageChoice: boolean;
}

export function langueEffective(
  preference: string | null | undefined,
  banque: Reglage | null,
  principale: Reglage | null
): Langue {
  const deLaBanque = bornerLangue(banque?.language ?? principale?.language);
  const choix = banque ? banque.languageChoice : (principale?.languageChoice ?? true);
  return choix && preference && bornerLangue(preference) === preference
    ? bornerLangue(preference)
    : deLaBanque;
}

export interface Destinataire {
  langue: Langue;
  banque: BanqueHote | null;
}

async function reglagePrincipal(): Promise<Reglage | null> {
  return prisma.siteSetting.findUnique({
    where: { id: SINGLETON_ID },
    select: { language: true, languageChoice: true },
  });
}

/** Ne lève jamais : un courrier part quand même, en français. */
export async function lireDestinataire(email: string): Promise<Destinataire> {
  try {
    const [client, principale] = await Promise.all([
      prisma.user.findFirst({
        where: { email: { equals: email, mode: "insensitive" } },
        select: { preferredLanguage: true, bank: { select: SELECTION_BANQUE } },
      }),
      reglagePrincipal(),
    ]);
    const banque = client?.bank ?? null;
    return { langue: langueEffective(client?.preferredLanguage, banque, principale), banque };
  } catch {
    return { langue: "fr", banque: null };
  }
}

export async function langueDuClient(userId: string): Promise<Langue> {
  const [client, principale] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: {
        preferredLanguage: true,
        bank: { select: { language: true, languageChoice: true } },
      },
    }),
    reglagePrincipal(),
  ]);
  return langueEffective(client?.preferredLanguage, client?.bank ?? null, principale);
}
