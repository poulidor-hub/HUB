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
 *  - Graphe SVG (plan 2026-12-20 « deps 2 colonnes / arêtes orthogonales ») :
 *    rendu sur DOM captif — un couloir .deps-lane par colonne, nœuds pills
 *    rx=11 sans barre latérale, arêtes orthogonales M…H…Q…V…Q…H (jamais de
 *    Bézier C), dasharray sur cible hors registre, dimming par voisins,
 *    paire self→self exclue du graphe.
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
    depsGraphGeometry: (typeof depsGraphGeometry !== 'undefined') ? depsGraphGeometry : undefined,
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

// ===== Vue 70/30 (graphe élargi) : géométrie du graphe à largeur étalée =====

// depsGraphGeometry(nCols, availW) : quand la colonne graphe offre plus de
// place que la géométrie naturelle, l'écart inter-couloirs absorbe l'excédent
// (pills à taille constante, viewBox rendu 1:1 — pas de zoom viewBox).
// Fallback : availW <= 0 (DOM captif, panneau non mesurable) ou place
// insuffisante → géométrie historique (DEPS_COL_STEP), comportement inchangé.
{
    const nat = t.depsGraphGeometry(3, 0);
    assert.equal(nat.colStep, 250, 'availW=0 (non mesurable) → colStep historique (fallback)');
    assert.equal(nat.graphW, 28 * 2 + 3 * 150 + 2 * (250 - 150), 'availW=0 → graphW naturel (706)');

    assert.equal(t.depsGraphGeometry(3, 500).colStep, 250, 'place insuffisante (< naturel) → colStep historique');

    const spread = t.depsGraphGeometry(3, 900);
    assert.ok(spread.colStep > 250, 'place excédentaire → couloirs étalés');
    assert.equal(spread.graphW, 900, 'le viewBox suit exactement la largeur disponible (rendu 1:1)');
    assert.ok(t.depsGraphGeometry(3, 1200).graphW <= 1200, 'jamais plus large que la place disponible');

    const one = t.depsGraphGeometry(1, 900);
    assert.equal(one.colStep, 250, '1 colonne → pas d étalement (comportement inchangé)');
    assert.equal(one.graphW, 28 * 2 + 150, '1 colonne → graphW naturel');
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

// ===== Graphe SVG (plan 2026-12-20 « deps 2 colonnes / arêtes orthogonales ») =====

// Rechargement n°3 du module avec shim dédié. Pourquoi un eval frais :
// dans un eval indirect, les DÉCLARATIONS DE FONCTION deviennent globales
// (chaque eval écrase les précédentes) tandis que les `let` module-scope
// restent confinées au scope lexical de LEUR eval — réutiliser l'instance
// du 1er eval mélangeait les états (render n°1 lisant depsData n°2 via le
// global). Un eval dédié garantit fonctions globales + état du même eval.
(0, eval)(
    readFileSync(modulePath, 'utf8')
    + `
;globalThis.__depsGraphTest = {
    render: renderDependenciesGraph,
    setState: (data, appsIndex, selected) => {
        depsData = data;
        depsAppsIndex = appsIndex;
        depsSelectedNode = selected;
    },
};`
);
const g = globalThis.__depsGraphTest;

// DOM captif : depsGraphContainer capte le innerHTML du SVG ; le wrapper +
// addEventListener no-op suffisent à depsBindGraphEvents (aucun handler
// n'est déclenché). On remplace le stub document du test SSE ci-dessus.
const depsGraphContainer = { innerHTML: '', addEventListener() {} };
const depsGraphWrapper = { addEventListener() {} };
globalThis.document = {
    getElementById: (id) => {
        if (id === 'depsGraphContainer') return depsGraphContainer;
        if (id === 'depsGraphWrapper') return depsGraphWrapper;
        return null;
    },
    addEventListener() {},
};

// Fixture : 1 fresh, 1 never, 1 stale, 1 cible hors registre, 1 arête
// supplémentaire pour rendre la colonne « mixtes » non vide (3 colonnes
// rendues), et une paire self→self qui ne doit JAMAIS apparaître.
const iso1h = iso(1 / 24);
const graphDeps = [
    { source: 'app-alpha', target: 'svc-alpha', note: '', last_sync_at: iso1h },          // fresh
    { source: 'app-bravo', target: 'svc-bravo', note: '', last_sync_at: null },  // never
    { source: 'app-charlie', target: 'svc-charlie', note: '', last_sync_at: iso12j },   // stale
    { source: 'app-charlie', target: 'inconnu-x', note: '', last_sync_at: iso1h },  // cible hors registre
    { source: 'svc-charlie', target: 'svc-bravo', note: '', last_sync_at: iso1h },      // → svc-charlie mixte (3 colonnes)
    { source: 'self-x', target: 'self-x', note: 'paire dégénérée', last_sync_at: iso1h } // exclue du graphe
];
const graphAppsIndex = {
    'app-alpha': { slug: 'app-alpha', name: "Alpha", is_active: true },
    'svc-alpha': { slug: 'svc-alpha', name: "Svc Alpha", is_active: true },
    'app-bravo': { slug: 'app-bravo', name: "Bravo", is_active: true },
    'svc-bravo': { slug: 'svc-bravo', name: "Svc Bravo", is_active: true },
    'app-charlie': { slug: 'app-charlie', name: "Charlie", is_active: true },
    'svc-charlie': { slug: 'svc-charlie', name: "Svc Charlie", is_active: true }
};
const edgeTagsOf = (svg) => svg.match(/<path\b[^>]*data-deps-edge="\d+"[^>]*>/g) || [];
const nodeTagsOf = (svg) => svg.match(/<g data-deps-node="[^"]+"[^>]*opacity="[^"]+"/g) || [];

// --- Rendu sans sélection ---
g.setState(graphDeps, graphAppsIndex, null);
g.render();
const svg = depsGraphContainer.innerHTML;

// Couloirs : un rect .deps-lane par colonne rendue (3 : appelantes / mixtes / appelés).
const laneCount = (svg.match(/class="deps-lane"/g) || []).length;
assert.equal(laneCount, 3, 'un couloir deps-lane par colonne (3)');
assert.ok(svg.includes('fill="#f6f8fa"'), 'couloirs alternés #f6f8fa');
assert.ok(svg.includes('fill="#fbfcfe"'), 'couloirs alternés #fbfcfe');

// En-têtes uppercase avec compteur de nœuds.
assert.ok(svg.includes('APPS APPELANTES ·3'), 'en-tête uppercase « APPS APPELANTES ·3 »');
assert.ok(svg.includes('APPS MIXTES ·1'), 'en-tête uppercase « APPS MIXTES ·1 »');

// Nœuds pills : rx=11 + bordure #d5d9df (non sélectionné), barre latérale supprimée.
assert.ok(svg.includes('rx="11"'), 'nœud pill rx=11');
assert.ok(svg.includes('stroke="#d5d9df"'), 'bordure non sélectionnée #d5d9df');
assert.ok(!svg.includes('rx="6"'), 'ancien rx=6 disparu');
assert.ok(!svg.includes('rx="2.5"') && !svg.includes('width="5"'), 'barre latérale 5px supprimée');
assert.ok(svg.includes('r="7.5"') && svg.includes('opacity="0.22"'), 'halo de pastille (r=7.5, opacity .22)');

// Arêtes orthogonales : départ M…H, JAMAIS de Bézier C, coins arrondis Q.
const edgeTags = edgeTagsOf(svg);
assert.equal(edgeTags.length, 5, '5 arêtes rendues (self→self exclue)');
for (const tag of edgeTags) {
    const d = tag.match(/ d="([^"]+)"/)[1];
    assert.match(d, /^M\s[\d.\s-]+H/, `départ orthogonal M…H (${d.slice(0, 40)}…)`);
    assert.ok(!d.includes(' C '), 'aucune Bézier C (arête orthogonale)');
    assert.ok(d.includes(' Q '), 'coins arrondis via Q');
}

