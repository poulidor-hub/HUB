#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) des handlers temps réel des 5
 * événements métier (Task 3 du plan temps réel Hub —
 * docs/superpowers/plans/2026-12-19-temps-reel-hub.md).
 *
 * Couvert :
 *  A. Les 5 modules porteurs s'abonnent via HubEvents.on('sse:<type>', fn) :
 *     routing_updated (admin-routing.js), deps_freshness_changed
 *     (admin-app-dependencies.js), app_groups_updated (dashboard.js),
 *     manifest_scan_updated (admin-apps-github.js), vpn_changed
 *     (admin-vpn.js).
 *  B. Garde statique polls : admin-routing 5 s SUPPRIMÉ, admin-apps-github
 *     scan 2 s SUPPRIMÉ, admin-vpn 10 s CONSERVÉ (métriques), admin-hub ne
 *     référence plus le polling routing.
 *  C. Garde statique fallback Review Focus 1 : chaque consommateur garde un
 *     refetch à l'ouverture (admin-hub.js : loadRoutingAdmin /
 *     loadDependenciesGraph(true) / loadGithubApps / loaders vpn).
 *  D. Émission simulée → handler → refetch (fetch stub) :
 *     - routing : 2 events rapprochés → UN SEUL refetch (debounce), vue
 *       fermée → aucun fetch ;
 *     - deps : vue ouverte → refetch forcé du graphe, vue fermée → no-op ;
 *     - groups : refetch listes + refreshGroupBadges, débouncé 800 ms ;
 *     - manifest : event → refetch du statut de scan ;
 *     - vpn : event → refetch status + peers, vue fermée → no-op.
 *  E. workshop_op_changed (Task 4) : abonnement du module workshop-ui,
 *     poll 2 s×20 min SUPPRIMÉ, secours 30 s armé SEULEMENT tant qu'une
 *     opération est connue active (créé à started/openWorkshopModal, arrêté
 *     au verdict/à la fermeture), rattrapage d'un done manqué par le
 *     secours, refetch final + loadAppsHealth au verdict.
 *
 * Usage : node frontend/tests/test_realtime_handlers.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const modulesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'js', 'modules');
const src = (name) => readFileSync(join(modulesDir, name), 'utf8');

// --- Panneaux admin (index.html : DOM persistant, visibilité par d-none) ---
const panels = {};
const setPanelOpen = (id, open) => {
    panels[id] = { classList: { contains: (cls) => (cls === 'd-none') ? !open : false } };
};
for (const id of ['tabRouting', 'tabDependencies', 'tabAppGroups', 'tabGithubApps', 'vpnPanel']) {
    setPanelOpen(id, false);
}

// --- Stub élément (innerHTML/textContent recordés pour les asserts render) ---
const lastHtml = {};
const elementStub = (id) => ({
    id,
    innerHTML: '',
    textContent: '',
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    getAttribute() { return null; },
    addEventListener() {},
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
});

// --- Modale workshop (Task 4) : _showModal pose appsHealthModal dans le DOM ---
let modalOpen = false;
const lastModalBody = { html: '' };
const modalStub = {
    querySelector: (sel) => (sel === '.modal-body')
        ? {
            set innerHTML(v) { lastModalBody.html = v; },
            get innerHTML() { return lastModalBody.html; },
        }
        : null,
    remove: () => { modalOpen = false; },
};

// --- setInterval/clearInterval enregistrés (handles factices, jamais tirés) :
// le harnais asserte QUE le secours 30 s est créé/arrêté aux bons moments et
// invoque son callback à la main (tickFallback) pour simuler un passage. ---
const timers = { seq: 0, created: [], cleared: [] };
const activeFallbacks = () => timers.created.filter(
    (t) => t.ms === 30000 && !timers.cleared.includes(t.id));
const tickFallback = () => { const t = activeFallbacks()[0]; if (t) t.fn(); };
globalThis.setInterval = (fn, ms) => {
    const id = ++timers.seq;
    timers.created.push({ id, ms, fn });
    return id;
};
globalThis.clearInterval = (id) => { timers.cleared.push(id); };

