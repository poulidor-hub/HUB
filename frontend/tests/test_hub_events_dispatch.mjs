#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) du dispatch SSE via le bus
 * HubEvents (Task 1 du plan temps réel — docs/superpowers/plans/2026-12-19-temps-reel-hub.md).
 *
 * Couvert :
 *  A. handleSSEEvent({type:'ping'}) et {type:'connected'} : AUCUN emit métier
 *     sur le bus (keep-alive et handshake restent silencieux).
 *  B. handleSSEEvent({type:'app_health_changed', data:{...}}) :
 *       - HubEvents émet 'sse:app_health_changed' avec le payload (espion sur emit) ;
 *       - l'abonnement est bien enregistré par apps-health.js (espion sur on) ;
 *       - l'ancien corps du case tourne EXACTEMENT UNE fois (pas de double
 *         chemin switch + bus) : helpers stubés + toast de transition + cache
 *         dashboardApps mis à jour.
 *  C. migration : le case est retiré du switch shim —
 *       - désabonné, un dispatch ne produit PLUS AUCUN effet (preuve que le
 *         case a bien quitté le switch : seul le bus portait l'effet) ;
 *       - réabonné, le chemin dispatch seul suffit, effets identiques et
 *         synchrone (hub-events.js garantit l'exécution dans l'ordre).
 *  D. l'émission est systématique : un autre type métier (service_accounts_updated)
 *     est aussi publié sur le bus, pas seulement app_health_changed.
 *  + garde statique : les 15 autres cases du switch sont intactes, aucun autre
 *    case n'a été retiré.
 *
 * Usage : node frontend/tests/test_hub_events_dispatch.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const modulesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'js', 'modules');
const ssePath = join(modulesDir, 'sse.js');
const hubEventsPath = join(modulesDir, 'hub-events.js');
const appsHealthPath = join(modulesDir, 'apps-health.js');

// --- Stubs globaux (normalement fournis par app-state.js, dashboard.js,
// --- admin-apps.js et les modules UI) ---
globalThis.window = globalThis;
globalThis.document = {
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},          // IIFE finale de apps-health.js (menu ⋯)
    documentElement: { clientWidth: 1280 }
};
globalThis.currentPage = 'apps-admin';
// Copie en mémoire des apps (cache loadApps porté par dashboard.js) : le case
// migré doit y répercuter le nouveau health_status.
globalThis.dashboardApps = [{ slug: 'app-x', health_status: 'healthy' }];

// --- Compteurs : helpers appelés par le corps du case app_health_changed ---
const calls = { inTable: [], cardStatus: [], healthCard: [], toasts: [], serviceAccounts: [] };
globalThis.updateAppHealthStatusInTable = (slug, status) => calls.inTable.push([slug, status]);
globalThis.updateAppCardStatus = (slug, dockerStatus, status) => calls.cardStatus.push([slug, dockerStatus, status]);
globalThis.showToast = (title, msg, type) => calls.toasts.push([title, msg, type]);
globalThis.loadServiceAccounts = () => calls.serviceAccounts.push(1);

const exceptions = [];
const dispatch = (type, payload) => {
    try {
        handleSSEEvent({ type, data: payload });
    } catch (e) {
        exceptions.push(`${type}: ${e.message}`);
    }
};

// --- Chargement des modules frontend (scripts à globales, pas des modules ESM) ---
(0, eval)(readFileSync(hubEventsPath, 'utf8'));   // expose window.HubEvents

// Espions sur le bus : posés AVANT le chargement de sse.js et apps-health.js
// pour capturer l'émission et l'abonnement top-level.
const bus = { emitted: [], subscriptions: [] };
const realEmit = globalThis.HubEvents.emit;
const realOn = globalThis.HubEvents.on;
globalThis.HubEvents.emit = function (event, payload) {
    bus.emitted.push({ event, payload });
    return realEmit.call(globalThis.HubEvents, event, payload);
};
globalThis.HubEvents.on = function (event, handler) {
    const off = realOn.call(globalThis.HubEvents, event, handler);
    bus.subscriptions.push({ event, handler, off });
    return off;
};

