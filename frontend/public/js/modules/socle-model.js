// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Modèle PUR du chip socle des vignettes santé (plan 19/12/2026
 * socle-indicator-build-action, Task 4) — pattern updates-model.js :
 * fonctions top-level, aucun DOM, testé hors navigateur
 * (frontend/tests/socle-model.mjs).
 *
 * socleChipState(app) calcule l'état d'écart entre le socle de l'app
 * (APP_SOCLE_VERSION du .env → champ `socle_version` du payload
 * /apps/health) et le socle du serveur (/code/hubsocle/VERSION → champ
 * `socle_server_version`) :
 *   - 'behind'  : ambré, libellé COMPLET « Socle x → y » (choix maquette A) ;
 *   - 'ok'      : neutre « Socle x » — aligné, app devant (jamais une
 *                 alerte), ou versions non comparables (pré-release…) ;
 *   - 'unknown' : gris « Socle ? » — clé d'app absente (legacy pré-socle)
 *                 ou référence serveur absente (copie socle manquante).
 *
 * La comparaison repose sur la GLOBALE semverGt de updates-model.js
 * (chargé AVANT ce fichier dans index.html — ordre contractuel, miré par
 * le harnais de test) : incomparable → null → état neutre, jamais
 * d'exception (Review Focus 3). Le rendu HTML (couleurs, slot anti-CLS)
 * reste dans apps-health.js : ce module ne décide que de l'état, du
 * libellé et du title.
 */

function socleChipState(app) {
    var a = app || {};
    // Normalisation défensive : champ manquant, null, vide ou blancs → null
    // (aucun écart ne peut être déduit d'une valeur illisible).
    var appV = (typeof a.socle_version === 'string' && a.socle_version.trim())
        ? a.socle_version.trim() : null;
    var serverV = (typeof a.socle_server_version === 'string' && a.socle_server_version.trim())
        ? a.socle_server_version.trim() : null;

    // Référence serveur absente (installations sans la copie socle, Review
    // Focus 2) ou clé d'app absente (legacy pré-socle, Review Focus 1) :
    // aucun écart déductible → « Socle ? ». Le title porte ce qui EST connu.
    if (!appV || !serverV) {
        var unknownTitle = (!appV && !serverV)
            ? 'Version socle inconnue : app sans clé APP_SOCLE_VERSION et référence serveur absente (/code/hubsocle/VERSION).'
            : (!appV
                ? 'Version socle de l\'app inconnue (.env sans APP_SOCLE_VERSION) — référence serveur : ' + serverV + '.'
                : 'L\'app tourne sur le socle ' + appV + ' — référence serveur inconnue (/code/hubsocle/VERSION absent), écart indéterminable.');
        return { state: 'unknown', label: 'Socle ?', title: unknownTitle, serverVersion: serverV };
    }

    // true : serveur devant (app en retard) · false : app ≥ serveur ·
    // null : incomparable (pré-release, suffixe — jamais un ordre déduit).
    var gt = semverGt(serverV, appV);
    if (gt === true) {
        return {
            state: 'behind',
            label: 'Socle ' + appV + ' → ' + serverV,
            title: 'Socle de l\'app (' + appV + ') en retard sur le serveur (' + serverV + ') — « Builder les images » (menu ⋯) aligne le socle.',
            serverVersion: serverV,
        };
    }
    // ok : aligné, app devant le serveur (pas une alerte), ou versions non
    // comparables — neutre, sans exception (Review Focus 3).
    var okTitle = (gt === null)
        ? 'Versions socle non comparables (app ' + appV + ', serveur ' + serverV + ') — état neutre, aucune alerte déduite.'
        : (appV === serverV
            ? 'Socle de l\'app aligné sur le serveur (' + serverV + ').'
            : 'Socle de l\'app (' + appV + ') devant (ou égal à) la référence serveur (' + serverV + ') — rien à faire.');
    return { state: 'ok', label: 'Socle ' + appV, title: okTitle, serverVersion: serverV };
}
