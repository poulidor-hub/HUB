#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) des helpers de présentation
 * cockpit du centre de mises à jour — modules/updates-center.js
 * (ucPillClass, ucJobPillClass, ucPillHtml, ucVerLine, ucAppCounters).
 *
 * Le modèle pur (updates-model.js) reste la source des labels {key,label,cls} ;
 * ces helpers traduisent la clé d'état en teinte de pilule cockpit
 * (hub-status-badge ok/warn/err, muted par défaut) sans consommer le cls
 * Bootstrap. Pattern des autres scripts .mjs : chargement par eval indirect,
 * stubs minimaux des globales utils.js (escapeHtml/escapeAttr) et DOM
 * (fausse boîte dont innerHTML recrée .uc-scroll), zéro dépendance.
 * Couvert aussi : renderCenterApps (préservation du scroll pendant les
 * re-rendus des sweeps), ucQueueCenterRender (coalescing + cohérence
 * carte Hub ↔ badge de la liste) et, livraison « approbation » tâche 7 :
 * renderCenterPending (carte « Plan en attente d'approbation » + repli
 * « Historique des refus » — d-none sans animation), renderCenterHistory
 * (libellé « Refusé » sur pilule err pour refused=true), showPendingPlan
 * (vue fraîche → modale consultable, vue mappée) et ucReattachWatch
 * (ré-accrochage SILENCIEUX du suivi actif — jamais de modale au chargement).
 *
 * Usage : node frontend/tests/updates-center-ui.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// --- Stubs minimaux des globales utils.js consommées par les helpers ---

globalThis.escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
globalThis.escapeAttr = globalThis.escapeHtml;

// --- Chargement des modules (eval indirect → globales) ---

const modulesDir = join(dirname(fileURLToPath(import.meta.url)),
    '..', 'public', 'js', 'modules');
// hub-events.js est chargé par index.html AVANT les modules porteurs
// (updates-center.js s'abonne à sse:update_job_changed au top-level,
// Task 5 temps réel) : le harnais fournit le bus minimal.
globalThis.HubEvents = globalThis.HubEvents
    || { on() { return () => {}; }, off() {}, emit() {} };
(0, eval)(readFileSync(join(modulesDir, 'updates-model.js'), 'utf8'));
(0, eval)(readFileSync(join(modulesDir, 'updates-center.js'), 'utf8') + `
;globalThis.__ucUi = { ucPillClass, ucJobPillClass, ucPillHtml, ucVerLine,
    ucAppCounters, renderCenterHub, renderCenterApps, ucQueueCenterRender,
    renderCenterPending, renderCenterHistory, ucToggleRefusedHistory,
    showPendingPlan, ucReattachWatch };
;globalThis.__ucState = {
    get ucStatus() { return ucStatus; }, set ucStatus(v) { ucStatus = v; },
    get ucStatusError() { return ucStatusError; }, set ucStatusError(v) { ucStatusError = v; },
    get ucApps() { return ucApps; }, set ucApps(v) { ucApps = v; },
    get ucJobs() { return ucJobs; }, set ucJobs(v) { ucJobs = v; },
    get ucChecks() { return ucChecks; }, set ucChecks(v) { ucChecks = v; },
    get ucRollback() { return ucRollback; }, set ucRollback(v) { ucRollback = v; },
    get ucPendingJobs() { return ucPendingJobs; }, set ucPendingJobs(v) { ucPendingJobs = v; },
    get ucActiveJobs() { return ucActiveJobs; }, set ucActiveJobs(v) { ucActiveJobs = v; },
    get ucRefusedOpen() { return ucRefusedOpen; }, set ucRefusedOpen(v) { ucRefusedOpen = v; },
};`);
const t = globalThis.__ucUi;
for (const [name, fn] of Object.entries(t)) {
    assert.equal(typeof fn, 'function',
        name + ' doit être une fonction après chargement du module');
}

// ===== ucPillClass : clé d'état d'app → teinte de pilule (mapping exhaustif) =====