(0, eval)(
    readFileSync(ssePath, 'utf8')
    // Les `let`/`const` d'un eval indirect restent confinés à son scope
    // lexical : on expose la fonction testée via un shim évalué dans
    // le même scope.
    + `
;globalThis.__sseHubTest = { handleSSEEvent };`
);
const handleSSEEvent = globalThis.__sseHubTest.handleSSEEvent;
assert.equal(typeof handleSSEEvent, 'function', 'handleSSEEvent doit être une fonction après chargement de sse.js');

(0, eval)(readFileSync(appsHealthPath, 'utf8'));  // enregistre l'abonnement (si migré)
// Espion sur le helper santé réel d'apps-health.js : la fonction déclarée dans
// l'eval indirect devient une propriété du global — on la remplace après coup,
// la résolution du nom se faisant à l'appel.
assert.equal(typeof globalThis.updateAppsHealthCard, 'function',
    'updateAppsHealthCard doit être définie par apps-health.js');
globalThis.updateAppsHealthCard = (slug, item) => calls.healthCard.push([slug, item]);

let failures = 0;
const check = (label, fn) => {
    try { fn(); console.log(`  ok — ${label}`); }
    catch (e) { failures++; console.error(`  FAIL — ${label}\n    ${e.message}`); }
};
const resetCounters = () => {
    calls.inTable = []; calls.cardStatus = []; calls.healthCard = []; calls.toasts = []; calls.serviceAccounts = [];
};

// ===== Garde statique : aucun autre case du switch ne doit partir =====

const sseSource = readFileSync(ssePath, 'utf8');
const MUST_KEEP_CASES = [
    'apps_updated', 'service_accounts_updated', 'user_permissions_changed',
    'errors_acknowledged', 'backup_started', 'backup_progress', 'backup_completed',
    'backup_failed', 'force_logout', 'user_message', 'messages_updated',
    'account_requests_updated', 'account_request_notification_admins_updated',
    'settings_updated', 'tags_updated'
];
check('les 15 autres cases du switch shim sont intactes', () => {
    for (const c of MUST_KEEP_CASES) {
        assert.ok(sseSource.includes(`case '${c}':`), `case manquant : ${c}`);
    }
});
check("le case 'app_health_changed' est retiré du switch", () => {
    assert.ok(!sseSource.includes("case 'app_health_changed'"), 'le case doit avoir migré vers HubEvents.on');
});

// ===== A. ping / connected : aucun emit métier =====

dispatch('ping');
dispatch('connected', { user_id: 'u1' });
check('A : ping/connected — aucun emit métier sur le bus', () => {
    assert.deepEqual(exceptions, []);
    assert.deepEqual(bus.emitted, []);
});
check('A : ping/connected — aucun effet santé ni toast', () => {
    assert.deepEqual(calls.inTable, []);
    assert.deepEqual(calls.cardStatus, []);
    assert.deepEqual(calls.healthCard, []);
    assert.deepEqual(calls.toasts, []);
});

// ===== B. app_health_changed : émission bus + handler tourné, une seule fois =====

const payloadB = { slug: 'app-x', name: 'App X', health_status: 'unhealthy', previous_status: 'healthy' };
const emittedBeforeB = bus.emitted.length;
dispatch('app_health_changed', payloadB);

