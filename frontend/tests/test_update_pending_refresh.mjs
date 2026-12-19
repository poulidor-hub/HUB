#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) du fix « plan figé »
 * (plan 2026-12-18, Task 2) :
 *
 *  1. refreshCenterPending (updates-center.js) recharge la SEULE fenêtre
 *     ACTIVE du miroir ({active:1}) et met à jour ucActiveJobs/ucPendingJobs
 *     (même filtre awaiting_approval que loadUpdatesCenter) — re-render de
 *     la carte « Plan en attente » no-op sûr si le DOM est absent.
 *  2. withCenterFinishBridge (admin-app-deploy.js) : opts portant déjà un
 *     onFinish fonction rendu TEL QUEL (les suivis DU centre ne doublent
 *     jamais ucFinishWatch — Review Focus 2) ; sinon pont onFinish qui
 *     appelle le VRAI ucFinishWatch au SEUL verdict (job terminal) — effet
 *     observable : api.checkUpdate(subject, true) appelé exactement une
 *     fois pour un job terminal, jamais pour un job non terminal.
 *
 * Pattern des tests existants : eval indirect des modules à globales +
 * shim évalué dans le même scope. Timers INERTES (setInterval enregistre,
 * ne tire jamais — aucun tick réel : le processus ne peut pas hang) ;
 * DOM absent (getElementById → null : tous les rendus du centre sont
 * no-op sûrs) ; api pilotable (fenêtre ACTIVE configurable, checkUpdate
 * enregistreur).
 *
 * Usage : node frontend/tests/test_update_pending_refresh.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// ===== Stubs d'environnement =====

globalThis.escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
globalThis.escapeAttr = globalThis.escapeHtml;
globalThis.hubIcon = (name) => '<i class="bi bi-' + String(name) + '"></i>';
// DOM absent : renderCenterPending / renderUpdatesCenter sont no-op sûrs —
// l'assertion porte sur les CACHES (ucActiveJobs / ucPendingJobs).
globalThis.document = { getElementById: () => null };
globalThis.showToast = () => {};
globalThis.bootstrap = {
    Modal: { getOrCreateInstance: () => ({ show() {}, hide() {} }) },
};

// Timers inerts : watchJob/loadUpdatesCenter ne doivent ARMER aucun
// intervalle dans ce harnais (et un éventuel timer ne tirerait jamais —
// pas de boucle d'événements retenue).
let intervalSeq = 0;
const intervals = new Map();
globalThis.setInterval = function (fn, ms) {
    intervalSeq += 1;
    intervals.set(intervalSeq, { fn, ms, cleared: false });
    return intervalSeq;
};
globalThis.clearInterval = function (id) {
    const rec = intervals.get(id);
    if (rec) rec.cleared = true;
};

// api : fenêtre ACTIVE pilotable + checkUpdate enregistreur. Les autres
// sources du centre échouent ou renvoient vide : le rechargement complet
// déclenché par ucFinishWatch ne doit rien inventer ni rien armer.
const checkUpdateCalls = []; // [[subject, refresh], ...]
let activeWindow = { jobs: [] };
globalThis.api = {
    listUpdateJobs: async (params) => (params && params.active)
        ? activeWindow
        : { jobs: [] }, // fenêtre historique ({limit:30}) vide
    checkUpdate: async (subject, refresh) => {
        checkUpdateCalls.push([subject, refresh]);
        return null; // pas d'objet → pas de ucQueueCenterRender (setTimeout)
    },
    getUpdatesStatus: async () => { throw new Error('harnais : statut indisponible'); },
    getAllApps: async () => [],
    getAppUpdateInfo: async () => ({ can_rollback: false, rollback_target: null }),
    getUpdateJob: async () => { throw new Error('harnais : getUpdateJob inattendu'); },
    updateJobLog: async () => ({ lines: [], next_offset: 0 }),
};

// ===== Chargement des modules (eval indirect → globales) =====

const modulesDir = join(dirname(fileURLToPath(import.meta.url)),
    '..', 'public', 'js', 'modules');
const modelSrc = readFileSync(join(modulesDir, 'updates-model.js'), 'utf8');
const centerSrc = readFileSync(join(modulesDir, 'updates-center.js'), 'utf8');
const deploySrc = readFileSync(join(modulesDir, 'admin-app-deploy.js'), 'utf8');

// hub-events.js est chargé par index.html AVANT les modules porteurs
// (admin-app-deploy.js et updates-center.js s'abonnent à
// sse:update_job_changed au top-level, Task 5 temps réel) : le harnais
// fournit le bus minimal.
globalThis.HubEvents = globalThis.HubEvents
    || { on() { return () => {}; }, off() {}, emit() {} };