assert.equal(t.ucPillClass('host'), 'warn', 'étape hôte requise → warn');
assert.equal(t.ucPillClass('running'), 'muted');
assert.equal(t.ucPillClass('workshop'), 'muted');
assert.equal(t.ucPillClass('unmanaged'), 'muted');
assert.equal(t.ucPillClass('remote'), 'muted');
assert.equal(t.ucPillClass('update'), 'warn');
assert.equal(t.ucPillClass('ok'), 'ok');
assert.equal(t.ucPillClass('unknown'), 'muted');

// ===== ucJobPillClass : état du moteur → teinte de pilule (12 états + inconnu) =====

assert.equal(t.ucJobPillClass('succeeded'), 'ok');
assert.equal(t.ucJobPillClass('failed'), 'err');
assert.equal(t.ucJobPillClass('rolled_back'), 'err');
assert.equal(t.ucJobPillClass('rollback_failed'), 'err');
assert.equal(t.ucJobPillClass('awaiting_approval'), 'warn');
assert.equal(t.ucJobPillClass('blocked_host_step'), 'warn');
assert.equal(t.ucJobPillClass('rolling_back'), 'warn');
assert.equal(t.ucJobPillClass('interrupted'), 'warn');
assert.equal(t.ucJobPillClass('running'), 'muted');
assert.equal(t.ucJobPillClass('preparing'), 'muted');
assert.equal(t.ucJobPillClass('queued'), 'muted');
assert.equal(t.ucJobPillClass('cancelled'), 'muted');
assert.equal(t.ucJobPillClass('etat_inconnu'), 'muted', 'état inconnu → muted');
assert.equal(t.ucJobPillClass(null), 'muted');
assert.equal(t.ucJobPillClass(undefined), 'muted');

// ===== ucPillHtml : pilule cockpit échappée =====

assert.equal(t.ucPillHtml('update', 'À mettre à jour'),
    '<span class="hub-status-badge warn">À mettre à jour</span>');
assert.equal(t.ucPillHtml('ok', 'À jour'),
    '<span class="hub-status-badge ok">À jour</span>');
assert.ok(t.ucPillHtml('ok', 'a<b & "c"').includes('&lt;b &amp; &quot;c&quot;'),
    'label hostile échappé');
assert.equal(t.ucPillHtml('nimportequoi', 'x'),
    '<span class="hub-status-badge muted">x</span>', 'clé inconnue → muted');

// ===== ucVerLine : « vX → vY » en texte simple échappé =====

assert.equal(t.ucVerLine('2.4.1', '2.5.0'), 'v2.4.1 → v2.5.0');
assert.equal(t.ucVerLine('3.2.0', null), 'v3.2.0', 'cible absente → version seule');
assert.equal(t.ucVerLine('3.2.0', undefined), 'v3.2.0');
assert.equal(t.ucVerLine('3.2.0', ''), 'v3.2.0');
assert.equal(t.ucVerLine(null, null), 'v?', "courante absente → v? (l'UI n'invente pas)");
assert.ok(t.ucVerLine('<x>', '1').startsWith('v&lt;x&gt;'), 'version hostile échappée');

// ===== ucAppCounters : compteurs de la carte Apps =====

function row(stateKey, updatable) {
    return { slug: stateKey, name: stateKey,
        state: { key: stateKey, label: stateKey }, updatable: !!updatable };
}

// 1 à mettre à jour + 1 à jour = 2 gérées ; 1 distante = côté atelier/distant.
assert.deepEqual(t.ucAppCounters([row('update', true), row('ok', false), row('remote', false)]),
    { updatable: 1, total: 3, managed: 2, side: 1 });

// Étape hôte requise : gérée aussi (le moteur attend un geste local, l'app
// reste dans le périmètre — l'inverse d'une fiche atelier/non gérée).
assert.deepEqual(t.ucAppCounters([row('host', false)]),
    { updatable: 0, total: 1, managed: 1, side: 0 });

