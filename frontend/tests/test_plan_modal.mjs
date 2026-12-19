#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) de la MODALE DE PLAN du
 * suivi des mises à jour — modules/admin-app-deploy.js (_ensurePlanModal /
 * _showPlanModal / _planActionFailure / watchJob / isWatchActive), avec le
 * modèle RÉEL modules/updates-model.js (planRows, mapJobView,
 * pollShouldRun, planActionError — tâche 5).
 *
 * Contrats éprouvés (« jamais de cul-de-sac » + consultation ré-ouvrable,
 * tâche 6) :
 * 1. le footer de la modale de plan commence par un bouton « Fermer »
 *    (id=updatePlanClose, data-bs-dismiss=modal), AVANT « Annuler le
 *    job » — décision explicite OU consultation fermable, dans tous les
 *    contextes (l'instanciation reste statique : pas d'Échap ni de clic
 *    extérieur, la sortie de consultation passe par le bouton) ;
 * 2. Approuver réussit → hide() UNE fois + toast 'success' ;
 * 3. approve lève {status:409} ET la relecture du miroir rend un job
 *    terminal → hide() + loadUpdatesCenter() + toast 'info' — jamais de
 *    cul-de-sac sur un job déjà décidé par un autre admin ;
 * 4. approve lève {status:500} (transitoire) → PAS de hide(), bouton
 *    réactivé, toast 'danger', modale ouverte (comportement historique) ;
 * 5. watchJob(view, {silent:true}) → AUCUN show() enregistré,
 *    isWatchActive() vrai, planOpened déjà vrai (pas d'ouverture
 *    différée), secours 15 s armé (Task 5 temps réel : poll 5 s remplacé
 *    par l'event SSE update_job_changed) ; _jobTick passe l'ÉTAT du job à
 *    pollShouldRun (3 args — plafond 2 h levé pendant l'attente) ; sans
 *    silent : flux historique intact (show(), planOpened false) ;
 * 6. _showPlanModal deux fois de suite → UN seul #updatePlanModal dans
 *    le DOM, contenu REMPLACÉ (rafraîchi, jamais doublé) ;
 * 7. sortie de l'attente (awaiting_approval → running) : la fenêtre de
 *    suivi est RÉ-ARMÉE — pollShouldRun reçoit un elapsedMs petit au
 *    tick suivant et le suivi du soumetteur n'est PAS abandonné par le
 *    cap 2 h juste quand l'exécution démarre (incident 17/12).
 *
 * Pattern des autres scripts .mjs : chargement par eval indirect des
 * modules à globales, stub DOM minimal (registry getElementById,
 * makeElement avec classList/attrs/onclick ; les ids interrogés par le
 * module sont créés paresseusement — l'assertion porte sur le
 * COMPORTEMENT, pas sur le HTML injecté). bootstrap.Modal et les timers
 * sont stubbés (pas d'event loop : setInterval enregistre, ne tire
 * jamais). Stubs métier : api (approve/cancel/getUpdateJob/
 * listUpdateJobs pilotables par file), showToast, loadUpdatesCenter
 * (global du centre — branché par la tâche 7).
 *
 * Usage : node frontend/tests/test_plan_modal.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// ===== Stub DOM minimal =====

const registry = {}; // document.getElementById

function makeElement(id) {
    const el = {
        id: id || '',
        tagName: 'div',
        className: '',
        tabIndex: 0,
        textContent: '',
        innerHTML: '',
        disabled: false,
        onclick: null,
        scrollTop: 0,
        scrollHeight: 0,
        children: [],
        _classes: new Set(),
        _attrs: {},
        _byId: {},
        _listeners: {},
        style: {},
        classList: {
            add(...cls) { cls.forEach((c) => el._classes.add(c)); },
            remove(...cls) { cls.forEach((c) => el._classes.delete(c)); },
            contains(c) { return el._classes.has(c); },
            toggle(c) {
                if (el._classes.has(c)) el._classes.delete(c);
                else el._classes.add(c);
            },
        },
        setAttribute(k, v) { el._attrs[k] = String(v); },
        getAttribute(k) { return el._attrs[k] ?? null; },
        appendChild(child) {
            el.children.push(child);
            if (child && child.id) el._byId[child.id] = child;
            return child;
        },
        removeChild(child) {
            const i = el.children.indexOf(child);
            if (i >= 0) el.children.splice(i, 1);
            return child;
        },
        get childElementCount() { return el.children.length; },
        get firstChild() { return el.children[0] || null; },
        addEventListener(type, fn) {
            (el._listeners[type] = el._listeners[type] || []).push(fn);
        },
        // Les ids interrogés par le module existent dans SON template :
        // le stub les crée paresseusement, l'assertion porte sur le
        // COMPORTEMENT du module (textes, boutons, appels api), pas sur
        // le HTML qu'il injecte.
        querySelector(sel) {
            const m = /^#([A-Za-z][\w-]*)$/.exec(sel);
            if (!m) return null;
            if (!el._byId[m[1]]) el._byId[m[1]] = makeElement(m[1]);
            return el._byId[m[1]];
        },
        // Les champs de saisie du plan vivent dans l'innerHTML (non parsé
        // par le stub) : la lecture des valeurs rend [] — le handler
        // construit alors values={} ; le contrat éprouvé reste l'appel
        // api (job id + valeurs), pas la collecte DOM.
        querySelectorAll() { return []; },
    };
    return el;
}

const bodyEl = makeElement('body');
globalThis.document = {
    visibilityState: 'visible',
    getElementById(id_) { return registry[id_] || null; },
    createElement() { return makeElement(''); },
    body: bodyEl,
};
const bodyAppend = bodyEl.appendChild.bind(bodyEl);
bodyEl.appendChild = function (child) {
    if (child && child.id) registry[child.id] = child;
    return bodyAppend(child);
};

// ===== Timers : enregistrés, jamais tirés (pas d'event loop — sinon le
// processus ne s'arrêterait jamais ; aucun tick réel dans ce harnais). =====

let intervalSeq = 0;
const intervals = new Map(); // id → {fn, ms, cleared}
globalThis.setInterval = function (fn, ms) {
    intervalSeq += 1;
    const rec = { fn: fn, ms: ms, cleared: false };
    intervals.set(intervalSeq, rec);
    return intervalSeq;
};
globalThis.clearInterval = function (id) {
    const rec = intervals.get(id);
    if (rec) rec.cleared = true;
};

// ===== bootstrap.Modal : registre d'instances + enregistreurs =====

const modalInstances = new Map(); // élément → instance
let modalShowCount = 0;
globalThis.bootstrap = {
    Modal: {
        getOrCreateInstance(el, opts) {
            let inst = modalInstances.get(el);
            if (!inst) {
                inst = {
                    opts: null,
                    shown: false,
                    showCount: 0,
                    hideCount: 0,
                    show() { inst.shown = true; inst.showCount += 1; modalShowCount += 1; },
                    hide() { inst.shown = false; inst.hideCount += 1; },
                };
                modalInstances.set(el, inst);
            }
            if (opts) inst.opts = opts; // options passées à l'ouverture
            return inst;
        },
    },
};

globalThis.escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
globalThis.escapeAttr = globalThis.escapeHtml;

const toasts = [];
globalThis.showToast = (title, body, tone) => toasts.push({ title, body, tone });

// loadUpdatesCenter : global de modules/updates-center.js (la tâche 7
// branchera le centre ; ici simple enregistreur).
let centerReloads = 0;
globalThis.loadUpdatesCenter = () => { centerReloads += 1; };

// ===== api : comportements pilotables par file =====

const apiCalls = [];
const queues = { approve: [], cancel: [], getJob: [], listJobs: [] };
function shiftOr(queue, fallback) {
    return queue.length ? queue.shift() : fallback;
}
globalThis.api = {
    // {reject} lève ; toute autre valeur = réponse (ici inutilisée).
    approveUpdateJob: async function (id, values) {
        apiCalls.push({ fn: 'approveUpdateJob', id: id, values: values });
        const next = shiftOr(queues.approve, {});
        if (next && next.reject) throw next.reject;
        return next;
    },
    cancelUpdateJob: async function (id) {
        apiCalls.push({ fn: 'cancelUpdateJob', id: id });
        const next = shiftOr(queues.cancel, {});
        if (next && next.reject) throw next.reject;
        return next;
    },
    // Vue BRUTE du miroir ; sans comportement posé : job actif neutre
    // (queued) — jamais terminal, jamais en attente.
    getUpdateJob: async function (id) {
        apiCalls.push({ fn: 'getUpdateJob', id: id });
        const next = shiftOr(queues.getJob, null);
        if (next && next.reject) throw next.reject;
        return next || { id: id, state: 'queued', step: null };
    },
    listUpdateJobs: async function (params) {
        apiCalls.push({ fn: 'listUpdateJobs', params: params });
        const next = shiftOr(queues.listJobs, { jobs: [] });
        if (next && next.reject) throw next.reject;
        return next;
    },
    // Journal : rien à lire dans le harnais (échec silencieux côté module).
    updateJobLog: async function () { throw new Error('journal absent'); },
};

// ===== Chargement des modules (eval indirect → globales) =====

const modulesDir = join(dirname(fileURLToPath(import.meta.url)),
    '..', 'public', 'js', 'modules');
const modelSrc = readFileSync(join(modulesDir, 'updates-model.js'), 'utf8');
const deploySrc = readFileSync(join(modulesDir, 'admin-app-deploy.js'), 'utf8');

// hub-events.js est chargé par index.html AVANT les modules porteurs
// (admin-app-deploy.js s'abonne à sse:update_job_changed au top-level,
// Task 5 temps réel) : le harnais fournit le bus minimal.
globalThis.HubEvents = globalThis.HubEvents
    || { on() { return () => {}; }, off() {}, emit() {} };

(0, eval)(modelSrc);
assert.equal(typeof globalThis.planActionError, 'function',
    'planActionError doit être exposée par updates-model.js (tâche 5)');

// Espion sur pollShouldRun (réel, du modèle) : enregistre les arguments
// pour épingle le passage de l'ÉTAT par _jobTick (3ᵉ arg).
const pollCalls = [];
const realPollShouldRun = globalThis.pollShouldRun;
globalThis.pollShouldRun = function (...args) {
    pollCalls.push(args);
    return realPollShouldRun.apply(null, args);
};

// Le greffon est appendu au MÊME eval que admin-app-deploy.js : il voit
// les liaisons `let` internes (_jobWatch) et expose l'API éprouvée.
(0, eval)(deploySrc + `
;globalThis.__adTest = {
    _ensurePlanModal: _ensurePlanModal,
    _showPlanModal: _showPlanModal,
    _planActionFailure: _planActionFailure,
    watchJob: watchJob,
    isWatchActive: isWatchActive,
    __getWatch: function () { return _jobWatch; },
};`);

const { _ensurePlanModal, _showPlanModal, _planActionFailure,
        watchJob, isWatchActive, __getWatch } = globalThis.__adTest;
assert.equal(typeof _ensurePlanModal, 'function',
    '_ensurePlanModal doit être une fonction après chargement du module');
assert.equal(typeof _showPlanModal, 'function',
    '_showPlanModal doit être une fonction après chargement du module');
assert.equal(typeof _planActionFailure, 'function',
    '_planActionFailure doit être une fonction après chargement du module');
assert.equal(typeof watchJob, 'function',
    'watchJob doit être une fonction après chargement du module');
assert.equal(typeof isWatchActive, 'function',
    'isWatchActive doit être une fonction (global, consommé par la tâche 7)');

// ===== Helpers de test =====

function planParts() {
    const el = registry['updatePlanModal'];
    assert.ok(el, 'la modale de plan existe dans le document');
    return {
        el: el,
        instance: modalInstances.get(el),
        rows: el.querySelector('#updatePlanRows'),
        inputs: el.querySelector('#updatePlanInputs'),
        approve: el.querySelector('#updatePlanApprove'),
        cancel: el.querySelector('#updatePlanCancel'),
    };
}

function resetState() {
    apiCalls.length = 0;
    Object.keys(queues).forEach((k) => { queues[k].length = 0; });
    toasts.length = 0;
    centerReloads = 0;
    pollCalls.length = 0;
    modalShowCount = 0;
    // DOM propre : les modales des cas précédents sont retirées (le
    // module recrée _ensurePlanModal sur getElementById → null).
    Object.keys(registry).forEach((k) => { delete registry[k]; });
    bodyEl.children.length = 0;
    bodyEl._byId = {};
}

function flush() {
    // Un tour de boucle macrotâche : tous les microtasks en attente
    // (chaînes d'await du tick) sont drainés avant le callback.
    return new Promise((resolve) => setImmediate(resolve));
}

// Vue BRUTE du miroir (shape UpdateJobView) — mapJobView RÉEL par-dessus.
function rawView(id, patch) {
    return Object.assign({
        id: id, kind: 'app', mode: 'update', subject: 'inventaire',
        state: 'awaiting_approval', step: 'env',
        plan: { from_version: '1.0.0', to_version: '1.1.0' },
        awaiting_since: '2026-12-18T10:00:00',
    }, patch || {});
}
function mappedView(id, patch) { return mapJobView(rawView(id, patch)); }

// ===== 1. « Jamais de cul-de-sac » : bouton Fermer en tête de footer =====

resetState();
{
    const html = _ensurePlanModal().innerHTML;
    const CLOSE = '<button type="button" class="btn btn-secondary" '
        + 'data-bs-dismiss="modal" id="updatePlanClose">Fermer</button>';
    assert.ok(html.indexOf(CLOSE) >= 0,
        'le footer porte le bouton « Fermer » (id=updatePlanClose, '
        + 'data-bs-dismiss=modal)');
    assert.ok(html.indexOf('id="updatePlanClose"')
        < html.indexOf('id="updatePlanCancel"'),
        'Fermer est en PREMIER du footer — avant « Annuler le job »');
    // Le contrat décision/consultation : l'instanciation reste statique
    // (pas d'Échap, pas de clic extérieur) — la consultation se ferme au
    // bouton, la décision passe par Approuver / Annuler le job.
    _showPlanModal(mappedView('job-pin'));
    assert.deepEqual(modalInstances.get(registry['updatePlanModal']).opts,
        { backdrop: 'static', keyboard: false },
        'instanciation statique inchangée (décision explicite OU '
        + 'consultation fermable au bouton)');
}

// ===== 2. Approuver réussit → hide() une fois + toast 'success' =====

resetState();
_showPlanModal(mappedView('job-2'));
{
    const p = planParts();
    assert.equal(p.instance.shown, true, 'la modale de plan est montrée');
    queues.approve.push({}); // 202 : résolve
    await p.approve.onclick(); // le handler est async : on attend sa fin
    assert.equal(p.instance.shown, false, 'la modale est fermée');
    assert.equal(p.instance.hideCount, 1, 'hide() UNE seule fois');
    assert.equal(apiCalls.filter((c) => c.fn === 'approveUpdateJob').length, 1,
        'une seule soumission approve');
    assert.deepEqual(apiCalls[0].values, {},
        'aucune valeur saisie (pas de clé manquante dans ce plan)');
    assert.equal(toasts.length, 1, 'un seul toast');
    assert.equal(toasts[0].tone, 'success');
    assert.ok(toasts[0].body.indexOf('approuvé') >= 0);
    assert.equal(centerReloads, 0,
        'succès : pas de rafraîchissement du centre ici (le suivi s\'en charge)');
}

// ===== 3. 409 + job terminal → hide() + centre rafraîchi + toast 'info' =====

resetState();
_showPlanModal(mappedView('job-3'));
{
    const p = planParts();
    const conflict = new Error('Conflit : décision déjà enregistrée');
    conflict.status = 409;
    queues.approve.push({ reject: conflict });
    // Relecture du miroir : le job a été décidé entre-temps (annulé par
    // un autre admin) — vue fraîche TERMINALE.
    queues.getJob.push({ id: 'job-3', subject: 'inventaire',
                         state: 'cancelled', terminal: true });
    await p.approve.onclick();
    assert.equal(p.instance.shown, false,
        'job DÉCIDÉ (409 + terminal) : la modale se ferme — jamais de '
        + 'cul-de-sac');
    assert.equal(p.instance.hideCount, 1);
    assert.ok(apiCalls.some((c) => c.fn === 'getUpdateJob'),
        'le miroir est relu avant de décider de fermer');
    assert.equal(centerReloads, 1, 'le centre de mises à jour est rafraîchi');
    assert.equal(toasts.length, 1, 'un seul toast (info — pas de toast danger)');
    assert.equal(toasts[0].tone, 'info');
    assert.ok(toasts[0].body.indexOf('autre admin') >= 0);
}

// ===== 4. 500 (transitoire) → PAS de hide(), toast 'danger' =====

resetState();
_showPlanModal(mappedView('job-4'));
{
    const p = planParts();
    const boom = new Error('Erreur interne du Hub');
    boom.status = 500;
    queues.approve.push({ reject: boom });
    // Relecture : le job est TOUJOURS en attente (personne n'a décidé).
    queues.getJob.push({ id: 'job-4', subject: 'inventaire',
                         state: 'awaiting_approval',
                         awaiting_since: '2026-12-18T10:00:00' });
    await p.approve.onclick();
    assert.equal(p.instance.shown, true,
        'erreur transitoire : la modale reste OUVERTE (comportement historique)');
    assert.equal(p.instance.hideCount, 0, 'aucun hide()');
    assert.equal(centerReloads, 0, 'pas de rafraîchissement du centre');
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].tone, 'danger');
    assert.equal(toasts[0].body, 'Erreur interne du Hub',
        'le message de l\'erreur est toasté verbatim');
    assert.equal(p.approve.disabled, false,
        'bouton réactivé : la décision reste possible (pas de cul-de-sac)');
}

