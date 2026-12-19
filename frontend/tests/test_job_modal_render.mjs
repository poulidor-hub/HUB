#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) du rendu de la modale de
 * suivi de job (admin-app-deploy.js — _renderJobModal / _ensureJobModal /
 * _jobTick) avec le modèle RÉEL (updates-model.js : mapJobView, stepLabel,
 * pollShouldRun) — plan 2026-12-18, Task 4.
 *
 * Problème : la modale de suivi est réécrite à chaque tick (5 s) SANS
 * diffing, modale fermée comprise — la saisie dans les Réglages de la
 * fiche perd caractères et focus (Review Focus 4). Contrat fixé :
 *  A. modale cachée (sans classe show) → ZÉRO écriture DOM dans
 *     jobWatchStatus/jobWatchActions ; la vue est seulement gardée
 *     (w.lastJob) ;
 *  B. modale visible + même état/étape au tick suivant → le titre et
 *     #jobWatchStatus sont réécrits, #jobWatchActions NON (clé de rendu
 *     state|step inchangée — boutons et listeners survivent au poll) ;
 *  C. changement d'étape → actions réécrites EXACTEMENT une fois ;
 *  D. shown.bs.modal après un tick caché → rendu FORCÉ à la dernière
 *     vue connue (w.lastJob), zone d'actions comprise (clé remise à null).
 *
 * Pattern des autres tests : eval indirect des modules à globales + shim
 * __jobModalTest. DOM factice à éléments enregistreurs (compteurs
 * d'écritures textContent/innerHTML ; classList.contains('show') piloté
 * par un drapeau visible) ; timers INERTES tirés à la main (aucun tick
 * réel — le processus ne peut pas hang) ; chaque watch est nettoyé via
 * _endWatch(getJobWatch(), null) et aucun intervalle résiduel ne
 * subsiste en fin de test.
 *
 * Usage : node frontend/tests/test_job_modal_render.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// ===== DOM factice : éléments enregistreurs =====

const registry = {}; // document.getElementById

