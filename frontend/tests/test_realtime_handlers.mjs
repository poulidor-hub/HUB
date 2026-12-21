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
 *  F. update_job_changed (Task 5) : abonnement des DEUX modules porteurs
 *     (admin-app-deploy.js, updates-center.js), poll 5 s du watch remplacé
 *     par un secours 15 s (armé seulement tant que _jobWatch existe),
 *     event sur le jobId watché → la logique de tick tourne (fetch miroir,
 *     re-render SI modale visible, ZÉRO écriture DOM si cachée), event
 *     d'un AUTRE job ignoré, pause onglet caché + plafond 2 h + 403
 *     inchangés, verdict → traitement centre UNE fois (garde
 *     d'idempotence sur les doublons), verdict d'un job NON watché →
 *     2ᵉ jambe du pont (le centre se rafraîchit quand même).
 *  G. snapshot_progress + audit_updated (Task 6) : abonnements
 *     admin-snapshots.js / audit-page.js, event snapshot → refetch du
 *     statut in-progress (poll 2 s SUPPRIMÉ, secours 10 s armé seulement
 *     tant qu'un snapshot est connu en cours — miroir du pattern workshop),
 *     event audit → refresh de l'onglet audit visible (no-op hors page,
 *     60 s de l'onglet uptime CONSERVÉ en fallback), commentaire mort
 *     « SSE audit_updated supprimé » remplacé.
 *  H. m2m_heal (Task 7 — ménage) : l'event émis par m2m_heal.py mais
 *     jamais consommé l'est désormais par admin-service-accounts.js —
 *     toast discret (info pour poussée/adoption, warning pour
 *     refus/échec), AUCUN refetch (la liste des service accounts n'en
 *     dépend pas).
 *  I. cycle de vie du poll VPN (fix 21/12) : une CONNEXION peer
 *     (handshake) n'est pas une mutation → pas d'event sse:vpn_changed ;
 *     le poll 10 s est le seul rafraîchissement live. Il doit être
 *     démarré à l'ouverture de la vue (loadAdminHubTool 'vpn' — le serveur
 *     est le plus souvent déjà activé au chargement, l'init/toggle de la
 *     session ne suffit pas : vue figée, F5 obligatoire), son tick doit
 *     refetcher status+peers, et la sortie de vue (leaveAdminHubView)
 *     doit l'arrêter — mirroir du pattern cockpit.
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

// --- Modale de suivi de job (Task 5, admin-app-deploy) : l'élément
// updateJobModal est rendu PAR LE HARNAIS (getElementById) pour maîtriser
// la classe 'show' (drapeau — Bootstrap réel absent) et enregistrer les
// écritures DOM des zones '#jobWatchTitle'/'#jobWatchStatus' :
// modale visible → re-render assertable, modale cachée → zéro écriture. ---
let jobModalShown = false;
const jobModalDom = {};
const jobModalEl = {
    ...elementStub('updateJobModal'),
    classList: {
        add() {}, remove() {}, toggle() {},
        contains: (cls) => (cls === 'show') ? jobModalShown : false,
    },
    querySelector: (sel) => {
        if (!jobModalDom[sel]) {
            jobModalDom[sel] = {
                innerHTML: '', textContent: '',
                scrollTop: 0, scrollHeight: 0, disabled: false,
                addEventListener() {},
                querySelector: () => null,
                querySelectorAll: () => [],
            };
        }
        return jobModalDom[sel];
    },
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
    visibilityState: 'visible', // muté par la section F (pause onglet caché)
    getElementById: (id) => {
        if (id === 'appsHealthModal') return modalOpen ? modalStub : null;
        if (id === 'updateJobModal') return jobModalEl;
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
const calls = {
    routing: 0, manifestStatus: 0, apps: 0, deps: 0, allApps: 0, vpn: [],
    wsStatus: 0, appsHealth: 0,
    // Task 5 : miroir des jobs + centre de mises à jour
    jobList: 0,      // listUpdateJobs({subject}) — tick du watch
    activeJobs: 0,   // listUpdateJobs({active:1}) — refreshCenterPending / reload centre
    updatesStatus: 0, // getUpdatesStatus — loadUpdatesCenter SEULEMENT (traitement verdict)
    getJob: [],      // getUpdateJob(id) — vue complète d'un verdict
};
// Réponses configurables par la section F (le tick lit le FETCH, jamais
// le payload de l'event : la vue du miroir fait foi).
let jobListReply = [];
let activeJobsReply = [];
const jobViews = {};
globalThis.api = {
    token: 'test-token',
    getRoutingState: async () => { calls.routing++; return {}; },
    getManifestScanStatus: async () => { calls.manifestStatus++; return { running: true, total: 3, done: 1, errors: 0 }; },
    getApps: async () => { calls.apps++; return []; },
    getAppDependencies: async () => { calls.deps++; return { dependencies: [] }; },
    getAllApps: async () => { calls.allApps++; return []; },
    request: async (path) => { calls.vpn.push(path); return {}; },
    getWorkshopStatus: async () => { calls.wsStatus++; return { current: null }; },
    listUpdateJobs: async (q) => {
        if (q && q.active) { calls.activeJobs++; return { jobs: activeJobsReply }; }
        calls.jobList++;
        return { jobs: jobListReply };
    },
    getUpdateJob: async (id) => { calls.getJob.push(id); return jobViews[id] || { id }; },
    updateJobLog: async () => ({ lines: [], next_offset: 0 }),
    getUpdatesStatus: async () => { calls.updatesStatus++; return { service: 'ok' }; },
    getAppUpdateInfo: async () => ({ can_rollback: false }),
    checkUpdate: async () => null,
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
// Section I : admin-hub.js (routage des vues outils). Top-level sans risque
// (function declarations + document.addEventListener stubbé) ; les loaders
// vpn appelés par loadAdminHubTool('vpn') résolvent les globales de
// admin-vpn.js déjà chargé au-dessus.
(0, eval)(src('admin-hub.js'));
// workshop-ui.js en dernier (ordre index.html : apps-health puis workshop-ui).
// Stubs modale posés juste avant (showToast/AppHealthActivity au-dessus).
globalThis.loadAppsHealth = () => { calls.appsHealth++; };
globalThis._showModal = (title, bodyHtml) => { modalOpen = true; return modalStub; };
(0, eval)(src('workshop-ui.js'));
// Task 5 : helpers du modèle de mise à jour partagés, PUIS les deux modules
// porteurs d'update_job_changed (ordre index.html : updates-model →
// hub-events → admin-app-deploy → updates-center ; hub-events est déjà
// chargé ci-dessus, l'abonnement top-level des deux modules est garanti).
globalThis.escapeAttr = (s) => escapeHtml(String(s ?? '')).replace(/"/g, '&quot;');
globalThis.bootstrap = { Modal: { getOrCreateInstance: () => ({
    show: () => { jobModalShown = true; },
    hide: () => { jobModalShown = false; },
}) } };
globalThis.applySystemUpdateBadge = () => {};
(0, eval)(src('updates-model.js'));
(0, eval)(src('admin-app-deploy.js'));
(0, eval)(src('updates-center.js'));
// Task 6 : modules porteurs de snapshot_progress + audit_updated (ordre
// index.html : hub-events → … → audit-page → admin-snapshots, tous APRÈS
// hub-events.js → abonnements top-level garantis). Les espions
// loadSnapshots / loadAuditPageData sont posés APRÈS chargement (les
// appels des handlers résolvent les globales à l'exécution).
(0, eval)(src('audit-page.js'));
(0, eval)(src('admin-snapshots.js'));
// Task 7 (ménage) : consommation de `m2m_heal` (émis par m2m_heal.py,
// jamais consommé jusqu'ici) — module porteur : admin-service-accounts.js
// (domaine credentials M2M). Aucun top-level risqué : function declarations
// + HubEvents.on uniquement.
(0, eval)(src('admin-service-accounts.js'));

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
    'sse:update_job_changed',
    'sse:snapshot_progress',
    'sse:audit_updated',
    'sse:m2m_heal',
];
check('A : les 10 abonnements HubEvents.on sont enregistrés par les modules porteurs', () => {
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

// ===== F. update_job_changed (Task 5) : verdicts instantanés, secours 15 s =====

const deploySrc = src('admin-app-deploy.js');
const centerSrc = src('updates-center.js');
const active15s = () => timers.created.filter(
    (t) => t.ms === 15000 && !timers.cleared.includes(t.id));

check('F1 : admin-app-deploy ET updates-center s’abonnent à sse:update_job_changed', () => {
    assert.ok(deploySrc.includes("HubEvents.on('sse:update_job_changed'"),
        'abonnement top-level manquant dans admin-app-deploy.js');
    assert.ok(centerSrc.includes("HubEvents.on('sse:update_job_changed'"),
        'abonnement top-level manquant dans updates-center.js');
    assert.ok(
        bus.subscriptions.filter((s) => s.event === 'sse:update_job_changed').length >= 2,
        'les DEUX modules doivent être enregistrés sur le bus');
});

// — F2 : watch armé (silent — le centre ré-ouvre à la demande) → event
// sur le jobId watché → la logique de tick tourne.
const WATCH_VIEW = { id: 'job-t5', kind: 'app', subject: 'monapp',
    state: 'running', step: 'build', mode: 'update',
    request: { mode: 'update' }, verdict: null };
jobListReply = [WATCH_VIEW];
jobViews['job-t5'] = WATCH_VIEW;
watchJob(mapJobView(WATCH_VIEW), { silent: true });
await sleep(20); // tick initial (fetch du miroir)

check('F2a : watch armé → UN timer de secours 15 s, aucun 5 s résiduel', () => {
    assert.deepEqual(exceptions, []);
    assert.equal(active15s().length, 1, 'le secours 15 s est armé tant que le watch existe');
    assert.ok(timers.created.every((t) => t.ms !== 5000), 'le poll 5 s est supprimé');
});

const beforeF2 = calls.jobList;
emit('update_job_changed', { job_id: 'job-t5', subject: 'monapp',
    state: 'running', step: 'healthcheck', terminal: false,
    is_awaiting_approval: false, verdict_summary: null,
    submitted_by: 'adminui' });
await sleep(30);

check('F2b : event sur le jobId watché → tick (fetch miroir), modale cachée → zéro écriture DOM', () => {
    assert.deepEqual(exceptions, []);
    assert.equal(calls.jobList, beforeF2 + 1, 'le watch a refetché le miroir (logique de tick)');
    assert.equal((jobModalDom['#jobWatchStatus'] || {}).innerHTML || '', '',
        'modale cachée : ZÉRO écriture DOM (la vue est seulement gardée)');
});

// Modale « visible » (classe show simulée) : le même event produit le rendu.
jobModalShown = true;
emit('update_job_changed', { job_id: 'job-t5', subject: 'monapp',
    state: 'running', step: 'switch', terminal: false,
    is_awaiting_approval: false, verdict_summary: null,
    submitted_by: 'adminui' });
await sleep(30);
jobModalShown = false;

check('F2c : modale visible → re-render au tick (titre + badge d’état)', () => {
    assert.equal(calls.jobList, beforeF2 + 2, 'tick déclenché par l’event');
    assert.ok(jobModalDom['#jobWatchTitle'].textContent.includes('monapp'), 'titre rendu');
    assert.ok(jobModalDom['#jobWatchStatus'].innerHTML.includes('badge'), 'badge d’état rendu');
});

// — F3 : un event pour un AUTRE job est ignoré par les DEUX modules :
// le watch n'en suit qu'un, et un event ni terminal ni « en attente »
// ne déclenche rien au centre (les verdicts d'autres jobs sont couverts
// par F6).
const beforeF3 = { jobs: calls.jobList, active: calls.activeJobs,
    status: calls.updatesStatus };
emit('update_job_changed', { job_id: 'autre-job', subject: 'autre',
    state: 'running', step: 'build', terminal: false,
    is_awaiting_approval: false, verdict_summary: null,
    submitted_by: 'adminui' });
await sleep(30);

check('F3 : event sur un AUTRE jobId (non terminal) → ignoré proprement', () => {
    assert.deepEqual(exceptions, []);
    assert.equal(calls.jobList, beforeF3.jobs, 'aucun tick pour un job non watché');
    assert.equal(calls.activeJobs, beforeF3.active, 'aucun refresh du centre');
    assert.equal(calls.updatesStatus, beforeF3.status, 'aucun traitement verdict');
});

// — F4 : pause onglet caché INCHANGÉE — l’event ne réveille pas le tick caché.
const beforeHidden = calls.jobList;
document.visibilityState = 'hidden';
emit('update_job_changed', { job_id: 'job-t5', subject: 'monapp',
    state: 'running', step: 'repack', terminal: false,
    is_awaiting_approval: false, verdict_summary: null,
    submitted_by: 'adminui' });
await sleep(30);
document.visibilityState = 'visible';

check('F4a : pause onglet caché inchangée — event sous onglet caché → aucun fetch', () => {
    assert.equal(calls.jobList, beforeHidden, 'pollShouldRun suspend le tick');
});

check('F4b : gardes intactes (statique) : secours 15 s, plafond 2 h, modale cachée, 403', () => {
    assert.ok(deploySrc.includes('const JOB_POLL_MS = 15000'),
        'JOB_POLL_MS doit valoir 15000 (secours — le temps réel vient de l’event)');
    assert.ok(deploySrc.includes('pollShouldRun(document.visibilityState'),
        'pause onglet caché conservée');
    assert.ok(deploySrc.includes("classList.contains('show')"),
        'modale jamais réécrite cachée (garde conservée)');
    assert.ok(deploySrc.includes('w.lastRenderKey') && deploySrc.includes('shown.bs.modal'),
        're-render forcé à la réouverture conservé');
    assert.ok(deploySrc.includes("e.status === 403"),
        '403 → arrêt propre conservé');
    assert.ok(deploySrc.includes("'awaiting_approval', 'blocked_host_step'"),
        'plafond 2 h levé en attente d’action humaine (logique intacte)');
    assert.ok(src('updates-model.js').includes('POLL_MAX_WAIT_MS = 2 * 60 * 60 * 1000'),
        'plafond 2 h inchangé (updates-model)');
});

// — F5 : verdict du job watché → fin propre + traitement centre UNE fois ;
// le doublon d’event (même job, même état) est absorbé par la garde.
const beforeVerdict = {
    status: calls.updatesStatus, active: calls.activeJobs, getJob: calls.getJob.length,
};
jobListReply = [{ ...WATCH_VIEW, state: 'succeeded', step: null,
    verdict: { reason: 'ok' } }];
jobViews['job-t5'] = jobListReply[0];
const verdictPayload = { job_id: 'job-t5', subject: 'monapp',
    state: 'succeeded', step: null, terminal: true,
    is_awaiting_approval: false, verdict_summary: 'ok',
    submitted_by: 'adminui' };
emit('update_job_changed', verdictPayload);
await sleep(40);

check('F5a : verdict watché → suivi terminé, secours arrêté, centre raffraîchi UNE fois', () => {
    assert.deepEqual(exceptions, []);
    assert.ok(toasts.some((t) => t.kind === 'success'), 'toast de verdict');
    assert.deepEqual(active15s(), [], 'pas de timer sans _jobWatch (secours arrêté au verdict)');
    assert.equal(isWatchActive(), false, 'le watch est terminé');
    assert.equal(calls.getJob.length, beforeVerdict.getJob + 1,
        'le centre refetché la vue complète pour le verdict');
    assert.ok(calls.activeJobs >= beforeVerdict.active + 2,
        'refreshCenterPending + reload du centre');
    assert.equal(calls.updatesStatus, beforeVerdict.status + 1,
        'UN SEUL loadUpdatesCenter (garde d’idempotence)');
});

const beforeDup = {
    status: calls.updatesStatus, active: calls.activeJobs,
    jobs: calls.jobList, getJob: calls.getJob.length, toasts: toasts.length,
};
emit('update_job_changed', { ...verdictPayload }); // doublon (re-diffusion)
await sleep(40);

check('F5b : doublon verdict → garde d’idempotence : zéro refetch, zéro toast', () => {
    assert.equal(calls.updatesStatus, beforeDup.status, 'pas de second loadUpdatesCenter');
    assert.equal(calls.activeJobs, beforeDup.active, 'pas de second refreshCenterPending');
    assert.equal(calls.jobList, beforeDup.jobs, 'pas de second tick');
    assert.equal(calls.getJob.length, beforeDup.getJob, 'pas de second fetch de vue');
    assert.equal(toasts.length, beforeDup.toasts, 'pas de double toast');
});

// — F6 : verdict d’un job NON watché (aucun onFinish — lancement d’un
// autre admin) : l’event déclenche quand même le traitement du centre.
jobViews['job-cli'] = { id: 'job-cli', kind: 'app', subject: 'cliapp',
    state: 'failed', step: null, verdict: { reason: 'build ko' } };
const beforeCli = {
    status: calls.updatesStatus, active: calls.activeJobs,
    getJob: calls.getJob.length,
};
emit('update_job_changed', { job_id: 'job-cli', subject: 'cliapp',
    state: 'failed', step: null, terminal: true,
    is_awaiting_approval: false, verdict_summary: 'build ko',
    submitted_by: 'autreadmin' });
await sleep(40);

check('F6a : verdict job NON watché → le centre se rafraîchit quand même (2ᵉ jambe du pont)', () => {
    assert.deepEqual(exceptions, []);
    assert.equal(calls.getJob.length, beforeCli.getJob + 1, 'vue complète refetchée');
    assert.ok(calls.getJob.includes('job-cli'), 'le verdict du job CLI est fetché');
    assert.ok(calls.activeJobs > beforeCli.active, 'refreshCenterPending déclenché');
    assert.equal(calls.updatesStatus, beforeCli.status + 1, 'loadUpdatesCenter du traitement verdict');
});

emit('update_job_changed', { job_id: 'job-cli', subject: 'cliapp',
    state: 'failed', step: null, terminal: true,
    is_awaiting_approval: false, verdict_summary: 'build ko',
    submitted_by: 'autreadmin' });
await sleep(40);

check('F6b : doublon verdict non watché → garde d’idempotence', () => {
    assert.equal(calls.updatesStatus, beforeCli.status + 1, 'toujours UN SEUL traitement');
    assert.equal(calls.getJob.length, beforeCli.getJob + 1, 'pas de second fetch de vue');
});

await sleep(300); // laisse les micro-tâches résiduelles retomber sans exception

// ===== G. snapshot_progress + audit_updated (Task 6) =====

// Espions posés APRÈS chargement : les handlers résolvent ces globales au
// moment de l'appel — le harnais observe SANS exécuter les vrais loaders
// (leurs API/renders sont couverts par les tests de rendu dédiés).
let loadSnapshotsCalls = 0;
globalThis.loadSnapshots = () => { loadSnapshotsCalls++; };
let auditRefreshes = 0;
globalThis.loadAuditPageData = () => { auditRefreshes++; return Promise.resolve(); };

// Éléments de la barre de progression snapshot (recordés pour les asserts)
const containerState = { hidden: 0, shown: 0 };
const snapshotProgressEls = {
    container: {
        classList: {
            add: (cls) => { if (cls === 'd-none') containerState.hidden++; },
            remove: (cls) => { if (cls === 'd-none') containerState.shown++; },
            toggle() {},
            contains: () => false,
        },
    },
    bar: { style: {} },
    label: { textContent: '' },
};
const prevGetElementById = globalThis.document.getElementById;
globalThis.document.getElementById = (id) => {
    if (id === 'snapshotProgressContainer') return snapshotProgressEls.container;
    if (id === 'snapshotProgressBar') return snapshotProgressEls.bar;
    if (id === 'snapshotProgressLabel') return snapshotProgressEls.label;
    return prevGetElementById(id);
};

// Stub du refetch du statut in-progress (la vue du BACKEND fait foi : le
// handler décide du refetch depuis l'event, mais rend depuis la réponse).
let snapshotInProgressReply = { status: 'idle', progress_percent: 0 };
let snapProgressFetches = 0;
const prevApiRequest = globalThis.api.request;
globalThis.api.request = async (path) => {
    if (String(path).includes('/admin/snapshots/in-progress')) {
        snapProgressFetches++;
        return snapshotInProgressReply;
    }
    return prevApiRequest(path);
};

const snapshotsSrc = src('admin-snapshots.js');
const auditPageSrc = src('audit-page.js');
const active10s = () => timers.created.filter(
    (t) => t.ms === 10000 && !timers.cleared.includes(t.id));

check('G1 : admin-snapshots ET audit-page s’abonnent via HubEvents.on', () => {
    assert.ok(snapshotsSrc.includes("HubEvents.on('sse:snapshot_progress'"),
        'abonnement top-level sse:snapshot_progress manquant dans admin-snapshots.js');
    assert.ok(auditPageSrc.includes("HubEvents.on('sse:audit_updated'"),
        'abonnement top-level sse:audit_updated manquant dans audit-page.js');
    assert.ok(
        bus.subscriptions.some((s) => s.event === 'sse:snapshot_progress'),
        'admin-snapshots.js non enregistré sur le bus');
    assert.ok(
        bus.subscriptions.some((s) => s.event === 'sse:audit_updated'),
        'audit-page.js non enregistré sur le bus');
});

check('G2a : statique — poll 2 s de progression SUPPRIMÉ, secours 10 s conditionnel', () => {
    assert.ok(!snapshotsSrc.includes('startProgressPolling'),
        'startProgressPolling résiduel (poll 2 s)');
    assert.ok(snapshotsSrc.includes('setInterval(refetchSnapshotProgress, SNAPSHOT_FALLBACK_POLL_MS)'),
        'le secours doit armer refetchSnapshotProgress (10 s)');
    assert.ok(snapshotsSrc.includes('SNAPSHOT_FALLBACK_POLL_MS = 10000'),
        'secours 10 s manquant (miroir du pattern workshop)');
    // Le poll 2 s d'attente post-RESTAURATION (health check reboot) reste,
    // lui, légitime (poll « attente reboot » exempté par le plan).
    assert.ok(snapshotsSrc.includes("/api/health"),
        'le poll d’attente post-restauration doit rester');
    assert.ok(!src('app-backups.js').includes('startProgressPolling'),
        'app-backups.js appelle encore startProgressPolling');
});

check('G2b : aucun secours tant qu’aucun snapshot n’est connu en cours', () => {
    assert.deepEqual(active10s(), [],
        'secours 10 s créé sans snapshot connu en cours');
});

// Event « running » d’un snapshot lancé (par un autre admin ou le
// scheduler) : le refetch porte l’état réel → barre rendue + secours armé.
snapshotInProgressReply = { status: 'running', progress_percent: 45, progress_step: 'app_backups' };
const beforeG2 = snapProgressFetches;
emit('snapshot_progress', { status: 'running', progress_percent: 45, duration_human: '1m 12s' });
await sleep(20);

check('G2c : event snapshot → refetch in-progress (barre rendue), secours 10 s armé', () => {
    assert.deepEqual(exceptions, []);
    assert.equal(snapProgressFetches, beforeG2 + 1,
        'le refetch /in-progress doit être déclenché par l’event');
    assert.equal(snapshotProgressEls.bar.style.width, '45%',
        'barre rendue depuis le refetch (la vue fait foi)');
    assert.ok(snapshotProgressEls.label.textContent.includes('Backups applicatifs'),
        'étape courante libellée');
    assert.ok(containerState.shown >= 1, 'conteneur de progression montré');
    assert.equal(active10s().length, 1, 'UN secours 10 s (snapshot connu en cours)');
    assert.ok(timers.created.every((t) => t.ms >= 10000),
        'aucun interval < 10 s sur tout le scénario (poll 2 s banni)');
});

// Rattrapage d’un verdict manqué : le refetch renvoie « idle » (le GET
// /in-progress ne voit plus de snapshot actif) → secours arrêté + reload.
snapshotInProgressReply = { status: 'idle', progress_percent: 0 };
const loadSnapsBefore = loadSnapshotsCalls;
emit('snapshot_progress', { status: 'done', progress_percent: 100, duration_human: '2m 03s' });
emit('snapshot_progress', { status: 'idle', progress_percent: 0, duration_human: '' });
await sleep(20);

check('G2d : refetch « idle » → secours arrêté + reload de la liste', () => {
    assert.deepEqual(exceptions, []);
    assert.equal(snapProgressFetches, beforeG2 + 3,
        'un refetch par event (le throttle backend ≥ 2 s borne la cadence)');
    assert.ok(containerState.hidden >= 1, 'conteneur de progression caché');
    assert.deepEqual(active10s(), [], 'secours arrêté : plus rien en cours');
    assert.ok(loadSnapshotsCalls > loadSnapsBefore, 'loadSnapshots de fin (liste à jour)');
});

check('G3a : statique — 60 s de l’onglet uptime CONSERVÉ en fallback', () => {
    assert.ok(auditPageSrc.includes('setInterval(loadAuditPageUptime, 60000)'),
        'le poll minute (fallback) de l’onglet uptime doit rester');
});

const prevPage = globalThis.currentPage;
const auditRefreshBefore = auditRefreshes;
globalThis.currentPage = 'dashboard';
emit('audit_updated', { action: 'new_errors', count: 1 });
await sleep(300); // > debounce 250 ms

check('G3b : event audit hors page audit → no-op (l’ouverture refetch déjà)', () => {
    assert.deepEqual(exceptions, []);
    assert.equal(auditRefreshes, auditRefreshBefore, 'aucun refresh hors page audit');
});

globalThis.currentPage = 'audit';
emit('audit_updated', { action: 'new_errors', count: 1 });
emit('audit_updated', { action: 'new_errors', count: 3 });
await sleep(300); // > debounce 250 ms

check('G3c : event audit page ouverte → UN SEUL refresh (debounce des rafales)', () => {
    assert.deepEqual(exceptions, []);
    assert.equal(auditRefreshes, auditRefreshBefore + 1,
        'loadAuditPageData UNE fois — 2 events rapprochés débouncés');
});
globalThis.currentPage = prevPage;

check('G4 : le commentaire mort « SSE audit_updated supprimé » est remplacé', () => {
    assert.ok(!auditPageSrc.includes('si le SSE audit_updated est down'),
        'ancien commentaire mort toujours présent (invoque un event « supprimé »)');
    assert.ok(auditPageSrc.includes('Secours si un audit_updated est manqué'),
        'commentaire à jour absent');
});

// ===== H. m2m_heal — consommation du toast discret (Task 7) =====

const serviceAccountsSrc = src('admin-service-accounts.js');
check('H1 : admin-service-accounts s’abonne à sse:m2m_heal', () => {
    assert.ok(serviceAccountsSrc.includes("HubEvents.on('sse:m2m_heal'"),
        'abonnement top-level sse:m2m_heal manquant (event émis, jamais consommé)');
    assert.ok(bus.subscriptions.some((s) => s.event === 'sse:m2m_heal'),
        'admin-service-accounts.js non enregistré sur le bus');
});

const toastsBeforeH = toasts.length;
emit('m2m_heal', { slug: 'monapp', status: 'pushed', reason: null });
emit('m2m_heal', { slug: 'autreapp', status: 'adopted', reason: null });
await sleep(20);

check('H2 : pushed/adopted → un toast INFO discret par event', () => {
    assert.deepEqual(exceptions, []);
    const healToasts = toasts.slice(toastsBeforeH);
    assert.equal(healToasts.length, 2, 'un toast par event m2m_heal');
    assert.ok(healToasts.every((t) => t.kind === 'info'),
        `toasts info attendus : ${JSON.stringify(healToasts.map((t) => t.kind))}`);
    assert.ok(healToasts.some((t) => t.msg.includes('monapp')),
        'le slug doit être porté par le message');
});

const refsBeforeH = { snap: snapProgressFetches, audit: auditRefreshes };
emit('m2m_heal', { slug: 'appref', status: 'refused', reason: 'owner_missing', remedy: 'tourner le secret à la main' });
emit('m2m_heal', { slug: 'appko', status: 'failed', reason: 'container_missing' });
await sleep(20);

check('H3 : refused/failed → toast WARNING (sobre), AUCUN refetch associé', () => {
    assert.deepEqual(exceptions, []);
    const healToasts = toasts.slice(toastsBeforeH + 2);
    assert.equal(healToasts.length, 2, 'un toast par event m2m_heal');
    assert.ok(healToasts.every((t) => t.kind === 'warning'),
        `toasts warning attendus : ${JSON.stringify(healToasts.map((t) => t.kind))}`);
    assert.ok(healToasts.some((t) => t.msg.includes('owner_missing')),
        'la raison du refus est affichée (aucun secret dans le payload)');
    assert.equal(snapProgressFetches, refsBeforeH.snap,
        'aucun refetch snapshots (la consommation est un toast, rien d’autre)');
    assert.equal(auditRefreshes, refsBeforeH.audit,
        'aucun refetch audit (la consommation est un toast, rien d’autre)');
});

// ===== I. Cycle de vie du poll VPN (fix 21/12 : vue figée, F5 obligatoire) =====
//
// Une connexion peer (handshake) n'est PAS une mutation → pas d'event
// sse:vpn_changed. Le poll 10 s est le seul rafraîchissement live : il doit
// démarrer à l'ouverture de la vue (loadAdminHubTool 'vpn'), son tick doit
// refetcher status+peers, et la sortie de vue (leaveAdminHubView) doit
// l'arrêter — mirroir du pattern cockpit (startCockpitPolling/stopCockpitPolling).

const beforeI = {
    created: timers.created.length,
    cleared: timers.cleared.length,
    vpnCalls: calls.vpn.length,
};

loadAdminHubTool('vpn');

const vpnPollTimers = timers.created.slice(beforeI.created);
const vpnPoll = vpnPollTimers[0];

check('I1 : ouverture vue vpn → poll 10 s démarré', () => {
    assert.equal(vpnPollTimers.length, 1, 'un seul interval créé à l\'ouverture');
    assert.ok(vpnPoll, 'un timer de poll existe');
    assert.equal(vpnPoll.ms, 10000, 'intervalle de 10 s (VPN_POLL_INTERVAL)');
});

if (vpnPoll) vpnPoll.fn(); // tick manuel (handle factice, jamais tiré)
await sleep(20); // le tick est async (status puis peers) — laisse fetcher

check('I2 : tick poll → refetch /vpn/status + /vpn/peers (données live)', () => {
    const fetched = calls.vpn.slice(beforeI.vpnCalls);
    assert.ok(fetched.includes('/vpn/status'), 'statut VPN refetché par le tick');
    assert.ok(fetched.includes('/vpn/peers'), 'peers VPN refetchés par le tick');
});

leaveAdminHubView(); // sortie de vue (autre outil ou retour hub) : chemin réel unique

check('I3 : sortie de vue → poll vpn arrêté (pas de martèlement caché)', () => {
    assert.ok(vpnPoll, 'un timer de poll existe');
    assert.ok(timers.cleared.slice(beforeI.cleared).includes(vpnPoll.id),
        'l\'interval du poll vpn a été cleared');
});

await sleep(300); // laisse les micro-tâches résiduelles retomber sans exception

check('aucune exception sur l’ensemble du scénario', () => assert.deepEqual(exceptions, []));

if (failures) {
    console.error(`\nÉCHEC — test_realtime_handlers : ${failures} assertion(s) en erreur.`);
    process.exit(1);
}
console.log('OK — test_realtime_handlers : toutes les assertions passent.');
process.exit(0);
