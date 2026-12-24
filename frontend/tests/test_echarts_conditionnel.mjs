#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) du chargement à la demande
 * d'echarts.min.js (vue Audit uniquement — branche feat/echarts-conditionnel,
 * 24/12/2026). Contexte : audit vague 1, task-t4-actions-map.md §4 —
 * 333 Ko gzip chargés par tous les visiteurs pour un seul écran ; dépendance
 * fermée 1 tag ↔ 1 module (audit-charts.js) ↔ 1 appelant (audit-page.js) ↔
 * 1 vue, avec trois risques cartographiés :
 *   (a) pas de garde `typeof echarts` ;
 *   (b) audit-page.js référence usageChartsDispose dès le chargement ;
 *   (c) ordre figé du bloc <script> + 7 abonnements HubEvents.on top-level.
 *
 * Couvert :
 *  - index.html (LU EN FORME ASSEMBLÉE) ne contient plus le tag echarts ;
 *    le fichier vendorisé est toujours servi (retrait du TAG, pas du fichier) ;
 *  - invariant perf : aucun autre module ni la page ne mentionne `echarts`
 *    (re-vérification du périmètre B2 : echarts n'a qu'un consommateur) ;
 *  - contrats statiques : loader mémoïsé (promesse + script.async) et garde
 *    `typeof echarts` dans audit-charts.js ; déclenchement dans showPage
 *    ('audit') AVANT loadAuditPageData() ; audit-page.js ne référence plus
 *    usageChartsDispose/usageChartDispose en direct (passe par le garde
 *    disposeAuditCharts — risque b) et attend auditChartsReady() avant
 *    chaque rendu de graphe (3 sites) ;
 *  - comportemental (node:vm, stubs DOM minimaux) : sans echarts, usageChart
 *    retourne null, les renderers et les dispose sont des no-op PROPRES
 *    (aucun ReferenceError — risque a) ; le loader est mémoïsé (deux appels,
 *    UN SEUL <script> injecté) ; après résolution (stub echarts + onload),
 *    usageChart initialise et mémoïse l'instance dans la Map ; en cas
 *    d'échec réseau (onerror), la mémo est relâchée (retry possible).
 *
 * Vérification au navigateur (graphes qui se dessinent à l'ouverture d'Audit)
 * REPORTÉE au pilote à l'intégration (docker interdit dans cette tâche).
 *
 * Usage : node frontend/tests/test_echarts_conditionnel.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url)); // frontend/tests
const publicDir = join(here, '..', 'public');

// index.html est lu en FORME ASSEMBLÉE : le dépôt peut être au squelette
// (fragments @hub:fragment) ou assemblé (tip poussé). Le contrat porte sur
// la page servie, pas sur la forme du fichier.
function readAssembledIndex() {
    const raw = readFileSync(join(publicDir, 'index.html'), 'utf8');
    if (!/@hub:fragment\s/.test(raw)) return raw;
    const r = spawnSync('python3', [join(here, '..', '..', 'scripts', 'build_index.py'),
        '--index', join(publicDir, 'index.html'), 'build'], { encoding: 'buffer' });
    if (r.status !== 0) throw new Error('build_index.py build a échoué : ' + r.stderr);
    return r.stdout.toString('utf8');
}

const indexHtml = readAssembledIndex();
const auditChartsSrc = readFileSync(join(publicDir, 'js/modules/audit-charts.js'), 'utf8');
const auditPageSrc = readFileSync(join(publicDir, 'js/modules/audit-page.js'), 'utf8');
const authNavSrc = readFileSync(join(publicDir, 'js/modules/auth-navigation.js'), 'utf8');

// ===== 1) Le tag echarts est retiré de la page servie, le vendor reste =====

assert.ok(!indexHtml.includes('/vendor/echarts.min.js'),
    'index.html (assemblé) ne doit plus charger echarts.min.js — visiteurs hors Audit : 0 octet téléchargé');
const vendorEcharts = join(publicDir, 'vendor', 'echarts.min.js');
assert.ok(statSync(vendorEcharts).size > 100 * 1024,
    'vendor/echarts.min.js doit rester servi (le TAG est retiré, pas le fichier)');