// Entrées dégénérées : rien ne casse.
assert.deepEqual(t.ucAppCounters([]), { updatable: 0, total: 0, managed: 0, side: 0 });
assert.deepEqual(t.ucAppCounters(null), { updatable: 0, total: 0, managed: 0, side: 0 });
assert.deepEqual(t.ucAppCounters([null]), { updatable: 0, total: 1, managed: 0, side: 1 });

// ===== Rendu des cartes : scroll préservé + re-rendus coalescés =====
//
// Les sweeps de statut (rollback, checks GitHub) re-rendent la liste en
// rafale. Deux exigences, régression des bugs du 11/12/2026 :
// 1. le re-render recrée .uc-scroll (innerHTML) — la position de lecture
//    doit être restaurée (la liste ne saute jamais en haut toute seule) ;
// 2. le re-rendu coalescé doit rafraîchir la carte Hub ET la liste — le
//    KPI « Apps à mettre à jour » de gauche sort des mêmes globals que le
//    badge de droite (« N à mettre à jour · M apps ») : jamais de 0/38
//    figé face à un badge frais.

// Stub hubIcon (admin-hub.js, hors périmètre de ce test).
globalThis.hubIcon = () => '<i class="stub-icon"></i>';

// Fausse boîte DOM : innerHTML recrée le nœud .uc-scroll (nouvelle
// « génération » — scrollTop repart de 0, comme un vrai remplacement
// DOM : le nouveau nœud existe dès l'assignation), querySelector renvoie
// le nœud courant de la génération active.
function fakeBox() {
    const b = {
        _html: '',
        _gens: [],
        _gen: null,
        _cls: new Set(),
        get innerHTML() { return b._html; },
        set innerHTML(v) {
            b._html = String(v);
            // Le remplacement DOM invalide l'ancien nœud ; le nouveau
            // .uc-scroll (s'il y en a un dans le HTML) naît scrollTop 0.
            b._gen = (b._html.includes('class="uc-scroll"'))
                ? { scrollTop: 0 } : null;
            if (b._gen) b._gens.push(b._gen);
        },
        querySelector(sel) {
            if (sel !== '.uc-scroll') return null;
            if (!b._gen) { b._gen = { scrollTop: 0 }; b._gens.push(b._gen); }
            return b._gen;
        },
        classList: {
            add(...cls) { cls.forEach((c) => b._cls.add(c)); },
            remove(...cls) { cls.forEach((c) => b._cls.delete(c)); },
            contains(c) { return b._cls.has(c); },
        },
    };
    return b;
}
const boxes = {
    updatesCenterHubCard: fakeBox(),
    updatesCenterApps: fakeBox(),
    updatesCenterPending: fakeBox(),
    updatesCenterHistory: fakeBox(),
};
globalThis.document = { getElementById: (id) => boxes[id] || null };

// Données (via le handle d'état du même eval que le module) : 1 app gérée
// avec un check GitHub frais → état « à mettre à jour » (checkUsable passe :
// pas de job du sujet, cible > courante).
const st = globalThis.__ucState;
st.ucStatus = { meta: { name: 'Parc', version: '0.103.2', branch: 'main' }, components: {} };
st.ucStatusError = null;
st.ucApps = [{ slug: 'app-a', name: 'App A', version: '1.0.0', is_active: true }];
st.ucJobs = [];
st.ucChecks = { 'app-a': { update_available: true, latest_version: '1.1.0', source: 'github' } };
st.ucRollback = {};

// — 1. Scroll préservé pendant les re-rendus des sweeps.
t.renderCenterApps();
const appsBox = boxes.updatesCenterApps;
assert.ok(appsBox.innerHTML.includes('class="uc-scroll"'), 'la liste est rendue dans .uc-scroll');
assert.ok(appsBox.innerHTML.includes('1 à mettre à jour · 1 apps'), 'le badge liste est frais');
assert.ok(boxes.updatesCenterHubCard.innerHTML.length === 0,
    'renderCenterApps seul ne touche pas la carte Hub');
