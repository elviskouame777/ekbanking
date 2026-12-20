# Déployer OpenBanking sur Render

Guide complet, à suivre dans l'ordre. Aucune connaissance de Render n'est requise.
À la fin, votre banque en ligne tourne sur une URL publique en `https://`.

**Durée :** environ 20 minutes, dont 5 à 10 minutes d'attente pendant le premier build.

---

## Ce que vous allez créer

Un **seul** service web et **une** base de données. Le backend Fastify sert à la fois
l'API et les trois interfaces (vitrine, espace client, back-office) : il n'y a pas de
« site statique » séparé à déployer sur Render.

| Élément | Nom sur Render | Rôle |
|---|---|---|
| Service web | `ekbanking` | API + vitrine `/` + espace client `/app/` + admin `/admin/` |
| Base Postgres | `ekbanking-db` | Comptes, virements, cartes, journal d'audit |
| Disque persistant | `ekbanking-data` | Logos du site et justificatifs des clients (`/var/data`) |

Tout est déjà décrit dans le fichier **`render.yaml`** à la racine du dépôt : Render le
lit et crée les trois éléments tout seul.

---

## ⚠️ Le point le plus important : le disque persistant

**Sur Render, le disque d'un service est effacé à chaque déploiement et à chaque
redémarrage.** Ce n'est pas un bug, c'est le fonctionnement normal de la plateforme :
le conteneur est reconstruit à neuf à partir du code, et tout ce que l'application y a
écrit entre-temps disparaît.

Concrètement, **sans disque persistant** :

- le **logo** et les **images** que vous téléversez depuis `/admin/site.html` disparaissent ;
- les **justificatifs des clients** (bulletins de salaire, factures, pièces d'identité
  joints aux demandes de virement) **disparaissent définitivement** — les fiches
  resteront en base mais les fichiers seront introuvables ;
- vous ne vous en apercevrez qu'après votre prochain déploiement, quand il sera trop tard.

C'est pour cela que le Blueprint déclare un **disque persistant monté sur `/var/data`**
et pose la variable **`STORAGE_DIR=/var/data`**. Le code (`backend/src/lib/storage.ts`)
lit cette variable et y range `uploads/` et `private-uploads/`.

**Ne supprimez jamais le disque, et ne changez jamais `STORAGE_DIR` sur un service en
production** : les fichiers déjà écrits ne suivraient pas.

Deux conséquences de ce choix, à connaître :