// ===== 2) Invariant : echarts n'a qu'un consommateur (re-vérif B2 §4) =====

function walk(dir) {
    const out = [];
    for (const name of readdirSync(dir).sort()) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) out.push(...walk(p));
        else out.push(p);
    }
    return out;
}
const jsFiles = walk(join(publicDir, 'js')).filter(p => p.endsWith('.js'));
// « Consommateur » = accès à l'objet global echarts (echarts.init, …) ;
// echarts.min.js (nom de fichier, commentaires) n'est pas un usage. Les
// seules mentions tolérées ailleurs sont la prose du loader (audit-page.js,
// auth-navigation.js) — aucun appel d'API hors audit-charts.js.
const consumers = jsFiles.filter(p => /\becharts\s*\.(?!min)/.test(readFileSync(p, 'utf8')));
assert.deepEqual(consumers.map(p => relative(join(publicDir, 'js'), p)),
    ['modules/audit-charts.js'],
    'echarts ne doit avoir qu\'UN consommateur : modules/audit-charts.js (invariant B2)');
assert.ok(!indexHtml.includes('echarts'),
    'la page assemblée ne doit plus mentionner echarts (tag retiré, partials propres)');

// ===== 3) audit-charts.js : loader mémoïsé + garde typeof echarts =====

assert.ok(/\bfunction ensureAuditEcharts\s*\(/.test(auditChartsSrc),
    'audit-charts.js doit définir le loader ensureAuditEcharts()');
assert.ok(auditChartsSrc.includes('if (_echartsLoaderPromise) return _echartsLoaderPromise;'),
    'le loader doit mémoïser sa promesse (un seul <script> par session)');
assert.ok(auditChartsSrc.includes("script.src = '/vendor/echarts.min.js';"),
    'le loader doit injecter /vendor/echarts.min.js');
assert.ok(auditChartsSrc.includes('script.async = true;'),
    'le script injecté doit être async (aucun blocage du parseur)');
assert.ok(auditChartsSrc.includes('if (typeof echarts === \'undefined\') return null;'),
    'usageChart() doit porter la garde typeof echarts (risque a) — retour null, pas de ReferenceError');
// Les renderers dégradent sur chart null (comportement dégradé propre)
for (const fn of ['renderUserDayTimeline', 'renderUserDayBreakdown', 'renderUsageHeatmap', 'renderAppUsageChart']) {
    const body = auditChartsSrc.match(new RegExp(`function ${fn}\\s*\\([^)]*\\)\\s*\\{`));
    assert.ok(body, `audit-charts.js doit définir ${fn}`);
    const after = auditChartsSrc.slice(body.index);
    assert.ok(/const chart = usageChart\(containerId\);\s*\n\s*if \(!chart\) return;/.test(after),
        `${fn} doit sortir proprement si usageChart() retourne null (echarts absent)`);
}

// ===== 4) audit-page.js : rendus après le loader, dispose tardifs (risque b) =====

assert.ok(/\bfunction auditChartsReady\s*\(/.test(auditPageSrc),
    'audit-page.js doit définir auditChartsReady() (attente du loader)');
assert.ok(/\bfunction disposeAuditCharts\s*\(/.test(auditPageSrc),
    'audit-page.js doit définir disposeAuditCharts() (garde typeof)');
assert.ok(auditPageSrc.includes("typeof usageChartsDispose === 'function'"),
    'le dispose doit être gardé par typeof (aucune référence à un symbole absent au chargement)');
const directDispose = auditPageSrc.match(/\busageChart(s)?Dispose\(/g) || [];
assert.equal(directDispose.length, 1,
    'usageChartsDispose ne doit être appelé qu\'une fois : DANS le garde disposeAuditCharts (risque b)');
assert.ok((auditPageSrc.match(/auditChartsReady\(\)/g) || []).length >= 4,
    'chaque site de rendu doit attendre auditChartsReady() (heatmap, détail app, timeline+breakdown)');
assert.ok((auditPageSrc.match(/disposeAuditCharts\(/g) || []).length >= 6,
    'les dispose (anti-fuite onglets + état vide) doivent passer par le garde');

// ===== 5) Routeur : le loader déclenché à l'entrée sur Audit, PROMESSE PROTÉGÉE =====

// Le hook doit déclencher ensureAuditEcharts() en fire-and-forget AVEC
// .catch : un échec réseau du <script> ne doit jamais devenir une promesse
// rejetée non gérée (anomalie d'audit vague 2 — les trois autres appels
// passent par auditChartsReady(), déjà protégée).
const hookMatch = authNavSrc.match(
    /if \(typeof ensureAuditEcharts === 'function'\) \{\s*\n\s*ensureAuditEcharts\(\)\.catch\(\s*\(\) => \{\s*\}\s*\);\s*\n\s*\}/
);
assert.ok(hookMatch,
    "showPage doit déclencher ensureAuditEcharts() AVEC .catch(() => {}) (promesse jamais non gérée)");
const hookPos = hookMatch.index;
const caseAudit = authNavSrc.indexOf("case 'audit':");
const loadCall = authNavSrc.indexOf('loadAuditPageData();');
assert.ok(caseAudit !== -1 && loadCall !== -1 && caseAudit < hookPos && hookPos < loadCall,
    'le déclenchement doit être dans case \'audit\', AVANT loadAuditPageData() (téléchargement en parallèle des API)');

// 5b) Comportemental (node:vm) : showPage('audit') avec un loader qui
// rejette (échec réseau simulé) → AUCUNE promesse rejetée non gérée.
{
    const navCtx = {
        document: {
            querySelectorAll: () => [],
            getElementById: () => ({
                classList: { add() {}, remove() {}, contains: () => false },
                style: {}, textContent: '', innerHTML: '',
            }),
        },
        window: {},
        bootstrap: {},
        showToast: () => {},
        currentUser: { is_admin: true },
        currentPage: null,
        allProfiles: [],
        stopConnectivityRefresh: () => {},
        loadAuditPageData: () => {},
        loadUsersPageData: () => {},
        loadProfilesTab: () => {},
        loadPendingRequestsCount: () => {},
        loadAppsHealth: () => {},
        ensureAuditEcharts: () => Promise.reject(new Error('réseau mort — hook non protégé')),
    };
    vm.createContext(navCtx);
    vm.runInContext(authNavSrc, navCtx, { filename: 'auth-navigation.js' });
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason instanceof Error ? reason.message : String(reason));
    process.on('unhandledRejection', onUnhandled);
    try {
        vm.runInContext("showPage('audit')", navCtx, { filename: 'auth-navigation.js:showPage' });
        await new Promise(r => setImmediate(r));
        await new Promise(r => setImmediate(r));
        assert.equal(unhandled.length, 0,
            'un échec du loader depuis showPage ne doit produire AUCUNE promesse rejetée non gérée (.catch requis)');
    } finally {
        process.off('unhandledRejection', onUnhandled);
    }
}

// ===== 6) Comportemental (node:vm) : dégradé propre, mémoïsation, reprise =====

/** Contexte vm minimal pour audit-charts.js (stubs DOM, sans echarts). */
function makeContext() {
    const els = {
        c1: { innerHTML: '', clientHeight: 200, style: {} },
    };
    const ctx = {
        window: { addEventListener() { /* resize : non déclenché ici */ } },
        document: {
            createdScripts: [],
            createElement(tag) {
                const s = { tag, src: null, async: false, onload: null, onerror: null };
                this.createdScripts.push(s);
                return s;
            },
            head: { children: [], appendChild(el) { this.children.push(el); } },
            getElementById: (id) => els[id] || null,
            documentElement: {},
        },
        getComputedStyle: () => ({ getPropertyValue: () => '' }),
        inits: [],
    };
    return { ctx, els };
}

function loadModule(ctx) {
    vm.createContext(ctx);
    vm.runInContext(auditChartsSrc, ctx, { filename: 'audit-charts.js' });
}

// 6a) Sans echarts : tout est no-op propre (risque a) — aucun ReferenceError
{
    const { ctx } = makeContext();
    loadModule(ctx);
    assert.equal(vm.runInContext('usageChart("c1")', ctx), null,
        'usageChart() doit retourner null sans echarts');
    // Les renderers et dispose s'exécutent sans lever (runInContext propage les exceptions)
    vm.runInContext('renderUsageHeatmap("c1", { days: [] })', ctx);
    vm.runInContext('renderUserDayTimeline("c1", { date: "2026-12-24", totals: [], segments: [] })', ctx);
    vm.runInContext('renderUserDayBreakdown("c1", { totals: [] })', ctx);
    vm.runInContext('renderAppUsageChart("c1", { color: "#000" })', ctx);
    vm.runInContext('usageChartsDispose(["c1", "absent"])', ctx);
    assert.equal(ctx.document.createdScripts.length, 0,
        'les helpers dégradés ne doivent pas injecter de <script>');
}

// 6b) Loader mémoïsé : deux appels → UN SEUL <script> ; onload → echarts prêt
{
    const { ctx, els } = makeContext();
    loadModule(ctx);
    const p1 = vm.runInContext('ensureAuditEcharts()', ctx);
    const p2 = vm.runInContext('ensureAuditEcharts()', ctx);
    assert.equal(p1, p2, 'la promesse du loader doit être mémoïsée (même objet)');
    assert.equal(ctx.document.createdScripts.length, 1,
        'un seul <script> doit être injecté malgré les appels concurrents');
    const script = ctx.document.createdScripts[0];
    assert.equal(script.src, '/vendor/echarts.min.js');
    assert.equal(script.async, true);
    assert.equal(ctx.document.head.children.length, 1, 'le script doit être ajouté au head');

    // Pendant le chargement : les rendus restent dégradés (pas de crash)
    vm.runInContext('renderUsageHeatmap("c1", { days: [] })', ctx);

    // Simulation : la bibliothèque arrive, le script se charge
    ctx.echarts = { init: (el) => { ctx.inits.push(el); return { setOption() {}, resize() {}, dispose() {} }; } };
    script.onload();
    await p1;
    await p2;

    // 6c) Après résolution : usageChart initialise via echarts.init, et la
    // Map mémoïse l'instance (2e appel → même objet, un seul init)
    const inst1 = vm.runInContext('usageChart("c1")', ctx);
    const inst2 = vm.runInContext('usageChart("c1")', ctx);
    assert.equal(ctx.inits.length, 1, 'echarts.init doit être appelé une seule fois par conteneur');
    assert.equal(inst1, inst2, 'l\'instance doit être mémoïsée dans la Map');
    assert.equal(els.c1.innerHTML, '', 'l\'état vide (.usage-empty) doit être purgé à l\'init');
    // Un nouvel ensureAuditEcharts ne réinjecte pas de script (echarts présent)
    await vm.runInContext('ensureAuditEcharts()', ctx);
    assert.equal(ctx.document.createdScripts.length, 1,
        'echarts présent : aucun <script> supplémentaire');
}

// 6d) Échec réseau (onerror) : la promesse rejette et la mémo est relâchée
{
    const { ctx } = makeContext();
    loadModule(ctx);
    const p = vm.runInContext('ensureAuditEcharts()', ctx);
    const script = ctx.document.createdScripts[0];
    script.onerror();
    await assert.rejects(p, /echarts/,
        'l\'échec du chargement doit rejeter la promesse du loader');
    const pRetry = vm.runInContext('ensureAuditEcharts()', ctx);
    assert.notEqual(pRetry, p, 'après un échec, un nouvel appel doit retenter (mémo relâchée)');
    assert.equal(ctx.document.createdScripts.length, 2,
        'le retry doit réinjecter un <script>');
}

console.log('test_echarts_conditionnel : OK — tag retiré, invariant 1 consommateur,');
console.log('garde typeof + loader mémoïsé + dispose tardifs, comportement vm vert.');