appsBox._gens[appsBox._gens.length - 1].scrollTop = 250; // l'admin a scrolle
t.renderCenterApps(); // un sweep re-rend la liste
assert.ok(appsBox._gens.length >= 2, 'le .uc-scroll a bien été recréé (innerHTML)');
assert.equal(appsBox._gens[appsBox._gens.length - 1].scrollTop, 250,
    'la position de lecture est restaurée sur le nouveau nœud');

// — 2. Re-rendu coalescé : 1 rendu pour N demandes, les DEUX cartes.
const realSetTimeout = globalThis.setTimeout;
let scheduled = [];
globalThis.setTimeout = function (fn, ms) { scheduled.push({ fn: fn, ms: ms }); return 0; };
try {
    boxes.updatesCenterHubCard.innerHTML = '';
    appsBox.innerHTML = '';
    for (let i = 0; i < 5; i++) t.ucQueueCenterRender(); // rafale de sweep
    assert.equal(scheduled.length, 1, '5 demandes coalescées → 1 seul rendu programmé');
    assert.equal(scheduled[0].ms, 150, 'fenêtre de coalescing = 150 ms');
    scheduled[0].fn(); // exécution du rendu coalescé
    const hub = boxes.updatesCenterHubCard.innerHTML;
    assert.ok(hub.includes('1 / 1'), 'le KPI Hub suit la liste (1 / 1 — cohérence gauche/droite)');
    assert.ok(appsBox.innerHTML.includes('1 à mettre à jour · 1 apps'),
        'la liste est re-rendue (badge frais)');
    assert.ok(hub.includes('App A : v1.1.0 disponible'),
        'l\'alerte d\'app en attente suit la liste');
} finally {
    globalThis.setTimeout = realSetTimeout;
}

// ===== Tâche 7 : carte « Plan en attente d'approbation » + historique des refus =====
//
// Stubs du périmètre tâche 7 : admin-app-deploy.js est HORS harnais —
// _showPlanModal, watchJob/isWatchActive sont des enregistreurs ; api ne
// porte que getUpdateJob (file de comportements resolve/throw) ; showToast
// est enregistré (toast verbalisé d'échec de re-lecture).

const planModalCalls = [];
globalThis._showPlanModal = (view) => { planModalCalls.push(view); };
const watchCallsUi = [];
globalThis.watchJob = (view, opts) => {
    watchCallsUi.push({ view, opts });
    return Promise.resolve(null);
};
let watchActiveUi = false;
globalThis.isWatchActive = () => watchActiveUi;
const toastsUi = [];
globalThis.showToast = (title, body, tone) => toastsUi.push({ title, body, tone });
const apiCallsUi = [];
let apiJobQueue = []; // file : { view } | { throw }
globalThis.api = {
    getUpdateJob: async function (id) {
        apiCallsUi.push(id);
        const next = apiJobQueue.shift();
        if (next && next.throw) throw next.throw;
        return (next && next.view) || null;
    },
};

const pendBox = boxes.updatesCenterPending;
const histBox = boxes.updatesCenterHistory;

// Vue BRUTE du miroir (shape UpdateJobView) — ucPendingJobs porte des vues
// brutes : pendingRows (modèle pur) est appliqué au rendu, jamais avant.
const AWAITING_VIEW = {
    id: 'job-pending-1', kind: 'app', mode: 'update', subject: 'app-a',
    state: 'awaiting_approval', terminal: false,
    triggered_by: 'admin', awaiting_since: '2026-12-18T09:00:00',
    verdict: { from_version: '1.0.0', to_version: '1.1.0' },
};
// Job terminal REFUSÉ (refus de confirmation — verdict humain, pas un
// échec moteur ; l'état cancelled porterait sinon le libellé « Annulée »).
const REFUSED_JOB = {
    id: 'job-refused', kind: 'app', subject: 'app-a', state: 'cancelled',
    terminal: true, refused: true, finished_at: '2026-12-18T10:00:00',
};

