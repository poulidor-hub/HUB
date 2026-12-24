<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor) -->

# Branding du Hub — calque client « généré, jamais nos fichiers »

**Décision mainteneur du 23/12/2026 (option A).** Un client peut remplacer le
favicon, le logo, le calque de couleurs et les textes de marque (nom affiché
dans la navbar, titre de page) du Hub **sans qu'aucun fichier suivi par git
ne soit modifié** : les mises à jour automatiques (`git pull`, `update hub`)
ne sont jamais cassées, et le dépôt ne contient aucune valeur cliente.

## Principe

- Le client dépose ses assets dans `branding/` (racine du dépôt) — dossier
  **gitignore**, jamais commité.
- `bash scripts/build-branding.sh` copie ces assets dans `frontend/public/`
  (servi tel quel par nginx). Les fichiers générés sont eux aussi gitignorés.
- Sans `branding/` (ou fichier manquant), le générateur redéploie l'identité
  visuelle par défaut : le Hub reste utilisable en toute circonstance.
- **Installation fraîche sans générateur** : l'image frontend crée elle-même
  les valeurs par défaut (`frontend/Dockerfile`, en root avant
  `USER nginx`, placeholders identiques à `build-branding.sh` et idempotents)
  : `css/tokens.client.css` (calque vide) et `branding/favicon.svg` (copie du
  favicon du Hub). Un clone déployé sans jamais avoir lancé le générateur
  sert donc l'identité d'origine, avec un favicon fonctionnel.
- **Serving nginx** : `location ^~ /branding/` répond **404 net** pour tout
  fichier absent (`try_files $uri =404`, dans `nginx.conf` ET
  `nginx-ssl.conf`, avant le repli SPA) — le repli SPA qui répondait
  `200 text/html` (index.html) pour un `/branding/*` absent est impossible.
  Cache 7 jours (`max-age=604800, stale-while-revalidate=86400`) comme les
  autres assets statiques à noms fixes versionnés `?v=`, avec les en-têtes de
  sécurité du reste de la conf (snippet factorisé `security-headers.conf`).

## Flux client

```bash
# 1. Déposer les assets dans branding/ :
#      branding/tokens.client.css   calque de couleurs (fourni par l'équipe
#                                   HUBCSS — produit par npm run build:client,
#                                   HUBCSS >= 0.6.1 requis : un calque généré
#                                   par une version antérieure doit être
#                                   régénéré avec l'outil corrigé)
#      branding/favicon.svg         favicon (optionnel — sinon favicon Hub)
#      branding/logo.svg            logo (optionnel — aucun défaut)
#      branding/branding.json       textes de marque (optionnel — cf.
#                                   section « Textes » ci-dessous)
# 2. Générer le calque :
bash scripts/build-branding.sh
# 3. Reconstruire l'image frontend et redémarrer :
make build && make up-prod
```

Les étapes 2-3 ne servent qu'à déployer un branding **client** : sans
`branding/`, l'image fournit déjà les valeurs par défaut (cf. « Principe »)
et le Hub est immédiatement utilisable.

## Ce que fait le générateur (idempotent)

| Source (`branding/`) | Déployé (`frontend/public/`) | Absent |
|---|---|---|
| `tokens.client.css` | `css/tokens.client.css` | placeholder minimal `/* calque client — vide */` |
| `favicon.svg` | `branding/favicon.svg` | copie du favicon par défaut (`public/favicon.svg`) |
| `logo.svg` | `branding/logo.svg` | rien (un logo déployé par un run précédent est supprimé) |
| `branding.json` | `branding/branding.json` | rien (une copie déployée par un run précédent est supprimée — textes d'origine) |

## Textes de marque (`branding/branding.json`)

Fichier **optionnel**, objet JSON à deux clés indépendantes :

| Clé | Effet | Défaut (absent/vide/non textuel) |
|---|---|---|
| `name` | remplace le nom affiché dans la navbar (`#brandName`) | « Hub » (texte statique de `index.html`) |
| `title` | remplace le titre de la page / de l'onglet (`document.title`) | « Hub - Portail d'Applications » |

Application au boot par `frontend/public/js/modules/init.js`
(`applyBrandingTexts()`) : fetch silencieux de `branding/branding.json`
(fire-and-forget au `DOMContentLoaded`, timeout 3 s). Sans fichier déployé
(cas nominal d'un Hub non brandé, 404), en cas d'erreur réseau ou de JSON
invalide : les textes par défaut restent en place — le boot n'est jamais
bloqué et la console ne hurle jamais.

## Logo de la navbar (`branding/logo.svg`)

Optionnel, aucun défaut : sans logo déployé, la navbar affiche l'icône
Bootstrap d'origine (état inchangé). Au boot, `init.js`
(`applyBrandingLogo()`) sonde l'URL de l'`<img id="brandLogo">` du
`index.html` (sondage `new Image()` fire-and-forget, silencieux) :
en succès l'image est affichée avant le nom de marque (hauteur
~1.2rem, `#brandLogo` dans `style.css`) et l'icône masquée ; en échec
(404, cas nominal) rien ne change. Un logo retiré de `branding/`
(générateur relancé) : l'icône par défaut revient au chargement suivant.

Exemple de `branding.json` complet, réunissant l'ensemble du calque client
(les couleurs et images, elles, restent des fichiers séparés) :

```bash
branding/
├── tokens.client.css   # calque de couleurs (fourni par l'équipe HUBCSS)
├── favicon.svg         # favicon client (optionnel)
├── logo.svg            # logo client (optionnel)
└── branding.json       # textes de marque (optionnel)
```

```json
{
  "name": "ACME",
  "title": "ACME - Portail d'Applications"
}
```

Retirer `branding.json` de `branding/` puis relancer le générateur remet
les textes d'origine (la copie déployée est supprimée — même règle
« retrait si source disparue » que le logo).

## Côté page (`frontend/public/index.html`)

- Le favicon référence `branding/favicon.svg?v=…` (motif `?v=` du cache-busting).
- `css/tokens.client.css?v=…` est chargée **après** `css/tokens.css` (le calque
  client surcharge les tokens `--hub-*` par cascade CSS) et **avant**
  `css/style.css`.

Les URLs `?v=` sont réécrites à chaque release par `sync_version.py` : le
calque suit les bumps sans intervention.

## Côté serveur (`frontend/Dockerfile`, `frontend/nginx*.conf`)

- Le `Dockerfile` crée à l'image (idempotent, jamais un écrasement d'un
  artefact client) : `css/tokens.client.css` (placeholder
  `/* calque client — vide */`) et `branding/favicon.svg` (copie du favicon
  du Hub). `branding/logo.svg` et `branding/branding.json` n'ont **pas** de
  valeur par défaut : ils répondent 404 (cas nominal sondé silencieusement
  par `init.js`).
- nginx (`nginx.conf` et `nginx-ssl.conf`) sert `/branding/` en **404 net**
  (`try_files $uri =404`) avec en-têtes de sécurité et cache 7 jours — le
  repli SPA ne peut plus répondre avec `index.html` sur ces chemins. Le
  contrat est couvert par `frontend/tests/test_branding_defaults.mjs`.

## Garantie « git toujours propre »

`.gitignore` ignore `/branding/`, `/frontend/public/branding/` et
`/frontend/public/css/tokens.client.css`. Un `git status` reste donc propre
avant et après génération ; rien de ce que dépose le client n'entre jamais
dans un commit ou une release. Vérifié par `frontend/tests/test_branding_layer.mjs`
et `frontend/tests/test_branding_texts.mjs` (générateur testé en bac à
sable, jamais dans le dépôt).