// Cible hors registre → dasharray sur CETTE arête seulement.
const unknownTag = edgeTags.find(tag => tag.includes('data-deps-edge="3"'));
assert.ok(unknownTag && unknownTag.includes('stroke-dasharray="6 4"'), 'arête vers inconnu-x : stroke-dasharray');
assert.ok(edgeTags.filter(tag => !tag.includes('data-deps-edge="3"'))
    .every(tag => !tag.includes('stroke-dasharray')), 'dasharray réservé à la cible hors registre');

// Paire dégénérée self→self absente du SVG.
assert.ok(!svg.includes('self-x'), 'paire self→self exclue du graphe');

// --- Rendu avec sélection : app-alpha → seuls ses voisins restent pleins ---
g.setState(graphDeps, graphAppsIndex, 'app-alpha');
g.render();
const svgSel = depsGraphContainer.innerHTML;

const neighborSlugs = new Set(['app-alpha', 'svc-alpha']); // svc-alpha = cible de l'unique arête de app-alpha
const nodeTags = nodeTagsOf(svgSel);
assert.equal(nodeTags.length, 7, '7 nœuds rendus');
for (const tag of nodeTags) {
    const slug = tag.match(/data-deps-node="([^"]+)"/)[1];
    const op = parseFloat(tag.match(/opacity="([^"]+)"/)[1]);
    if (neighborSlugs.has(slug)) {
        assert.ok(op > 0.3, `nœud voisin ${slug} mis en avant (opacité ${op})`);
    } else {
        assert.ok(op <= 0.3, `nœud hors voisins ${slug} atténué (opacité ${op})`);
    }
}