function resetT7() {
    st.ucPendingJobs = [];
    st.ucActiveJobs = [];
    st.ucJobs = [];
    st.ucRefusedOpen = false;
    planModalCalls.length = 0;
    watchCallsUi.length = 0;
    toastsUi.length = 0;
    apiCallsUi.length = 0;
    apiJobQueue = [];
}

// — 1. Aucune attente, aucun refus → carte absente (HTML vide + d-none).
resetT7();
t.renderCenterPending();
assert.equal(pendBox.innerHTML, '', 'aucune donnée → carte absente (HTML vide)');
assert.equal(pendBox.classList.contains('d-none'), true,
    'aucune donnée → la carte est masquée (d-none)');

// — 2. Un plan en attente : carte VERBATIM + bouton « Voir le plan ».
resetT7();
st.ucPendingJobs = [AWAITING_VIEW];
t.renderCenterPending();
const pendingHtml = pendBox.innerHTML;
assert.equal(pendBox.classList.contains('d-none'), false, 'carte visible');
assert.ok(pendingHtml.includes('Plan en attente d\'approbation'),
    'titre verbatim de la carte');
assert.ok(pendingHtml.includes('À approuver'),
    'libellé du modèle (jobBadge — jamais en dur dans le rendu)');
assert.ok(pendingHtml.includes('hub-status-badge warn'),
    'pilule cockpit ucJobPillClass (warn)');
assert.ok(pendingHtml.includes('v1.0.0 → v1.1.0'),
    'versions from → to (ucVerLine)');
assert.ok(pendingHtml.includes('soumis par admin'), 'auteur verbatim');
assert.ok(pendingHtml.includes('en attente depuis'),
    'horodatage d\'attente verbatim');
assert.ok(pendingHtml.includes('data-action="showPendingPlan"'),
    'action de la ligne');
assert.ok(pendingHtml.includes('data-args="job-pending-1"'),
    'id du job en data-args');
assert.ok(pendingHtml.includes('Voir le plan'), 'libellé du bouton');

// — 3. Historique : refus → « Refusé » (pilule err), JAMAIS « Annulée » ;
//      sans le drapeau refused → « Annulée » inchangé.
resetT7();
st.ucJobs = [REFUSED_JOB];
t.renderCenterHistory();
const refusedHistHtml = histBox.innerHTML;
assert.ok(refusedHistHtml.includes('>Refusé</span>'),
    'refus → libellé « Refusé » sur la ligne d\'historique');
assert.ok(refusedHistHtml.includes('hub-status-badge err'),
    'refus → pilule err');
assert.ok(!refusedHistHtml.includes('Annulée'),
    'refus → « Annulée » ne doit PAS apparaître');
st.ucJobs = [Object.assign({}, REFUSED_JOB, { refused: false })];
t.renderCenterHistory();
const plainHistHtml = histBox.innerHTML;
assert.ok(plainHistHtml.includes('Annulée'),
    'sans refused → « Annulée » inchangé');
assert.ok(!plainHistHtml.includes('Refusé'),
    'sans refused → pas de « Refusé »');

// — 4. Repli « Historique des refus (N) » : absent à N = 0, présent sinon ;
//      ucToggleRefusedHistory bascule la liste (d-none, zéro animation).
resetT7();
t.renderCenterPending();
assert.ok(!pendBox.innerHTML.includes('Historique des refus'),
    'aucun refus → repli absent');
st.ucPendingJobs = [AWAITING_VIEW];
st.ucJobs = [REFUSED_JOB];
t.renderCenterPending();
assert.ok(pendBox.innerHTML.includes('Historique des refus (1)'),
    'un refus → repli avec compteur');
assert.ok(/class="uc-refused-list d-none"/.test(pendBox.innerHTML),
    'repli fermé par défaut (ucRefusedOpen false)');
t.ucToggleRefusedHistory(); // ouvre
assert.ok(/class="uc-refused-list"(?! d-none)/.test(pendBox.innerHTML),
    'bascule → liste dépliée (d-none retiré, re-render sobre)');
