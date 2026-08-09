-- ---------------------------------------------------------------------------
-- Format de carte (virtuelle / physique) et regroupement du courriel envoye
-- quand le conseiller ecrit au client.
--
-- Les deux colonnes portent une VALEUR PAR DEFAUT ou sont NULLABLES : aucune
-- ligne existante n'est reecrite, aucune table n'est reconstruite, et le verrou
-- pris ne depasse pas les metadonnees.
--
-- Aucune ecriture du grand livre n'est touchee ici. Le format d'une carte est
-- une donnee d'identification (ce que le titulaire tient en main), pas une
-- ecriture comptable : Card ne porte aucune relation vers LedgerEntry.
-- ---------------------------------------------------------------------------

-- Format de la carte. DEFAULT 'VIRTUAL' et NON NULLABLE : toutes les cartes
-- deja emises SONT virtuelles -- c'est ce que l'espace client leur annonce
-- aujourd'hui -- le defaut dit donc la verite et ne reetiquette personne.
-- Liste blanche fermee cote applicatif (CARD_FORMATS, routes/admin.ts), sur le
-- modele exact de "tier" : la valeur voyage jusqu'au navigateur ou elle compose
-- un nom de classe CSS, une chaine libre y ouvrirait une injection de classe.
ALTER TABLE "Card" ADD COLUMN IF NOT EXISTS "format" TEXT NOT NULL DEFAULT 'VIRTUAL';

-- Dernier courriel "votre conseiller vous a ecrit" envoye au titulaire.
-- NULLABLE et SANS defaut, volontairement : un fil deja ouvert n'a jamais recu
-- ce courriel, et NULL se lit exactement comme cela -- la prochaine reponse du
-- conseiller en declenche un, sans qu'une date inventee ne fasse taire la
-- premiere notification. Sert uniquement au frein anti-inondation
-- (routes/messages.ts) : le CORPS du message n'y figure pas, c'est un
-- horodatage.
ALTER TABLE "Conversation" ADD COLUMN IF NOT EXISTS "lastClientEmailAt" TIMESTAMP(3);