(0, eval)(modelSrc);
(0, eval)(centerSrc + `
;// Rouge (avant implémentation) : typeof → undefined, jamais une
// ReferenceError au chargement du shim.
;globalThis.__pendingRefreshTest = {
    refreshCenterPending: (typeof refreshCenterPending !== 'undefined')
        ? refreshCenterPending : undefined,
    getPendingJobs: () => ucPendingJobs,
    getActiveJobs: () => ucActiveJobs,
};`);
const pending = globalThis.__pendingRefreshTest;

// ===== Assert 1 (rouge) : refreshCenterPending existe =====

assert.equal(typeof pending.refreshCenterPending, 'function',
    'refreshCenterPending doit être une fonction (fix plan figé, Task 2)');

// ===== Assert 2 : fenêtre ACTIVE rechargée → caches + filtre awaiting =====

activeWindow = { jobs: [{ id: 'j1', kind: 'app', subject: 'app1',
    state: 'awaiting_approval' }] };
await pending.refreshCenterPending();
assert.equal(pending.getPendingJobs().length, 1,
    'ucPendingJobs rechargé (même filtre state === awaiting_approval que loadUpdatesCenter)');
assert.equal(pending.getActiveJobs().length, 1,
    'ucActiveJobs rechargé depuis la fenêtre ACTIVE ({active:1, limit:20})');

// ===== Chargement du module de suivi (pont verdict → centre) =====

(0, eval)(deploySrc + `
;globalThis.__deployBridgeTest = {
    withCenterFinishBridge: (typeof withCenterFinishBridge !== 'undefined')
        ? withCenterFinishBridge : undefined,
    watchJob: watchJob,
    isWatchActive: isWatchActive,
    _endWatch: _endWatch,
    getJobWatch: () => _jobWatch,
};`);
const bridging = globalThis.__deployBridgeTest;

// ===== Assert 3 (rouge) : withCenterFinishBridge existe =====

assert.equal(typeof bridging.withCenterFinishBridge, 'function',
    'withCenterFinishBridge doit être une fonction (pont verdict → centre)');

// ===== Assert 4 : onFinish fourni → opts TEL QUEL (jamais de pont) =====

{
    const onFinish = function () {};
    const opts = { onFinish, silent: true };
    const bridged = bridging.withCenterFinishBridge(opts);
    assert.equal(bridged, opts,
        'onFinish déjà fonction : opts rendu TEL QUEL (même référence)');
    assert.equal(bridged.onFinish, onFinish,
        'onFinish fourni conservé — jamais de pont (pas de double ucFinishWatch)');
}

// ===== Assert 5 : pont → VRAI ucFinishWatch au verdict (effet observable) =====

{
    activeWindow = { jobs: [] }; // aucun ré-attachement possible, pas de timer
    checkUpdateCalls.length = 0;
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const bridge = bridging.withCenterFinishBridge({});
    const jobTerminal = { id: 'x', terminal: true, subject: 'app1',
        isSuccess: true, kind: 'app' };
    bridge.onFinish(jobTerminal);
    await flush();
    await flush();
    assert.equal(checkUpdateCalls.length, 1,
        'job terminal → le pont appelle le VRAI ucFinishWatch : checkUpdate 1×');
    assert.deepEqual(checkUpdateCalls[0], ['app1', true],
        'checkUpdate(subject, refresh=true) — re-check du sujet au verdict');
    bridge.onFinish({ id: 'x', subject: 'app1' }); // NON terminal
    await flush();
    await flush();
    assert.equal(checkUpdateCalls.length, 1,
        'job non terminal → le pont n\'appelle PAS ucFinishWatch (0×)');
    // Hygiène : aucun suivi résiduel, aucun timer armé (le harnais ne hang pas).
    if (bridging.getJobWatch()) bridging._endWatch(bridging.getJobWatch(), null);
    assert.equal(bridging.isWatchActive(), false, 'aucun suivi résiduel');
    assert.equal(intervals.size, 0,
        'aucun setInterval armé (aucun ré-attachement dans ce harnais)');
}

console.log('OK — test_update_pending_refresh : refreshCenterPending recharge la fenêtre ACTIVE '
    + '(ucActiveJobs/ucPendingJobs, filtre awaiting_approval) ; withCenterFinishBridge rend opts '
    + 'tel quel quand onFinish existe et ponte sinon vers le VRAI ucFinishWatch au seul verdict '
    + '(checkUpdate 1× terminal / 0× non terminal), zéro timer résiduel.');