const edgeTagsSel = edgeTagsOf(svgSel);
assert.equal(edgeTagsSel.length, 5, '5 arêtes au re-render sélectionné');
for (const tag of edgeTagsSel) {
    const idx = parseInt(tag.match(/data-deps-edge="(\d+)"/)[1], 10);
    const dep = graphDeps[idx];
    const op = parseFloat(tag.match(/opacity="([^"]+)"/)[1]);
    const touches = dep.source === 'app-alpha' || dep.target === 'app-alpha';
    if (touches) assert.ok(op > 0.3, `arête voisine ${dep.source}→${dep.target} > 0.3 (opacité ${op})`);
    else assert.ok(op <= 0.3, `arête ${dep.source}→${dep.target} atténuée ≤ 0.3 (opacité ${op})`);
}

// ===== Pagination du tableau (panneau droit — plan 2026-12-20) =====
// Nouvelle instance du module avec DOM captif dédié au tableau :
// depsTable + depsBadgesBar capturent leur innerHTML.
const tableCode = readFileSync(modulePath, 'utf8') + `
;globalThis.__depsTableTest = {
    setState(deps, apps, opts = {}) {
        depsData = deps; depsAppsIndex = apps;
        depsSearchTerm = opts.term || ''; depsExcludedFields = new Set(opts.excluded || []);
        depsPage = opts.page || 1;
    },
};`;
(0, eval)(tableCode);
const t2 = globalThis.__depsTableTest;

const noClass = { add() {}, remove() {}, toggle() {} };
const depsTableEl = { innerHTML: '', dataset: {}, classList: noClass, addEventListener() {} };
const depsBadgesEl = { innerHTML: '', dataset: {}, classList: noClass, addEventListener() {} };
globalThis.document = {
    getElementById: (id) => {
        if (id === 'depsTable') return depsTableEl;
        if (id === 'depsBadgesBar') return depsBadgesEl;
        if (id === 'depsGraphContainer') return { innerHTML: '', addEventListener() {} };
        if (id === 'depsGraphWrapper') return { addEventListener() {} };
        return null;
    },
    addEventListener() {},
};

