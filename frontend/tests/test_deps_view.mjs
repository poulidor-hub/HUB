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

// ===== Task 2 : recherche à badges « Trouvé dans » =====

// Index registre de fixture (le module indexe par slug).
const appsIndex = {
    salarie: { slug: 'salarie', name: 'Salariés', category: 'RH' },
    'svc-transfert': { slug: 'svc-transfert', name: 'Transferts', category: 'Outils' },
    'transit-log': { slug: 'transit-log', name: 'Paie', category: 'RH' }
};

// Champs fouillés : slug+nom registre (source) / slug+nom+catégorie (target) /
// note / label de fraîcheur / date humaine.
{
    const depNote = { source: 'transit-log', target: 'svc-transfert', note: 'Transfert des bulletins signés', last_sync_at: iso2h };
    assert.deepEqual(t.depsMatchFields(depNote, 'bulletins', appsIndex), ['note'], 'note fouillée');

    const depSource = { source: 'salarie', target: 'svc-transfert', note: 'Gestion des congés', last_sync_at: iso2h };
    assert.deepEqual(t.depsMatchFields(depSource, 'salariés', appsIndex), ['app_source'],
        'nom registre de la source fouillé (slug sans accent ne matche pas « salariés »)');

    const depCible = { source: 'transit-log', target: 'salarie', note: 'Paie des employés', last_sync_at: iso2h };
    assert.deepEqual(t.depsMatchFields(depCible, 'rh', appsIndex), ['depend_de'],
        'catégorie registre du target fouillée (app_source = slug+nom, PAS catégorie)');

    // Date fixe : reste « périmé » des mois et la date humaine contient « oct. »
    const depVieille = { source: 'ged-parc', target: 'doc-ia', note: 'OCR des pièces justificatives', last_sync_at: '2026-10-14T10:30:00' };
    assert.deepEqual(t.depsMatchFields(depVieille, 'périmé', appsIndex), ['fraicheur'], 'label de fraîcheur fouillé');
    assert.deepEqual(t.depsMatchFields(depVieille, 'oct.', appsIndex), ['derniere_sync'], 'date humaine fouillée');

    assert.deepEqual(t.depsMatchFields(depNote, '', appsIndex), [], 'terme vide → aucun champ');
}

// Invariant d'exclusion : une ligne trouvée par 2 champs reste visible tant
// qu'un champ non exclu la couvre ; elle disparaît quand les 2 sont exclus.
{
    const rows = [
        { source: 'transit-log', target: 'salarie', note: 'Transfert des bulletins', last_sync_at: iso2h }, // ['app_source','note']
        { source: 'ged-parc', target: 'doc-ia', note: 'OCR des pièces', last_sync_at: null }                 // ne matche pas
    ];
    assert.deepEqual(t.depsFilterRows(rows, 'trans', new Set(), appsIndex), [rows[0]], 'non exclue → la ligne matchée reste');
    assert.deepEqual(t.depsFilterRows(rows, 'trans', new Set(['note']), appsIndex), [rows[0]],
        '1 champ sur 2 exclu → la ligne RESTE (invariant multi-champs)');
    assert.deepEqual(t.depsFilterRows(rows, 'trans', new Set(['app_source', 'note']), appsIndex), [],
        'les 2 champs exclus → la ligne PART');
    assert.deepEqual(t.depsFilterRows(rows, 'ged', new Set(), appsIndex), [rows[1]], 'ligne non matchée par « trans » masquée, trouvée par « ged »');
    assert.deepEqual(t.depsFilterRows(rows, '', new Set(), appsIndex), rows, 'terme vide → tout reste');
}

// Surlignage : échappement AVANT marquage, insensible à la casse, XSS-safe.
{
    const hl = t.depsHighlight('<b>note</b> transfert', 'trans');
    assert.ok(!hl.includes('<b>'), 'balise du texte neutralisée (échappé AVANT marquage)');
    assert.ok(hl.includes('&lt;b&gt;note&lt;/b&gt;'), 'texte échappé en entités');
    assert.ok(hl.includes('<mark>trans</mark>fert'), 'occurrence du terme marquée');

    assert.equal(t.depsHighlight('NOTE importante', 'note'), '<mark>NOTE</mark> importante', 'insensible à la casse');
    assert.equal(t.depsHighlight('texte', ''), 'texte', 'terme vide → texte simplement échappé, sans mark');
    assert.equal(t.depsHighlight('<x>texte', ''), '&lt;x&gt;texte', 'terme vide → échappement appliqué quand même');

    const xss = t.depsHighlight('du texte', '<img src=x onerror=alert(1)>');
    assert.ok(!xss.includes('<img'), 'terme XSS neutralisé (échappé avant recherche)');
    assert.ok(!xss.includes('<mark>'), 'aucun mark inventé pour un terme absent');
}

// ===== Task 3 (plan temps réel) : sse:deps_freshness_changed → refetch si vue ouverte =====

// Le bus doit exister AVANT le chargement du module pour que l'abonnement
// top-level s'enregistre — on recharge le module (le 1er chargement, sans
// HubEvents, a dû rester silencieux : garde typeof).
const hubEventsPath = join(dirname(modulePath), 'hub-events.js');
(0, eval)(readFileSync(hubEventsPath, 'utf8'));

// Panneau admin (index.html : DOM persistant, visibilité par d-none) + DOM
// minimal pour le refetch (les renders null-guardent).
let depsPanelOpen = false;
globalThis.document = {
    getElementById: (id) => {
        if (id === 'tabDependencies') {
            return { classList: { contains: (cls) => (cls === 'd-none') ? !depsPanelOpen : false } };
        }
        if (id === 'depsGraphStatus') return depsStatusEl;
        return null;
    },
    addEventListener() {},
};
const depsStatusEl = { innerHTML: '' };
let depsFetches = 0;
globalThis.api = {
    getAppDependencies: async () => { depsFetches++; return { dependencies: [{ source: 'a', target: 'b', last_sync_at: iso2h }] }; },
    getAllApps: async () => [{ slug: 'a' }, { slug: 'b' }],
    token: 'test-token',
};

// Rechargement : HubEvents existe maintenant → abonnement enregistré.
(0, eval)(readFileSync(modulePath, 'utf8'));

{
    depsPanelOpen = true;
    depsStatusEl.innerHTML = '';
    globalThis.HubEvents.emit('sse:deps_freshness_changed', { source_slug: 'a', target_slug: 'b' });
    // Handlers synchrones (hub-events.js) : à la fin de l'emit, le refetch a
    // déjà tourné (async fetch stub résolu par microtask — on attend un tick).
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(depsFetches, 1, 'event deps + vue ouverte → refetch (getAppDependencies)');
    assert.ok(depsStatusEl.innerHTML.includes('dépendance'), 're-render effectué (compteur rafraîchi)');

    depsPanelOpen = false;
    globalThis.HubEvents.emit('sse:deps_freshness_changed', { source_slug: 'x', target_slug: 'y' });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(depsFetches, 1, 'vue fermée → no-op (l\'ouverture refetch déjà — fallback)');
}

console.log('OK — test_deps_view (fraîcheur + recherche à badges + handler temps réel) : toutes les assertions passent.');
