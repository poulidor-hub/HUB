#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) des fonctions PURES de la
 * vue « Dépendances inter-apps » (admin-app-dependencies.js).
 *
 * Couvert (plan 2026-12-19-deps-fraicheur-recherche) :
 *  - Task 1 : fraîcheur honnête 4 états (never/fresh/stale/expired — « jamais
 *    signalé » n'est plus rouge), parse UTC des timestamps naïfs (biais ±2 h),
 *    maps couleurs/labels/badges, date « — » sans dernière synchro ;
 *  - Task 2 : recherche à badges « Trouvé dans » (depsMatchFields,
 *    depsFilterRows avec l'invariant d'exclusion multi-champs, depsHighlight
 *    échappé AVANT marquage).
 *
 * Usage : node frontend/tests/test_deps_view.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// --- Chargement du module frontend (script à globales, pas un module ESM) ---
const modulePath = join(
    dirname(fileURLToPath(import.meta.url)),
    '..', 'public', 'js', 'modules', 'admin-app-dependencies.js'
);

// --- Stubs (le module ne touche pas le DOM ni l'API au chargement) ---
// Même sémantique que utils.js : innerHTML échappe & < >
globalThis.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// window.depsRefresh = ... en pied de module : dans le navigateur window EST
// le global ; dans Node on pointe window vers globalThis.
globalThis.window = globalThis;

(0, eval)(
    readFileSync(modulePath, 'utf8')
    // Les `let`/`const` d'un eval indirect restent confinés à son scope
    // lexical : on expose les fonctions testables via un shim évalué dans
    // le même scope (typeof ternaire → rouge propre tant que la fonction
    // n'existe pas).
    + `
;globalThis.__depsViewTest = {
    depsEdgeFreshness,
    depsParseUtc: (typeof depsParseUtc !== 'undefined') ? depsParseUtc : undefined,
    depsFmtDate,
    DEPS_EDGE_COLORS,
    DEPS_FRESH_LABELS: (typeof DEPS_FRESH_LABELS !== 'undefined') ? DEPS_FRESH_LABELS : undefined,
    DEPS_FRESH_BADGE_CLS: (typeof DEPS_FRESH_BADGE_CLS !== 'undefined') ? DEPS_FRESH_BADGE_CLS : undefined,
    depsMatchFields: (typeof depsMatchFields !== 'undefined') ? depsMatchFields : undefined,
    depsFilterRows: (typeof depsFilterRows !== 'undefined') ? depsFilterRows : undefined,
    depsHighlight: (typeof depsHighlight !== 'undefined') ? depsHighlight : undefined,
};`
);
const t = globalThis.__depsViewTest;

// ===== Task 1 : fraîcheur 4 états =====

// Timestamps naïfs (SANS Z) — sérialisés tels quels par le backend Hub.
const iso = days => new Date(Date.now() - days * 86400000).toISOString().replace(/\.\d{3}Z$/, '');
const iso2h = iso(2 / 24);      // ~2 h
const iso12j = iso(12);
const iso66j = iso(66);

assert.equal(t.depsEdgeFreshness({ last_sync_at: null }), 'never', 'jamais signalé → never (gris, PAS rouge)');
assert.equal(t.depsEdgeFreshness({ last_sync_at: iso2h }), 'fresh', '≤ 7 j → fresh (vert)');
assert.equal(t.depsEdgeFreshness({ last_sync_at: iso12j }), 'stale', '7–30 j → stale (orange)');
assert.equal(t.depsEdgeFreshness({ last_sync_at: iso66j }), 'expired', '> 30 j → expired (rouge) — plus jamais never');

// ===== Task 1 : parse UTC (biais ±2 h) =====

assert.equal(t.depsParseUtc('2026-12-19T00:30:00').getUTCHours(), 0, 'timestamp naïf interprété UTC (Z ajouté)');
assert.equal(t.depsParseUtc('2026-12-19T00:30:00Z').getUTCHours(), 0, 'Z présent → inchangé');
assert.equal(t.depsParseUtc('2026-12-19T02:30:00+02:00').getUTCHours(), 0, 'offset explicite respecté');

// ===== Task 1 : maps couleurs / labels / badges =====

assert.equal(Object.keys(t.DEPS_EDGE_COLORS).length, 4, '4 états de couleur');
assert.equal(t.DEPS_EDGE_COLORS.never, '#9aa0ab', 'never → gris neutre');
assert.equal(t.DEPS_EDGE_COLORS.expired, '#dc3545', 'expired garde le rouge d\'alerte');
assert.equal(t.DEPS_EDGE_COLORS.fresh, '#198754', 'fresh vert inchangé');
assert.equal(t.DEPS_EDGE_COLORS.stale, '#fd7e14', 'stale orange inchangé');

assert.equal(t.DEPS_FRESH_LABELS.fresh, 'Récent');
assert.equal(t.DEPS_FRESH_LABELS.stale, 'À resynchroniser');
assert.equal(t.DEPS_FRESH_LABELS.expired, 'Périmé');
assert.equal(t.DEPS_FRESH_LABELS.never, 'Jamais signalé');

assert.equal(t.DEPS_FRESH_BADGE_CLS.fresh, 'bg-success');
assert.equal(t.DEPS_FRESH_BADGE_CLS.stale, 'bg-warning text-dark');
assert.equal(t.DEPS_FRESH_BADGE_CLS.expired, 'bg-danger');
assert.equal(t.DEPS_FRESH_BADGE_CLS.never, 'bg-secondary');

// ===== Task 1 : date formatée via parseUtc =====

assert.equal(t.depsFmtDate(null), '—', 'pas de dernière synchro → tiret');
assert.equal(t.depsFmtDate('pas-une-date'), '—');

console.log('OK — test_deps_view (Task 1 : fraîcheur) : toutes les assertions passent.');