check("B : 'sse:app_health_changed' émis sur le bus avec le payload", () => {
    assert.deepEqual(exceptions, []);
    assert.equal(bus.emitted.length, emittedBeforeB + 1, 'exactement un emit');
    assert.equal(bus.emitted[emittedBeforeB].event, 'sse:app_health_changed');
    assert.deepEqual(bus.emitted[emittedBeforeB].payload, payloadB);
});
check("B : abonnement 'sse:app_health_changed' enregistré par apps-health.js", () => {
    assert.ok(bus.subscriptions.some(s => s.event === 'sse:app_health_changed'),
        "HubEvents.on('sse:app_health_changed', …) absent — case non migré");
});
check('B : ancien corps du case tourné, exactement une fois (pas de double chemin)', () => {
    assert.deepEqual(calls.inTable, [['app-x', 'unhealthy']], 'badge tableau admin (vue apps-admin)');
    assert.deepEqual(calls.cardStatus, [['app-x', null, 'unhealthy']], 'carte dashboard');
    assert.deepEqual(calls.healthCard, [['app-x', payloadB]], 'carte vue Santé');
    assert.equal(calls.toasts.length, 1);
    assert.equal(calls.toasts[0][2], 'warning', 'toast de transition vers unhealthy');
    assert.ok(String(calls.toasts[0][1]).includes('App X'), 'toast nominatif');
});
check('B : cache dashboardApps mis à jour', () => {
    assert.equal(globalThis.dashboardApps[0].health_status, 'unhealthy');
});

// ===== C. migration : le chemin dispatch seul suffit, le shim est retiré =====

const sub = bus.subscriptions.find(s => s.event === 'sse:app_health_changed');
if (!sub) {
    failures++;
    console.error('  FAIL — C impossible : abonnement sse:app_health_changed absent (case non migré).');
} else {
    // Désabonnement : si le case avait survécu dans le switch, l'effet se
    // produirait quand même — c'est précisément ce qu'on interdit ici.
    sub.off();
    resetCounters();
    globalThis.dashboardApps[0].health_status = 'healthy';
    dispatch('app_health_changed', { slug: 'app-x', name: 'App X', health_status: 'healthy', previous_status: 'unhealthy' });
    check('C : shim retiré — sans abonnement, le dispatch ne produit plus aucun effet', () => {
        assert.deepEqual(exceptions, []);
        assert.deepEqual(calls.inTable, []);
        assert.deepEqual(calls.cardStatus, []);
        assert.deepEqual(calls.healthCard, []);
        assert.deepEqual(calls.toasts, []);
        assert.equal(globalThis.dashboardApps[0].health_status, 'healthy', 'cache non touché sans consommateur');
    });

    // Réabonnement (même handler) : un simple dispatch suffit à tout déclencher,
    // de façon synchrone et exactement une fois.
    globalThis.HubEvents.on('sse:app_health_changed', sub.handler);
    const payloadC = { slug: 'app-x', name: 'App X', health_status: 'healthy', previous_status: 'unhealthy' };
    dispatch('app_health_changed', payloadC);
    check('C : dispatch seul suffit — mêmes effets observables, une seule fois', () => {
        assert.deepEqual(calls.inTable, [['app-x', 'healthy']]);
        assert.deepEqual(calls.cardStatus, [['app-x', null, 'healthy']]);
        assert.deepEqual(calls.healthCard, [['app-x', payloadC]]);
        assert.equal(calls.toasts.length, 1);
        assert.equal(calls.toasts[0][2], 'success', 'toast de retour en ligne');
        assert.equal(globalThis.dashboardApps[0].health_status, 'healthy');
    });
}

// ===== D. émission systématique : les autres types métier passent aussi par le bus =====

const emittedBeforeD = bus.emitted.length;
dispatch('service_accounts_updated', { count: 2 });  // page courante ≠ service-accounts : case sans effet
check("D : 'sse:service_accounts_updated' publié sur le bus (émission systématique)", () => {
    assert.deepEqual(exceptions, []);
    assert.equal(bus.emitted.length, emittedBeforeD + 1);
    assert.equal(bus.emitted[emittedBeforeD].event, 'sse:service_accounts_updated');
    assert.deepEqual(bus.emitted[emittedBeforeD].payload, { count: 2 });
});

check('aucune exception sur l\'ensemble du scénario', () => assert.deepEqual(exceptions, []));

if (failures) {
    console.error(`\nÉCHEC — test_hub_events_dispatch : ${failures} assertion(s) en erreur.`);
    process.exit(1);
}
console.log('OK — test_hub_events_dispatch : toutes les assertions passent.');
process.exit(0);