1. **Un service avec disque persistant ne peut pas être répliqué.** Render interdit la
   mise à l'échelle horizontale (plusieurs instances) parce qu'un disque ne peut être
   monté que par une seule machine. Pour encaisser plus de charge, il faut prendre un
   plan avec plus de CPU/RAM (mise à l'échelle *verticale*), pas plus d'instances.
2. **Un disque n'existe pas sur le plan gratuit.** Le service web est donc en plan
   `starter` (payant) dans `render.yaml`.

---

## Coût, et ce que change le plan gratuit

Le fichier `render.yaml` livré demande :

- service web : plan **`starter`** (payant) — obligatoire pour avoir le disque ;
- base Postgres : plan **`free`** — attention, **une base gratuite Render est supprimée
  au bout de 30 jours**. Pour un usage réel, passez la ligne `plan: free` de la section
  `databases:` à `plan: basic-256mb` (ou supérieur) *avant* de créer le Blueprint.

Si vous voulez d'abord **essayer gratuitement**, vous pouvez mettre le service web en
`plan: free`, mais alors :

- **supprimez la section `disk:` du `render.yaml`** (le plan gratuit la refuse) ;
- vous perdez logos et justificatifs à chaque déploiement — acceptable pour une démo,
  jamais pour de vrais clients ;
- **le service s'endort après ~15 minutes sans trafic.** La première visite suivante
  attend le réveil du conteneur : comptez **30 secondes à 1 minute** avant que la page
  s'affiche. C'est normal, ce n'est pas une panne. Les visites suivantes sont rapides.

---

## Étape 1 — Mettre le code sur GitHub

Render déploie depuis un dépôt Git. Le dépôt doit avoir **`render.yaml` à sa racine**,
c'est-à-dire que le dossier `ekbanking/` doit être la racine du dépôt :

```
(racine du dépôt)
  render.yaml
  DEPLOIEMENT-RENDER.md
  README.md
  backend/
  public-site/
  client-app/
  admin-panel/
  shared/
```

Depuis le dossier `ekbanking` :

```bash
git init
git add .
git commit -m "OpenBanking - version initiale"
git branch -M main
git remote add origin https://github.com/VOTRE-COMPTE/ekbanking.git
git push -u origin main
```

> **Dépôt privé, impérativement.** Le code contient la logique de votre banque.
> Render sait déployer un dépôt privé sans problème.

> **Avant de pousser, lancez `git status` et vérifiez qu'il ne liste NI
> `backend/.env`, NI aucun fichier de `private-uploads/` ou `uploads/`.**
> Les trois sont exclus par le `.gitignore` de la racine et celui de `backend/`.
> C'est important : `private-uploads/` contient les justificatifs de vos clients
> (pièces d'identité, bulletins de salaire). Un fichier poussé une seule fois
> reste dans l'historique Git même après suppression. Vos secrets de production
> seront saisis dans l'interface Render, pas dans le dépôt.

---

## Étape 2 — Créer le Blueprint sur Render

1. Créez un compte sur <https://render.com> (connexion via GitHub, c'est le plus simple).
2. Dans le tableau de bord, cliquez **New +** → **Blueprint**.
3. Render vous demande d'autoriser l'accès à vos dépôts GitHub. Autorisez au minimum
   le dépôt `ekbanking`.
4. Sélectionnez le dépôt `ekbanking`, branche `main`.
5. Render lit `render.yaml` et affiche un récapitulatif : **1 service web + 1 base de
   données**. Donnez un nom au groupe de ressources (ex. `ekbanking-prod`).
6. **Sur cet écran récapitulatif, vérifiez que le service web ET la base sont annoncés
   dans la MÊME région** (`Frankfurt (EU Central)` pour les deux). La chaîne de
   connexion injectée par le Blueprint est l'adresse *interne* de la base : elle n'est
   joignable que depuis la même région. Si les deux régions diffèrent, le service ne
   démarrera jamais (échec des migrations, erreur `P1001`). Les deux régions sont
   fixées dans `render.yaml` — si l'écran en montre une autre, ne validez pas.

Si Render affiche « No render.yaml found », c'est que le fichier n'est pas à la racine
du dépôt — reprenez l'étape 1.

---

## Étape 3 — Renseigner les variables demandées

Avant de valider, Render vous demande les valeurs des variables marquées
`sync: false` dans le Blueprint. **Ce sont les seules à saisir à la main :**

| Variable | Quoi mettre |
|---|---|
| `SEED_ADMIN_EMAIL` | Votre adresse e-mail d'administrateur, ex. `admin@votredomaine.com` |
| `SEED_ADMIN_PASSWORD` | Un mot de passe **fort** (16 caractères minimum, généré aléatoirement) |

Notez ce mot de passe : c'est votre unique porte d'entrée dans le back-office au premier
démarrage.

Toutes les autres variables sont posées automatiquement par le Blueprint :

| Variable | Origine | Valeur |
|---|---|---|
| `DATABASE_URL` | base `ekbanking-db` | chaîne de connexion interne, injectée par Render |
| `STORAGE_DIR` | Blueprint | `/var/data` |
| `NODE_ENV` | Blueprint | `production` |
| `PORT` | Blueprint | `10000` |
| `JWT_SECRET` | Render | généré aléatoirement (`generateValue`) |
| `CARD_ENCRYPTION_KEY` | Render | généré aléatoirement (`generateValue`) |
| `SEED_ADMIN_NAME` | Blueprint | vide → `Conseiller <marque>` composé depuis « Site web » |
| `PUBLIC_BASE_URL` | Blueprint | `https://ekbanking.onrender.com` |

> **`SEED_ADMIN_NAME` est le nom que vos CLIENTS liront** au-dessus des réponses de la
> banque dans leur messagerie. Laissée vide, elle vaut « Conseiller » suivi du nom de la
> banque tel qu'il est configuré dans **Site web** — la marque n'est donc figée nulle part.
> ⚠️ Elle n'agit qu'à la **création** du compte : le seed est idempotent et ne renomme
> jamais un administrateur déjà créé. Pour renommer un compte existant, connectez-vous au
> back-office et ouvrez la fiche de session (icône de tête, en haut à droite).

> **`PUBLIC_BASE_URL` sert à fabriquer les liens envoyés aux clients** (aujourd'hui le
> lien de confirmation d'adresse e-mail). Si elle est absente, l'application retombe sur
> `http://localhost:10000` : le lien que vous transmettez au client depuis le back-office
> pointe alors sur la machine du serveur et **ne fonctionne pas**. Si vous branchez un nom
> de domaine (§ « Je veux ajouter un nom de domaine »), **changez cette variable en même
> temps**.

> **Ne régénérez jamais ces deux secrets sur un service en production.**
> Changer `JWT_SECRET` déconnecte immédiatement tous les utilisateurs.
> Changer `CARD_ENCRYPTION_KEY` rend **définitivement illisibles** les numéros de carte
> déjà chiffrés en base : les cartes existantes deviennent inexploitables.

---

## Étape 4 — Vérifier le disque

Le disque est déclaré dans `render.yaml`, Render le crée donc tout seul. Vérifiez-le
après la création :

**Service `ekbanking` → onglet `Disks`** — vous devez voir :

- Nom : `ekbanking-data`
- Mount path : `/var/data`
- Taille : `1 GB`

Si l'onglet est vide, le disque n'a pas été créé (typiquement parce que le service est
en plan gratuit). Créez-le à la main : **Add Disk**, nom `ekbanking-data`, mount path
`/var/data`, taille 1 Go. Le service redémarre.

> 1 Go suffit largement au départ (les justificatifs sont limités à 5 Mo et les images
> à 4 Mo). Le disque peut être **agrandi** plus tard, jamais réduit.

---

## Étape 5 — Lancer le déploiement

Cliquez **Apply** / **Create resources**. Render enchaîne :

1. **Création de la base Postgres** (1 à 2 minutes).
2. **Build** — commande exécutée :
   ```
   cd backend && npm ci --include=dev && npm run build
   ```
   Installation des dépendances, génération du client Prisma, compilation TypeScript
   vers `backend/dist/`. Comptez 3 à 6 minutes la première fois.
3. **Démarrage** — commande exécutée :
   ```
   cd backend && npm run start:prod
   ```
   soit, dans l'ordre :
   - `prisma migrate deploy` → applique les migrations à la base
     (`migrate deploy` et **jamais** `migrate dev`, qui est interactif et refuse de
     tourner en environnement automatisé) ;
   - `node dist/seed.js` → crée l'administrateur initial et les contenus par défaut du
     site. **Ce script est idempotent** : au deuxième démarrage il ne recrée rien, il
     se contente d'écrire « Admin déjà présent » dans les logs ;
   - `node dist/server.js` → démarre le serveur.

Suivez tout ça dans l'onglet **Logs**. Le déploiement est réussi quand vous lisez :

```
5 migrations found in prisma/migrations
Admin créé: votre-email@exemple.com
Server listening at http://0.0.0.0:10000
OpenBanking API sur http://localhost:10000
```

Render bascule alors le service en **Live**.

---

## Étape 6 — Vérifier que tout répond

Votre URL est affichée en haut de la page du service, du type
`https://ekbanking.onrender.com`. Testez ces quatre adresses :

| Adresse | Attendu |
|---|---|
| `https://VOTRE-URL/health` | `{"ok":true}` |
| `https://VOTRE-URL/` | La vitrine OpenBanking |
| `https://VOTRE-URL/app/login.html` | La page de connexion client |
| `https://VOTRE-URL/admin/login.html` | La page de connexion administrateur |

> `https://VOTRE-URL/admin/` **sans** `login.html` renvoie une erreur 404 : c'est normal,
> le back-office n'a pas de page d'index. Utilisez bien `/admin/login.html`.

---

## Étape 7 — Se connecter et sécuriser l'admin

1. Ouvrez `https://VOTRE-URL/admin/login.html`.
2. Connectez-vous avec le `SEED_ADMIN_EMAIL` et le `SEED_ADMIN_PASSWORD` saisis à
   l'étape 3.
3. **Changez immédiatement le mot de passe** depuis le back-office.
4. Retournez ensuite dans Render → service `ekbanking` → **Environment**, et **videz la
   valeur de `SEED_ADMIN_PASSWORD`** (mettez une valeur bidon, ou supprimez la variable
   si le service accepte de redémarrer sans — le seed ne recrée pas un admin qui existe
   déjà). Objectif : ne pas laisser traîner votre mot de passe réel dans l'interface
   Render.

Faites ensuite un tour de `/admin/site.html` pour téléverser votre logo et vos visuels :
ils atterriront sur le disque persistant, donc ils survivront aux déploiements.

---

## Mises à jour suivantes

Render redéploie automatiquement à chaque `git push` sur `main`.

```bash
git status          # rien de private-uploads/, uploads/ ni backend/.env ne doit apparaître
git add .
git commit -m "Description de la modification"
git push
```

Le build et les migrations rejouent tout seuls. Les fichiers du disque et le contenu de
la base ne sont pas touchés.

Pour ajouter une migration, créez-la **en local** (`npm run prisma:migrate`), committez
le dossier généré dans `backend/prisma/migrations/`, puis poussez : `migrate deploy`
l'appliquera au démarrage suivant.

---

## En cas de problème

### « Le déploiement échoue pendant la migration »

Les logs affichent `Error: P3009`, `migration failed to apply`, ou
`Migration ... failed to apply cleanly`.

- **Cause la plus fréquente :** une migration a été appliquée à moitié lors d'un essai
  précédent, la base est dans un état intermédiaire.
- **Sur une base encore vide (aucun vrai client) :** le plus simple est de supprimer la
  base `ekbanking-db` dans Render, d'en recréer une, et de relancer le déploiement.
  Le seed recréera l'admin et les contenus par défaut.
- **Sur une base avec des données réelles :** ne supprimez rien. Connectez-vous à la base
  (onglet `Connect` → `External Connection`) et inspectez la table `_prisma_migrations`
  pour repérer la ligne en échec. Corrigez ou marquez la migration résolue avec
  `prisma migrate resolve --applied <nom_de_la_migration>`.
- **Vérifiez aussi** que `DATABASE_URL` pointe bien sur la base Render (onglet
  Environment) et que le dossier `backend/prisma/migrations/` a bien été poussé sur
  GitHub — il est parfois oublié.

### « Le build échoue : tsc / prisma introuvable »

Symptôme : `sh: 1: tsc: not found` ou `prisma: not found`.

Cause : les `devDependencies` n'ont pas été installées, parce que `NODE_ENV=production`
fait sauter les dépendances de développement à l'installation. C'est pour cette raison
que la commande de build contient `npm ci --include=dev`. Vérifiez dans **Settings →
Build Command** que le `--include=dev` est bien là.

### « Mes logos et les justificatifs ont disparu après un déploiement »

Le disque n'est pas monté, ou `STORAGE_DIR` ne pointe pas dessus.

1. Service → onglet **Disks** : un disque `ekbanking-data` monté sur `/var/data` doit
   exister. Sinon, créez-le (étape 4).
2. Service → onglet **Environment** : `STORAGE_DIR` doit valoir exactement `/var/data`.
   Pas `/var/data/`, pas `var/data`.
3. Redéployez.

Les fichiers déjà perdus le sont définitivement — il n'y a pas de récupération possible.
Les enregistrements en base restent, mais leurs fichiers sont introuvables : demandez
aux clients concernés de renvoyer leurs justificatifs.

### « Le site met une minute à s'afficher, puis fonctionne »

Vous êtes sur le plan gratuit : le service s'est endormi après 15 minutes sans trafic et
la première requête a dû le réveiller. Ce n'est pas une panne. Pour l'éviter, passez le
service en plan `starter` ou supérieur — ce qui est de toute façon nécessaire pour le
disque persistant.

### « Je ne peux pas me connecter au back-office »

- Vérifiez l'URL : `/admin/login.html`, pas `/admin/`.
- Vérifiez dans les logs du premier déploiement la ligne `Admin créé: ...` : elle vous
  donne l'e-mail réellement utilisé.
- Si vous lisez `Admin déjà présent: admin@ekbanking.dev`, c'est que `SEED_ADMIN_EMAIL`
  n'était pas renseigné au premier démarrage et que le compte par défaut de
  développement a été créé. **C'est un risque de sécurité** : ce compte a le mot de
  passe par défaut `ChangeMe123!`. Connectez-vous avec, changez immédiatement le mot de
  passe, puis renommez ou supprimez ce compte.
- Un mot de passe modifié en base l'emporte toujours sur `SEED_ADMIN_PASSWORD` : le seed
  ne réécrit **jamais** le mot de passe d'un admin existant. Si vous l'avez perdu, il
  faut le réinitialiser directement en base.

### « Erreur 500 sur toutes les pages, logs vides »

Le serveur a probablement refusé de démarrer faute de variable obligatoire. Le code
lève `Variable d'environnement manquante: JWT_SECRET` (ou `CARD_ENCRYPTION_KEY`) et
s'arrête. Vérifiez l'onglet **Environment** : ces deux variables doivent exister et être
non vides.

### « Je veux ajouter un nom de domaine »

Service → **Settings** → **Custom Domains** → ajoutez votre domaine et créez chez votre
registrar l'enregistrement DNS que Render vous indique. Le certificat HTTPS est émis
automatiquement.

---

## Récapitulatif des variables d'environnement

| Variable | Qui la fournit | Valeur |
|---|---|---|
| `SEED_ADMIN_EMAIL` | **vous, à la main** | votre e-mail d'administrateur |
| `SEED_ADMIN_PASSWORD` | **vous, à la main** | mot de passe fort, à changer après la 1ʳᵉ connexion |
| `DATABASE_URL` | Render (base de données) | injectée automatiquement |
| `JWT_SECRET` | Render (`generateValue`) | généré, à ne jamais changer ensuite |
| `CARD_ENCRYPTION_KEY` | Render (`generateValue`) | généré, à ne **jamais** changer ensuite |
| `STORAGE_DIR` | `render.yaml` | `/var/data` |
| `NODE_ENV` | `render.yaml` | `production` |
| `PORT` | `render.yaml` | `10000` |
| `SEED_ADMIN_NAME` | `render.yaml` | vide → `Conseiller <marque>` ; ne renomme pas un compte déjà créé |
| `PUBLIC_BASE_URL` | `render.yaml` | `https://ekbanking.onrender.com` — à changer si vous branchez un domaine |

### Envoi d'e-mails (facultatif)

**L'application fonctionne sans serveur d'envoi.** Dans ce cas aucun courrier ne part :
c'est vous qui transmettez au client son lien de confirmation, depuis sa fiche dans le
back-office (bouton **Lien de confirmation**). Les messages affichés au client le disent
clairement — ils ne lui promettent pas un e-mail qui n'arrivera jamais.

Pour activer l'envoi, ajoutez ces variables dans **Service → Environment**, puis
redémarrez le service. Elles ne sont volontairement **pas** dans `render.yaml` : ce sont
des secrets, ils n'ont rien à faire dans le dépôt.

| Variable | Obligatoire | Valeur |
|---|---|---|
| `SMTP_HOST` | oui | serveur d'envoi, ex. `smtp.votrefournisseur.com` |
| `SMTP_FROM` | oui | expéditeur affiché, ex. `OpenBanking <noreply@votredomaine.com>` |
| `SMTP_PORT` | non | `587` par défaut, `465` si `SMTP_SECURE=true` |
| `SMTP_SECURE` | non | `true` pour du TLS implicite (port 465) |
| `SMTP_USER` | non | identifiant — **avec** `SMTP_PASS`, ou aucun des deux |
| `SMTP_PASS` | non | mot de passe — **avec** `SMTP_USER`, ou aucun des deux |

Un e-mail qui ne part pas n'annule jamais l'opération en cours (inscription, changement
d'adresse) : l'échec est écrit dans les logs du service, préfixé `[mailer]`.
