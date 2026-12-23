<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor) -->

# Branding du Hub — calque client « généré, jamais nos fichiers »

**Décision mainteneur du 23/12/2026 (option A).** Un client peut remplacer le
favicon, le logo et le calque de couleurs du Hub **sans qu'aucun fichier suivi
par git ne soit modifié** : les mises à jour automatiques (`git pull`,
`update hub`) ne sont jamais cassées, et le dépôt ne contient aucune valeur
cliente.

## Principe

- Le client dépose ses assets dans `branding/` (racine du dépôt) — dossier
  **gitignore**, jamais commité.
- `bash scripts/build-branding.sh` copie ces assets dans `frontend/public/`
  (servi tel quel par nginx). Les fichiers générés sont eux aussi gitignorés.
- Sans `branding/` (ou fichier manquant), le générateur redéploie l'identité
  visuelle par défaut : le Hub reste utilisable en toute circonstance.

## Flux client

```bash
# 1. Déposer les assets dans branding/ :
#      branding/tokens.client.css   calque de couleurs (fourni par l'équipe
#                                   HUBCSS — produit par npm run build:client)
#      branding/favicon.svg         favicon (optionnel — sinon favicon Hub)
#      branding/logo.svg            logo (optionnel — aucun défaut)
# 2. Générer le calque :
bash scripts/build-branding.sh
# 3. Reconstruire l'image frontend et redémarrer :
make build && make up-prod
```

## Ce que fait le générateur (idempotent)

| Source (`branding/`) | Déployé (`frontend/public/`) | Absent |
|---|---|---|
| `tokens.client.css` | `css/tokens.client.css` | placeholder minimal `/* calque client — vide */` |
| `favicon.svg` | `branding/favicon.svg` | copie du favicon par défaut (`public/favicon.svg`) |
| `logo.svg` | `branding/logo.svg` | rien (un logo déployé par un run précédent est supprimé) |

## Côté page (`frontend/public/index.html`)

- Le favicon référence `branding/favicon.svg?v=…` (motif `?v=` du cache-busting).
- `css/tokens.client.css?v=…` est chargée **après** `css/tokens.css` (le calque
  client surcharge les tokens `--hub-*` par cascade CSS) et **avant**
  `css/style.css`.

Les URLs `?v=` sont réécrites à chaque release par `sync_version.py` : le
calque suit les bumps sans intervention.

## Garantie « git toujours propre »

`.gitignore` ignore `/branding/`, `/frontend/public/branding/` et
`/frontend/public/css/tokens.client.css`. Un `git status` reste donc propre
avant et après génération ; rien de ce que dépose le client n'entre jamais
dans un commit ou une release. Vérifié par `frontend/tests/test_branding_layer.mjs`
(générateur testé en bac à sable, jamais dans le dépôt).