// ===== 5. watchJob silencieux vs flux historique =====

resetState();
{
    const raw = rawView('job-5');
    queues.listJobs.push({ jobs: [raw] }); // tick immédiat : toujours en attente
    const showsBefore = modalShowCount;
    watchJob(mapJobView(raw), { silent: true });
    await flush();
    assert.equal(isWatchActive(), true,
        'suivi actif (isWatchActive, consommé par la tâche 7)');
    assert.equal(modalShowCount, showsBefore,
        'AUCUN show() enregistré — ni modale de suivi ni modale de plan');
    assert.equal(registry['updatePlanModal'], undefined,
        'la modale de plan n\'est pas ouverte');
    assert.equal(__getWatch().planOpened, true,
        'planOpened initialisé à vrai : pas d\'ouverture différée au tick');
    assert.equal(intervals.get(intervalSeq).ms, 15000,
        'secours armé à 15 s (JOB_POLL_MS — Task 5 temps réel : le '
        + 'temps réel vient de l\'event SSE update_job_changed)');
    assert.equal(pollCalls.length, 1, 'un tick immédiat');
    assert.equal(pollCalls[0].length, 3,
        'pollShouldRun appelé à 3 args : visibilité, durée, ÉTAT');
    assert.equal(pollCalls[0][2], 'awaiting_approval',
        'l\'état du job est passé au modèle (plafond 2 h levé pendant '
        + 'l\'attente)');

    // Flux historique (sans silent) : inchangé — show(), planOpened faux.
    const showsMid = modalShowCount;
    const silentInterval = intervalSeq;
    watchJob(mappedView('job-5b', { state: 'queued', step: null, plan: null }));
    assert.equal(modalShowCount, showsMid + 1,
        'flux historique : la modale de suivi est montrée');
    assert.equal(isWatchActive(), true);
    assert.equal(__getWatch().planOpened, false,
        'sans silent : ouverture de plan différée inchangée');
    assert.equal(intervals.get(silentInterval).cleared, true,
        'le nouveau suivi remplace l\'ancien (_endWatch)');
    await flush();
    assert.equal(registry['updatePlanModal'], undefined,
        'job queued : pas de modale de plan au tick');
}

