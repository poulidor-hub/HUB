#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)
#
# Générateur du calque de branding client — option A « généré, jamais nos
# fichiers » (décision mainteneur du 23/12/2026, cf. docs/BRANDING-HUB.md).
#
# Principe : un client dépose ses assets dans branding/ (à la racine du
# dépôt — dossier GITIGNORÉ, jamais commité) :
#
#     branding/tokens.client.css   calque de couleurs (produit par
#                                  `npm run build:client` du dépôt HUBCSS)
#     branding/favicon.svg         favicon (optionnel — défaut : le nôtre)
#     branding/logo.svg            logo (optionnel — aucun défaut)
#     branding/branding.json       textes de marque (optionnel — clés
#                                  « name » : nom affiché dans la navbar,
#                                  « title » : titre de la page/onglet)
#
# ...puis lance ce script : les fichiers sont copiés dans frontend/public/
# (css/tokens.client.css + branding/favicon.svg|logo.svg), répertoire servi
# tel quel par nginx. AUCUN fichier suivi par git n'est modifié : les mises
# à jour automatiques (`git pull`, `update hub`) ne sont jamais cassées et
# le dépôt ne contient aucune valeur cliente.
#
# Idempotent : relançable sans effet de bord. Sans branding/, le script
# écrit le placeholder minimal et redéploie le favicon par défaut ; un
# logo ou branding.json retiré de branding/ est supprimé du déploiement —
# le Hub tourne alors à l'identité d'origine (visuelle et textuelle).
#
# Usage : bash scripts/build-branding.sh   (depuis n'importe quel répertoire)

set -e

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_DIR="$REPO_ROOT/branding"
PUBLIC_DIR="$REPO_ROOT/frontend/public"
BRANDING_DIR="$PUBLIC_DIR/branding"

mkdir -p "$PUBLIC_DIR/css" "$BRANDING_DIR"

# 1) Calque de couleurs client. index.html le charge APRÈS css/tokens.css :
#    il surcharge les tokens --hub-* par cascade CSS sans jamais toucher
#    nos fichiers vendorisés.
if [ -f "$SRC_DIR/tokens.client.css" ]; then
    cp "$SRC_DIR/tokens.client.css" "$PUBLIC_DIR/css/tokens.client.css"
    echo "branding : tokens.client.css ← branding/ (calque de couleurs client actif)."
else
    printf '/* calque client — vide */\n' > "$PUBLIC_DIR/css/tokens.client.css"
    echo "branding : branding/tokens.client.css absent — placeholder minimal écrit (identité d'origine)."
fi

# 2) Favicon : index.html référence branding/favicon.svg (avec ?v=).
if [ -f "$SRC_DIR/favicon.svg" ]; then
    cp "$SRC_DIR/favicon.svg" "$BRANDING_DIR/favicon.svg"
    echo "branding : favicon.svg ← branding/ (favicon client actif)."
else
    cp "$PUBLIC_DIR/favicon.svg" "$BRANDING_DIR/favicon.svg"
    echo "branding : branding/favicon.svg absent — favicon par défaut du Hub déployé."
fi

# 3) Logo : optionnel, aucun défaut (affiché dans la navbar par
#    frontend/public/js/modules/init.js quand il est déployé).
#    Un logo déployé par un run précédent mais retiré de branding/ depuis
#    est supprimé : l'état de frontend/public/branding/ reflète toujours
#    branding/ (généré, jamais nos fichiers).
if [ -f "$SRC_DIR/logo.svg" ]; then
    cp "$SRC_DIR/logo.svg" "$BRANDING_DIR/logo.svg"
    echo "branding : logo.svg ← branding/ (logo client actif)."
else
    if [ -f "$BRANDING_DIR/logo.svg" ]; then
        rm "$BRANDING_DIR/logo.svg"
        echo "branding : logo.svg absent de branding/ — ancien logo déployé supprimé."
    else
        echo "branding : pas de logo.svg (optionnel) — rien à déployer."
    fi
fi

# 4) Textes de marque : branding.json est un objet JSON optionnel
#    { "name": "...", "title": "..." } — appliqué au boot par
#    frontend/public/js/modules/init.js (fetch silencieux, cf.
#    docs/BRANDING-HUB.md). Même règle « retrait si source disparue »
#    que le logo : frontend/public/branding/ reflète toujours branding/.
if [ -f "$SRC_DIR/branding.json" ]; then
    cp "$SRC_DIR/branding.json" "$BRANDING_DIR/branding.json"
    echo "branding : branding.json ← branding/ (textes client actifs — navbar + titre)."
else
    if [ -f "$BRANDING_DIR/branding.json" ]; then
        rm "$BRANDING_DIR/branding.json"
        echo "branding : branding.json absent de branding/ — copie déployée supprimée (textes d'origine)."
    else
        echo "branding : pas de branding.json (optionnel) — textes par défaut du Hub."
    fi
fi

echo "branding : calque généré dans frontend/public/ (git reste propre — artefacts ignorés)."