function makeRecorderEl(id) {
    const el = {
        id: id || '',
        tagName: 'div',
        className: '',
        disabled: false,
        children: [],
        _byId: {},
        _listeners: {},
        _attrs: {},
        _writes: { textContent: 0, innerHTML: 0 },
        _text: '',
        _html: '',
        _visible: false, // classe « show » simulée (modale cachée par défaut)
        style: {},
        classList: {
            add() {}, remove() {}, toggle() {},
            contains(c) { return c === 'show' ? el._visible : false; },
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
        addEventListener(type, fn) { el._listeners[type] = fn; },
        // Seuls les ids du TEMPLATE de la modale sont servies (lazy) avec
        // compteur d'écritures ; les boutons recheck/resume n'existent
        // pas (actions '' → aucun listener à poser dans ce harnais).
        querySelector(sel) {
            const m = /^#([A-Za-z][\w-]*)$/.exec(sel);
            if (!m) return null;
            const seeded = ['jobWatchTitle', 'jobWatchStatus', 'jobWatchActions'];
            if (!seeded.includes(m[1])) return null;
            if (!el._byId[m[1]]) el._byId[m[1]] = makeRecorderEl(m[1]);
            return el._byId[m[1]];
        },
        querySelectorAll() { return []; },
    };
    Object.defineProperty(el, 'textContent', {
        get() { return el._text; },
        set(v) { el._writes.textContent += 1; el._text = String(v == null ? '' : v); },
    });
    Object.defineProperty(el, 'innerHTML', {
        get() { return el._html; },
        set(v) { el._writes.innerHTML += 1; el._html = String(v == null ? '' : v); },
    });
    return el;
}

const bodyEl = makeRecorderEl('body');
const bodyAppend = bodyEl.appendChild.bind(bodyEl);
bodyEl.appendChild = function (child) {
    if (child && child.id) registry[child.id] = child;
    return bodyAppend(child);
};

globalThis.document = {
    visibilityState: 'visible',
    getElementById(id_) { return registry[id_] || null; },
    createElement() { return makeRecorderEl(''); },
    body: bodyEl,
};
// Journal du suivi : le <pre> vidé à chaque watchJob (écriture attendue,
// hors périmètre des asserts status/actions).
registry['jobWatchLog'] = makeRecorderEl('jobWatchLog');

// ===== Timers inertes (tirés à la main — jamais par la boucle) =====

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
/** Tick manuel du watch courant (pattern test_plan_modal — harnais muet). */
function fireTick() {
    const rec = intervals.get(intervalSeq);
    assert.ok(rec && !rec.cleared, 'un watch armé doit exister pour tick()');
    rec.fn();
}

// ===== Stubs d'environnement =====

globalThis.escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
globalThis.escapeAttr = globalThis.escapeHtml;
globalThis.showToast = () => {};
globalThis.bootstrap = {
    Modal: { getOrCreateInstance: () => ({ show() {}, hide() {} }) },
};

// api : miroir pilotable (la vue servie au tick change par scénario).
const jobVue1 = { id: 'j1', kind: 'app', mode: 'update', subject: 'app1',
    state: 'running', step: 'env' };
const jobVue2 = { id: 'j1', kind: 'app', mode: 'update', subject: 'app1',
    state: 'running', step: 'build' };
let mirrorJobs = [jobVue1];
globalThis.api = {
    listUpdateJobs: async () => ({ jobs: mirrorJobs }),
    getUpdateJob: async (id) => mirrorJobs.find((j) => j.id === id)
        || { id, state: 'running', step: null },
    updateJobLog: async () => ({ lines: [], next_offset: 0 }), // journal vide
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
(0, eval)(deploySrc + `
;globalThis.__jobModalTest = {
    watchJob: watchJob,
    _jobTick: _jobTick,
    _endWatch: _endWatch,
    getJobWatch: () => _jobWatch,
};`);
const jt = globalThis.__jobModalTest;

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Références des zones éprouvées (la modale est créée au 1er watchJob). */
function modalParts() {
    const modal = registry['updateJobModal'];
    assert.ok(modal, 'la modale de suivi existe dans le document');
    return {
        modal,
        shown: modal._listeners['shown.bs.modal'],
        status: modal.querySelector('#jobWatchStatus'),
        actions: modal.querySelector('#jobWatchActions'),
    };
}

// ===== A. Modale cachée → ZÉRO écriture DOM =====

{
    // 1er watchJob : la modale de suivi est créée à la volée — CACHÉE
    // par défaut (sans classe show), c'est exactement le scénario A.
    jt.watchJob(mapJobView(jobVue1), {});
    await flush(); // tick immédi : caché → aucune écriture attendue
    const p = modalParts();
    assert.equal(p.modal._visible, false,
        'A — la modale de suivi est cachée (sans classe show)');
    assert.equal(p.status._writes.innerHTML + p.status._writes.textContent, 0,
        'A — modale cachée : ZÉRO écriture dans #jobWatchStatus (poll 5 s muet)');
    assert.equal(p.actions._writes.innerHTML + p.actions._writes.textContent, 0,
        'A — modale cachée : ZÉRO écriture dans #jobWatchActions');
    assert.ok(jt.getJobWatch() && jt.getJobWatch().lastJob
        && jt.getJobWatch().lastJob.step === 'env',
        'A — la vue du job est gardée (w.lastJob) pour le rendu à la réouverture');
    jt._endWatch(jt.getJobWatch(), null); // cleanup du timer
}

// ===== B. Visible + même état/étape → status réécrit, actions STABLES =====

{
    modalParts().modal._visible = true;
    jt.watchJob(mapJobView(jobVue1), {}); // rendu initial : actions réécrites (nouveau watch)
    await flush();
    const p = modalParts();
    const s1 = p.status._writes.innerHTML;
    const a1 = p.actions._writes.innerHTML;
    assert.ok(a1 >= 1, 'B — rendu initial visible : actions posées une première fois');
    fireTick(); await flush(); // tick suivant : MÊME état/étape
    assert.equal(p.status._writes.innerHTML, s1 + 1,
        'B — tick identique : #jobWatchStatus réécrit (compteur refresh, sans risque)');
    assert.equal(p.actions._writes.innerHTML, a1,
        'B — tick identique : #jobWatchActions PAS réécrit (clé state|step inchangée)');
    fireTick(); await flush(); // encore un tick identique
    assert.equal(p.actions._writes.innerHTML, a1,
        'B — les écritures d\'actions restent stables au fil des ticks identiques');
    jt._endWatch(jt.getJobWatch(), null);
}

// ===== C. Changement d'étape → actions réécrites EXACTEMENT 1× =====

{
    modalParts().modal._visible = true;
    mirrorJobs = [jobVue1];
    jt.watchJob(mapJobView(jobVue1), {});
    await flush();
    const p = modalParts();
    const a2 = p.actions._writes.innerHTML;
    mirrorJobs = [jobVue2]; // le job passe à l'étape build
    fireTick(); await flush();
    assert.equal(p.actions._writes.innerHTML, a2 + 1,
        'C — changement d\'étape : actions réécrites EXACTEMENT 1×');
    fireTick(); await flush();
    assert.equal(p.actions._writes.innerHTML, a2 + 1,
        'C — la réécriture ne se répète pas tant que la clé ne change pas');
    jt._endWatch(jt.getJobWatch(), null);
}

// ===== D. shown.bs.modal après un tick caché → rendu forcé au DERNIER job =====

{
    const p = modalParts();
    assert.equal(typeof p.shown, 'function',
        'D — le listener shown.bs.modal est posé à la création de la modale');
    p.modal._visible = true;
    mirrorJobs = [jobVue1];
    jt.watchJob(mapJobView(jobVue1), {});
    await flush();
    assert.ok(p.status._html.indexOf('Configuration') >= 0,
        'D — préparation : la modale visible porte l\'étape initiale (env)');
    const s2 = p.status._writes.innerHTML;
    const a3 = p.actions._writes.innerHTML;
    // Tick CACHÉ : le job avance (build) — aucune écriture, vue gardée.
    p.modal._visible = false;
    mirrorJobs = [jobVue2];
    fireTick(); await flush();
    assert.equal(p.status._writes.innerHTML, s2,
        'D — tick caché : toujours zéro écriture');
    assert.equal(jt.getJobWatch().lastJob.step, 'build',
        'D — le tick caché a mis à jour w.lastJob');
    // Réouverture : Bootstrap émet shown.bs.modal → rendu forcé.
    p.modal._visible = true;
    p.shown();
    assert.equal(p.status._writes.innerHTML, s2 + 1,
        'D — réouverture : rendu FORCÉ (status réécrit une fois)');
    assert.ok(p.status._html.indexOf('Construction') >= 0,
        'D — le rendu forcé porte le DERNIER état connu (étape build de w.lastJob)');
    assert.ok(p.status._html.indexOf('Configuration') < 0,
        'D — l\'ancienne étape ne traîne pas');
    assert.equal(p.actions._writes.innerHTML, a3 + 1,
        'D — clé remise à null : la zone d\'actions suit aussi le changement');
    jt._endWatch(jt.getJobWatch(), null);
}

// ===== Hygiène : aucun timer résiduel (le harnais ne hang pas) =====

assert.equal(jt.getJobWatch(), null, 'aucun suivi résiduel');
for (const [, rec] of intervals) {
    assert.equal(rec.cleared, true, 'chaque intervalle armé a été nettoyé');
}

console.log('OK — test_job_modal_render : modale cachée → zéro écriture DOM (A) ; '
    + 'ticks identiques visibles → status réécrit, actions stables (B) ; '
    + 'changement d\'état/étape → actions réécrites exactement 1× (C) ; '
    + 'shown.bs.modal → rendu forcé au dernier job connu, actions comprises (D) ; '
    + 'aucun timer résiduel.');