globalThis.window = globalThis;
globalThis.document = {
    getElementById: (id) => {
        if (id === 'appsHealthModal') return modalOpen ? modalStub : null;
        if (panels[id]) return panels[id];
        // Éléments « contenu » : stubs génériques (les renders null-guardent,
        // on les laisse exister pour que le refetch aille au bout).
        if (['routingContent', 'depsGraphStatus', 'appsGrid', 'githubAppsGrid', 'modeIndicatorBar'].includes(id)) {
            return elementStub(id);
        }
        return null;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => elementStub('created'),
    body: { appendChild() {}, removeChild() {} },
    addEventListener() {},
    documentElement: { clientWidth: 1280 },
};
globalThis.localStorage = { getItem: () => null, setItem() {} };
globalThis.currentPage = 'dashboard';
globalThis.dashboardApps = [];
globalThis.escapeHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// --- Fetch stub : un seul point de comptage par API consommée ---
const calls = { routing: 0, manifestStatus: 0, apps: 0, deps: 0, allApps: 0, vpn: [], wsStatus: 0, appsHealth: 0 };
globalThis.api = {
    token: 'test-token',
    getRoutingState: async () => { calls.routing++; return {}; },
    getManifestScanStatus: async () => { calls.manifestStatus++; return { running: true, total: 3, done: 1, errors: 0 }; },
    getApps: async () => { calls.apps++; return []; },
    getAppDependencies: async () => { calls.deps++; return { dependencies: [] }; },
    getAllApps: async () => { calls.allApps++; return []; },
    request: async (path) => { calls.vpn.push(path); return {}; },
    getWorkshopStatus: async () => { calls.wsStatus++; return { current: null }; },
};

// --- Effets dashboard stubbés APRÈS chargement (déclarations du module) ---
const dashEffects = { filter: 0, badges: 0 };

// --- Bandeau AppHealthActivity + toasts stubbés (workshop-ui.js les utilise
// via window.AppHealthActivity avec garde typeof, cf. apps-health.js) ---
const banner = { set: [], cleared: [] };
const toasts = [];
globalThis.window.AppHealthActivity = {
    set: (slug, act) => banner.set.push({ slug, act }),
    clear: (slug) => banner.cleared.push(slug),
    get: (slug) => banner.set.some((b) => b.slug === slug) ? {} : null,
};
globalThis.showToast = (title, msg, kind) => toasts.push({ title, msg, kind });

// --- Chargement du bus réel + espion sur on() ---
(0, eval)(src('hub-events.js'));
const bus = { subscriptions: [] };
const realOn = globalThis.HubEvents.on;
globalThis.HubEvents.on = function (event, handler) {
    const off = realOn.call(globalThis.HubEvents, event, handler);
    bus.subscriptions.push({ event, handler, off });
    return off;
};

// --- Chargement des 5 modules porteurs (scripts à globales) ---
(0, eval)(src('admin-routing.js'));
(0, eval)(src('admin-app-dependencies.js'));
(0, eval)(src('dashboard.js'));
globalThis.filterDashboardApps = () => { dashEffects.filter++; };
globalThis.updateModeIndicator = () => {};
globalThis.refreshGroupBadges = () => { dashEffects.badges++; };
(0, eval)(src('admin-apps-github.js'));
(0, eval)(src('admin-vpn.js'));
globalThis.renderVpnKpi = () => {};
globalThis.renderPeersGrouped = () => {};
// workshop-ui.js en dernier (ordre index.html : apps-health puis workshop-ui).
// Stubs modale posés juste avant (showToast/AppHealthActivity au-dessus).
globalThis.loadAppsHealth = () => { calls.appsHealth++; };
globalThis._showModal = (title, bodyHtml) => { modalOpen = true; return modalStub; };
(0, eval)(src('workshop-ui.js'));

let failures = 0;
const check = (label, fn) => {
    try { fn(); console.log(`  ok — ${label}`); }
    catch (e) { failures++; console.error(`  FAIL — ${label}\n    ${e.message}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exceptions = [];
const emit = (type, payload) => {
    try { globalThis.HubEvents.emit('sse:' + type, payload); }
    catch (e) { exceptions.push(`${type}: ${e.message}`); }
};

// ===== A. Les 5 abonnements sont enregistrés =====

const EXPECTED_EVENTS = [
    'sse:routing_updated',
    'sse:deps_freshness_changed',
    'sse:app_groups_updated',
    'sse:manifest_scan_updated',
    'sse:vpn_changed',
    'sse:workshop_op_changed',
];
check('A : les 6 abonnements HubEvents.on sont enregistrés par les modules porteurs', () => {
    for (const ev of EXPECTED_EVENTS) {
        assert.ok(
            bus.subscriptions.some((s) => s.event === ev),
            `abonnement manquant : ${ev} (HubEvents.on absent du module porteur)`,
        );
    }
});

// ===== B. Polls supprimés / conservés (garde statique) =====

const routingSrc = src('admin-routing.js');
check('B1 : admin-routing — poll 5 s SUPPRIMÉ', () => {
    assert.ok(!routingSrc.includes('setInterval'), 'setInterval résiduel dans admin-routing.js');
    assert.ok(!routingSrc.includes('ROUTING_POLL_MS'), 'constante ROUTING_POLL_MS résiduelle');
    assert.ok(!routingSrc.includes('startRoutingPolling'), 'startRoutingPolling résiduel');
    assert.ok(!routingSrc.includes('stopRoutingPolling'), 'stopRoutingPolling résiduel');
});

const githubSrc = src('admin-apps-github.js');
check('B2 : admin-apps-github — poll scan 2 s SUPPRIMÉ', () => {
    assert.ok(!githubSrc.includes('setInterval'), 'setInterval résiduel dans admin-apps-github.js');
    assert.ok(!githubSrc.includes('_scanPollTimer'), 'timer de poll résiduel');
    assert.ok(!githubSrc.includes('_ghEnsureScanPolling'), '_ghEnsureScanPolling résiduel');
});

const vpnSrc = src('admin-vpn.js');
check('B3 : admin-vpn — poll 10 s CONSERVÉ (métriques)', () => {
    assert.ok(vpnSrc.includes('VPN_POLL_INTERVAL') && vpnSrc.includes('setInterval'),
        'le poll métriques 10 s doit rester (fallback Review Focus 1)');
});

check('B4 : admin-hub ne démarre plus / n’arrête plus le polling routing', () => {
    const hubSrc = src('admin-hub.js');
    assert.ok(!hubSrc.includes('startRoutingPolling'), 'startRoutingPolling encore appelé');
    assert.ok(!hubSrc.includes('stopRoutingPolling'), 'stopRoutingPolling encore appelé');
});

// ===== C. Fallback Review Focus 1 : refetch à l'ouverture conservé partout =====

check('C : chaque consommateur garde son refetch à l’ouverture (admin-hub.js)', () => {
    const hubSrc = src('admin-hub.js');
    assert.ok(hubSrc.includes("loadRoutingAdmin()"), 'routing : refetch à l\'ouverture');
    assert.ok(hubSrc.includes('loadDependenciesGraph(true)'), 'deps : refetch forcé à l\'ouverture');
    assert.ok(hubSrc.includes('loadGithubApps()'), 'github : refetch à l\'ouverture');
    assert.ok(hubSrc.includes('loadVpnStatus()') && hubSrc.includes('loadVpnPeers()'),
        'vpn : refetch à l\'ouverture');
});

// ===== D. Émission simulée → handler → fetch stub =====

// --- routing_updated : débouncé, vue ouverte uniquement ---
setPanelOpen('tabRouting', true);
const beforeRouting = calls.routing;
emit('routing_updated', { action: 'mutated' });
emit('routing_updated', { action: 'published', zone: 'hub.example.lan' });
await sleep(350); // > debounce 250 ms

check('D1 : routing — 2 events rapprochés → UN SEUL refetch (debounce)', () => {
    assert.deepEqual(exceptions, []);
    assert.equal(calls.routing, beforeRouting + 1, 'debounce attendu : 1 fetch, pas 2');
});

const beforeRoutingClosed = calls.routing;
setPanelOpen('tabRouting', false);
emit('routing_updated', { action: 'mutated' });
await sleep(350);

check('D2 : routing — vue fermée → aucun fetch (fallback : refetch à l’ouverture)', () => {
    assert.equal(calls.routing, beforeRoutingClosed);
});

// --- deps_freshness_changed : refetch forcé si vue ouverte ---
setPanelOpen('tabDependencies', true);
const beforeDeps = calls.deps;
const beforeAllApps = calls.allApps;
emit('deps_freshness_changed', { source_slug: 'transit-log', target_slug: 'svc-transfert' });
await sleep(20);

check('D3 : deps — vue ouverte → refetch forcé du graphe (last_sync_at changé)', () => {
    assert.deepEqual(exceptions, []);
    assert.equal(calls.deps, beforeDeps + 1, 'getAppDependencies refetché');
    assert.equal(calls.allApps, beforeAllApps + 1, 'registre d’apps refetché (index fraîcheur)');
});

const beforeDepsClosed = calls.deps;
setPanelOpen('tabDependencies', false);
emit('deps_freshness_changed', { source_slug: 'a', target_slug: 'b' });
await sleep(20);

check('D4 : deps — vue fermée → no-op (l’ouverture refetch déjà)', () => {
    assert.equal(calls.deps, beforeDepsClosed);
});

// --- app_groups_updated : refetch listes + badges, débouncé 800 ms ---
const beforeApps = calls.apps;
const beforeBadges = dashEffects.badges;
emit('app_groups_updated', { action: 'created', group_id: 7 });
emit('app_groups_updated', { action: 'updated', group_id: 7 });
await sleep(950); // > debounce 800 ms

check('D5 : groups — refetch listes + refreshGroupBadges, 2 events → 1 reload', () => {
    assert.deepEqual(exceptions, []);
    assert.equal(calls.apps, beforeApps + 1, 'loadApps (listes + groupes embarqués)');
    assert.equal(dashEffects.badges, beforeBadges + 1, 'refreshGroupBadges');
});

// --- manifest_scan_updated : refetch du statut ---
const beforeManifest = calls.manifestStatus;
emit('manifest_scan_updated', { status: 'running' });
await sleep(20);

check('D6 : manifest — event → refetch du statut de scan (pilule à jour)', () => {
    assert.deepEqual(exceptions, []);
    assert.equal(calls.manifestStatus, beforeManifest + 1, 'getManifestScanStatus refetché');
});

// --- vpn_changed : refetch status + peers si vue ouverte ---
setPanelOpen('vpnPanel', true);
const beforeVpn = calls.vpn.length;
emit('vpn_changed', { action: 'peer_added' });
await sleep(20);

check('D7 : vpn — event → refetch status + peers', () => {
    assert.deepEqual(exceptions, []);
    assert.ok(calls.vpn.some((p) => p.includes('/vpn/status')), 'statut VPN refetché');
    assert.ok(calls.vpn.some((p) => p.includes('/vpn/peers')), 'peers refetchés');
    assert.equal(calls.vpn.length, beforeVpn + 2);
});

const beforeVpnClosed = calls.vpn.length;
setPanelOpen('vpnPanel', false);
emit('vpn_changed', { action: 'peer_toggled' });
await sleep(20);

check('D8 : vpn — vue fermée → aucun fetch (fallback : refetch à l’ouverture)', () => {
    assert.equal(calls.vpn.length, beforeVpnClosed);
});

// ===== E. workshop_op_changed (Task 4) : event + secours 30 s =====

const workshopSrc = src('workshop-ui.js');

check('E1 : workshop-ui — poll 2 s×20 min SUPPRIMÉ, secours 30 s + abonnement (statique)', () => {
    assert.ok(!workshopSrc.includes('WORKSHOP_POLL_MS'), 'constante WORKSHOP_POLL_MS résiduelle');
    assert.ok(!workshopSrc.includes('20 * 60 * 1000'), 'cap 20 min résiduel (suivi par events + secours)');
    assert.ok(!workshopSrc.includes('_workshopPollTimer'), 'timer du poll 2 s résiduel');
    assert.ok(workshopSrc.includes('WORKSHOP_FALLBACK_POLL_MS = 30000'),
        'secours 30 s manquant (fallback Review Focus 1)');
    assert.ok(workshopSrc.includes("HubEvents.on('sse:workshop_op_changed'"),
        'abonnement top-level sse:workshop_op_changed manquant');
});

check('E2 : aucun timer de secours tant qu’aucune opération n’est connue active', () => {
    assert.deepEqual(activeFallbacks(), [],
        'secours 30 s créé sans opération connue active');
});

// Event started « d’un autre admin » : pas de modale, l’opération devient
// connue active → le secours s’arme et le statut est refetché (fetch stub).
// Le stub statut est cohérent : un event started implique une opération
// active en DB (sinon le tick conclurait « déjà finie » — comportement E4).
api.getWorkshopStatus = async () => {
    calls.wsStatus++;
    return { current: { status: 'running', current_step: 'build' } };
};
const beforeWsFetch = calls.wsStatus;
emit('workshop_op_changed', { slug: 'monapp', operation: 'ship', status: 'started' });
await sleep(300); // > debounce 250 ms

check('E3 : event started → secours 30 s armé + refetch du statut', () => {
    assert.deepEqual(exceptions, []);
    assert.equal(calls.wsStatus, beforeWsFetch + 1, 'getWorkshopStatus refetché');
    assert.equal(activeFallbacks().length, 1, 'UN timer de secours 30 s attendu (op active)');
    assert.ok(banner.set.some((b) => b.slug === 'monapp'), 'bandeau AppHealthActivity posé');
    assert.ok(timers.created.every((t) => t.ms >= 30000), 'aucun interval < 30 s créé (poll 2 s banni)');
});

// Fallback Review Focus 1 : l’event done est « manqué » (reconnexion SSE) →
// la boucle de secours 30 s rattrape (statut plus actif) et termine proprement.
api.getWorkshopStatus = async () => { calls.wsStatus++; return { current: null }; };
const beforeLoadApps = calls.appsHealth;
tickFallback();
await sleep(20);

check('E4 : secours rattrape un done manqué → fin (reload + bandeau levé + secours arrêté)', () => {
    assert.deepEqual(exceptions, []);
    assert.equal(calls.appsHealth, beforeLoadApps + 1, 'loadAppsHealth de fin');
    assert.ok(banner.cleared.includes('monapp'), 'bandeau AppHealthActivity levé');
    assert.deepEqual(activeFallbacks(), [], 'secours arrêté après rattrapage');
});

// Chemin historique : opération déclenchée localement → modale ouverte.
api.getWorkshopStatus = async () => {
    calls.wsStatus++;
    return { current: { status: 'running', current_step: 'build' } };
};
calls.wsStatus = 0;
openWorkshopModal('atelierapp', 'update', 42);
await sleep(300);

check('E5 : openWorkshopModal → secours armé + premier refetch, aucun poll 2 s', () => {
    assert.deepEqual(exceptions, []);
    assert.equal(activeFallbacks().length, 1, 'secours armé à l’ouverture de la modale');
    assert.ok(calls.wsStatus >= 1, 'refetch initial du statut');
    assert.ok(timers.created.every((t) => t.ms >= 30000),
        'aucun interval < 30 s sur tout le scénario (2 s banni)');
});

// Verdict par event : done → dernier refetch (état final modale) + reload.
api.getWorkshopStatus = async () => {
    calls.wsStatus++;
    return { current: { status: 'success', current_step: 'done', logs: 'ok' } };
};
calls.wsStatus = 0;
const beforeLoadApps2 = calls.appsHealth;
emit('workshop_op_changed', { slug: 'atelierapp', operation: 'update', status: 'done' });
await sleep(20);

check('E6 : event done → refetch final, loadAppsHealth, bandeau levé, secours arrêté', () => {
    assert.deepEqual(exceptions, []);
    assert.equal(calls.wsStatus, 1, 'dernier refetch pour l’état final de la modale');
    assert.equal(calls.appsHealth, beforeLoadApps2 + 1, 'loadAppsHealth déclenché par done');
    assert.ok(banner.cleared.includes('atelierapp'), 'bandeau AppHealthActivity levé');
    assert.ok(toasts.some((t) => t.msg.includes('succès')), 'toast succès');
    assert.ok(lastModalBody.html.includes('Opération réussie'), 'corps final rendu dans la modale');
    assert.deepEqual(activeFallbacks(), [], 'secours arrêté au verdict');
});

// Fermeture de la modale : chemin de sortie de l’opération (suivi stoppé).
openWorkshopModal('atelierapp', 'ship', 43);
check('E7 : closeWorkshopModal arrête le secours et lève le bandeau', () => {
    assert.equal(activeFallbacks().length, 1, 'secours armé avant fermeture');
    closeWorkshopModal();
    assert.deepEqual(activeFallbacks(), [], 'secours arrêté à la fermeture');
    assert.ok(banner.cleared.includes('atelierapp'), 'bandeau levé à la fermeture');
    assert.equal(modalOpen, false, 'modale retirée du DOM');
});
await sleep(300); // laisse le debounce résiduel (annulé) retomber sans exception

check('aucune exception sur l’ensemble du scénario', () => assert.deepEqual(exceptions, []));

if (failures) {
    console.error(`\nÉCHEC — test_realtime_handlers : ${failures} assertion(s) en erreur.`);
    process.exit(1);
}
console.log('OK — test_realtime_handlers : toutes les assertions passent.');
process.exit(0);