// ===== 6. _showPlanModal ×2 → UN seul élément, contenu remplacé =====

resetState();
_showPlanModal(mappedView('job-7',
    { plan: { from_version: '1.0.0', to_version: '1.2.3' } }));
_showPlanModal(mappedView('job-7',
    { plan: { from_version: '1.0.0', to_version: '2.0.0' } }));
{
    const copies = bodyEl.children.filter(
        (c) => c && c.id === 'updatePlanModal');
    assert.equal(copies.length, 1,
        'UN seul #updatePlanModal dans le DOM (jamais doublé)');
    const p = planParts();
    assert.ok(p.rows.innerHTML.indexOf('2.0.0') >= 0,
        'contenu REMPLACÉ : le plan du second appel est affiché');
    assert.ok(p.rows.innerHTML.indexOf('1.2.3') < 0,
        'l\'ancien plan ne traîne pas');
    assert.equal(p.instance.showCount, 2,
        'la modale est ré-affichée (consultation ré-ouvrable)');
    assert.equal(p.instance.shown, true);
}

// ===== 7. Sortie de l'attente : fenêtre de suivi RÉ-ARMÉE (incident 17/12)

resetState();
{
    // Watch silencieux posé sur un job en attente, fenêtre (> 2 h) déjà
    // consommée : le seed décale startedAt APRÈS le premier tick (pendant
    // l'attente le plafond est levé — le temps y passe sans tuer le suivi,
    // mais il ne doit pas non plus le tuer à la SORTIE de l'attente).
    const raw = rawView('job-8');
    queues.listJobs.push({ jobs: [raw] });
    watchJob(mapJobView(raw), { silent: true });
    await flush();
    const watchTimer = intervalSeq; // l'intervalle du watch courant
    assert.equal(intervals.get(watchTimer).cleared, false, 'watch armé');
    __getWatch().startedAt = Date.now() - 3 * 60 * 60 * 1000; // > cap 2 h

    // Tick 2 : le job SORT de l'attente (approuvé → running). Ce tick
    // consomme légitimement l'ANCIENNE fenêtre (pollShouldRun est appelé
    // avant le mapping, l'état y est encore l'attente : plafond levé) —
    // le RÉ-ARMEMENT se lit au tick suivant.
    queues.listJobs.push({ jobs: [rawView('job-8',
        { state: 'running', step: 'switch' })] });
    intervals.get(watchTimer).fn(); // tick manuel (timers muets du harnais)
    await flush();
    assert.equal(isWatchActive(), true,
        'suivi toujours actif à la sortie de l\'attente');
    assert.equal(__getWatch().lastState, 'running',
        'la transition d\'état est enregistrée');

    // Tick 3 : la fenêtre doit avoir REPARTI à la sortie de l'attente —
    // sinon le cap 2 h tue le suivi du soumetteur juste quand l'exécution
    // démarre (scénario incident 17/12).
    pollCalls.length = 0;
    queues.listJobs.push({ jobs: [rawView('job-8',
        { state: 'running', step: 'switch' })] });
    intervals.get(watchTimer).fn();
    await flush();
    assert.equal(pollCalls.length, 1, 'pollShouldRun a laissé passer ce tick');
    assert.ok(pollCalls[0][1] < 60 * 1000,
        'elapsedMs PETIT — fenêtre ré-armée (reçu : ' + pollCalls[0][1] + ' ms)');
    assert.equal(isWatchActive(), true,
        'le suivi du soumetteur n\'est PAS abandonné à l\'approbation');
    assert.equal(toasts.filter((t) => t.title === 'Suivi arrêté').length, 0,
        'aucun toast d\'abandon « Suivi arrêté »');
}

console.log('test_plan_modal.mjs : tout est vert (Fermer en tête de footer — '
    + 'jamais de cul-de-sac ; approuvé → hide() une fois + toast success ; '
    + '409 + job terminal → hide() + centre rafraîchi + toast info ; erreur '
    + 'transitoire → modale ouverte + toast danger + bouton réactivé ; '
    + 'watchJob silencieux sans aucun show() avec isWatchActive et '
    + 'planOpened vrai, flux historique intact, état passé à pollShouldRun ; '
    + 'modale de plan unique et rafraîchie à la réouverture ; sortie de '
    + 'l\'attente → fenêtre de suivi ré-armée, suivi jamais abandonné)');