assert.ok(pendBox.innerHTML.includes('>Refusé</span>'),
    'les lignes de refus sont rendues dans le repli');
assert.ok(pendBox.innerHTML.includes('Historique complet : colonne de droite'),
    'ligne muette renvoyant vers la colonne de droite');
t.ucToggleRefusedHistory(); // referme
assert.ok(/class="uc-refused-list d-none"/.test(pendBox.innerHTML),
    're-bascule → liste repliée');

// — 5. showPendingPlan : vue FRAÎCHE (api.getUpdateJob) puis modale
//      consultable (_showPlanModal) avec la vue MAPPÉE (stateLabel).
resetT7();
apiJobQueue = [{ view: {
    id: 'job-pending-1', kind: 'app', subject: 'app-a',
    state: 'awaiting_approval', terminal: false,
    plan: { from_version: '1.0.0', to_version: '1.1.0' },
} }];
await t.showPendingPlan('job-pending-1');
assert.deepEqual(apiCallsUi, ['job-pending-1'], 'la vue fraîche est re-lue par id');
assert.equal(planModalCalls.length, 1, 'la modale consultable est ouverte');
assert.equal(planModalCalls[0].id, 'job-pending-1');
assert.equal(planModalCalls[0].stateLabel, 'À approuver',
    'vue mappée : stateLabel pré-calqué (badge d\'en-tête correct)');
assert.equal(planModalCalls[0].isAwaitingApproval, true,
    'vue mappée : drapeaux du modèle');

// Échec de la re-lecture : toast verbalisé, PAS de modale.
apiJobQueue = [{ throw: new Error('Job introuvable') }];
await t.showPendingPlan('ghost');
assert.equal(planModalCalls.length, 1, 'échec → pas de modale');
assert.equal(toastsUi.length, 1, 'échec → un toast');
assert.equal(toastsUi[0].title, 'Mise à jour');
assert.equal(toastsUi[0].body, 'Job introuvable');
assert.equal(toastsUi[0].tone, 'danger');

// — Re-accrochage silencieux (Review Focus 5) : un job actif de la fenêtre
// est suivi SANS modale au chargement ; un suivi en cours n'est pas doublé.
resetT7();
watchActiveUi = true;
st.ucActiveJobs = [{ id: 'job-pending-1', state: 'awaiting_approval',
    kind: 'app', subject: 'app-a' }];
t.ucReattachWatch();
assert.equal(watchCallsUi.length, 0, 'suivi en cours → pas de doublon');
watchActiveUi = false;
t.ucReattachWatch();
assert.equal(watchCallsUi.length, 1, 'job en attente → suivi ré-accroché');
assert.equal(watchCallsUi[0].opts.silent, true,
    'ré-accrochage SILENCIEUX (aucune modale au chargement)');
assert.equal(watchCallsUi[0].view.stateLabel, 'À approuver',
    'vue mappée avant le suivi');
watchCallsUi.length = 0;
st.ucActiveJobs = [{ id: 'job-host', state: 'blocked_host_step',
    kind: 'hub', subject: 'hub' }];
t.ucReattachWatch();
assert.equal(watchCallsUi.length, 1, 'blocked_host_step → second candidat');
assert.equal(watchCallsUi[0].view.id, 'job-host');
watchCallsUi.length = 0;
st.ucActiveJobs = [];
t.ucReattachWatch();
assert.equal(watchCallsUi.length, 0, 'rien à suivre → aucun appel');

console.log('updates-center-ui.mjs : tout est vert (ucPillClass 8 clés, ucJobPillClass '
    + '12 états + inconnu, ucPillHtml échappé, ucVerLine, ucAppCounters, '
    + 'scroll préservé, re-rendus coalescés Hub+Apps, carte « Plan en attente '
    + 'd\'approbation » verbatim, historique « Refusé »/« Annulée », repli des '
    + 'refus (d-none, zéro animation), showPendingPlan vue mappée, '
    + 'ré-accrochage silencieux du suivi)');