// Helpers purs : découpage + fenêtre de numéros
{
    const rows = Array.from({ length: 12 }, (_, i) => ({ source: `s${i + 1}`, target: 't', note: '', last_sync_at: null }));
    const p1 = t2 ? depsPaginate(rows, 1, 10) : undefined;
    assert.ok(typeof depsPaginate === 'function', 'depsPaginate définie');
    assert.equal(p1.pages, 2, '12 lignes / 10 → 2 pages');
    assert.equal(p1.page, 1, 'page demandée 1 → 1');
    assert.equal(p1.slice.length, 10, 'page 1 : 10 lignes');
    const p99 = depsPaginate(rows, 99, 10);
    assert.equal(p99.page, 2, 'page 99 bornée à 2');
    assert.equal(p99.slice.length, 2, 'page 2 : 2 lignes restantes');
    const p0 = depsPaginate(rows, 0, 10);
    assert.equal(p0.page, 1, 'page 0 bornée à 1');
    const pEmpty = depsPaginate([], 5, 10);
    assert.deepEqual([pEmpty.page, pEmpty.pages, pEmpty.slice.length], [1, 1, 0], 'liste vide : page 1/1, 0 ligne');

    assert.deepEqual(depsPageItems(1, 3), [1, 2, 3], '3 pages → tous les numéros');
    assert.deepEqual(depsPageItems(1, 20), [1, 2, '…', 20], '20 pages, page 1 → 1, 2, …, 20');
    assert.deepEqual(depsPageItems(10, 20), [1, '…', 9, 10, 11, '…', 20], '20 pages, page 10 → fenêtre centrée');
    assert.deepEqual(depsPageItems(20, 20), [1, '…', 19, 20], '20 pages, page 20 → fin');
}

// Rendu : fixture 12 dépendances → footer « page 1 / 2 », 10 lignes <tr>
const pagDeps = Array.from({ length: 12 }, (_, i) => ({
    source: `app-${String(i + 1).padStart(2, '0')}`,
    target: 'svc-x',
    note: `note ${i + 1}`,
    declared_at: iso(1),
    last_sync_at: iso(1 / 24)
}));
const pagApps = { 'svc-x': { slug: 'svc-x', name: 'Svc X', is_active: true } };
t2.setState(pagDeps, pagApps, {});
renderDependenciesTable();
{
    const html = depsTableEl.innerHTML;
    assert.ok(/page\s+1\s+\/\s+2/.test(html), 'footer « page 1 / 2 » présent');
    const trs = (html.match(/<tr data-deps-row=/g) || []).length;
    assert.equal(trs, 10, 'page 1 : 10 lignes <tr>');
    assert.ok(html.includes('data-deps-page="2"'), 'bouton page 2 présent');
    assert.ok(html.includes('data-deps-page="1"'), 'bouton page 1 présent');
}

// Navigation : depsGoToPage(2) → 2 lignes, footer page 2 / 2
t2.setState(pagDeps, pagApps, { page: 1 });
depsGoToPage(2);
{
    const html = depsTableEl.innerHTML;
    assert.ok(/page\s+2\s+\/\s+2/.test(html), 'footer « page 2 / 2 » après navigation');
    const trs = (html.match(/<tr data-deps-row=/g) || []).length;
    assert.equal(trs, 2, 'page 2 : 2 lignes');
    assert.ok(html.includes('app-12'), 'les dernières lignes triées sont en page 2');
}

// Reset : aller page 2 puis changer un filtre (badge) → retour page 1
t2.setState(pagDeps, pagApps, { page: 1 });
depsGoToPage(2);
depsToggleBadge('note');
{
    const html = depsTableEl.innerHTML;
    assert.ok(/page\s+1\s+\/\s+2/.test(html), 'changement de filtre (badge) → retour page 1');
}

// Liste courte (≤ taille de page) : aucun footer de pagination
t2.setState(pagDeps.slice(0, 5), pagApps, {});
renderDependenciesTable();
assert.ok(!depsTableEl.innerHTML.includes('data-deps-page='), '5 lignes : pas de pagination');

console.log('OK — test_deps_view (fraîcheur + recherche à badges + temps réel + graphe orthogonal + pagination) : toutes les assertions passent.');
