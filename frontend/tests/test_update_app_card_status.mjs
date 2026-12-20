#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) de `updateAppCardStatus`
 * (admin-apps.js, hooks SSE docker_status_changed / app_health_changed).
 *
 * Couvert (fix badge groupe) :
 *  1. App membre d'un groupe SANS carte individuelle (vue groupée, cards=[])
 *     → le badge « X/Y indisponibles » de la tuile est recalculé exactement
 *     une fois (refreshGroupBadges), même si l'early-return historique
 *     « aucune carte » ne grise rien.
 *  2. Slug falsy → aucun traitement (early-return conservé).
 *  3. Carte individuelle présente → grisage aligné sur le rendu initial
 *     (applyAppCardUnavailableState avec reason 'unhealthy') + recalcul badge.
 *
 * Les helpers du dashboard (dashboardApps, applyAppCardUnavailableState,
 * refreshGroupBadges, appHasLaunchUrl) vivent normalement dans dashboard.js :
 * ils sont stubbés ici en enregistreurs d'appels.
 *
 * Usage : node frontend/tests/test_update_app_card_status.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// --- Chargement du module frontend (script à globales, pas un module ESM) ---
const modulePath = join(
    dirname(fileURLToPath(import.meta.url)),
    '..', 'public', 'js', 'modules', 'admin-apps.js'
);

// --- Enregistreurs d'appels ---
let selectedCards = [];      // ce que document.querySelectorAll renvoie
const unavailableCalls = []; // applyAppCardUnavailableState : [{ card, reason }]
let badgeCalls = 0;          // refreshGroupBadges

// --- Stubs (le module n'accède pas au DOM au chargement, mais lit
// window.matchMedia pour la media query du split 30/70 — Task 2) ---
globalThis.window = {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
};
globalThis.document = {
    querySelectorAll: () => selectedCards,
};
globalThis.dashboardApps = [{ slug: 'a', group: { id: 7 }, health_status: null, is_active: true }];
globalThis.applyAppCardUnavailableState = (card, reason) => { unavailableCalls.push({ card, reason }); };
globalThis.refreshGroupBadges = () => { badgeCalls++; };
globalThis.appHasLaunchUrl = () => true;

(0, eval)(
    readFileSync(modulePath, 'utf8')
    // Les `let`/`const` d'un eval indirect restent confinés à son scope
    // lexical : on expose la fonction testable via un shim évalué dans
    // le même scope.
    + `\n;globalThis.__updateAppCardStatusTest = { updateAppCardStatus };`
);
const { updateAppCardStatus } = globalThis.__updateAppCardStatusTest;
assert.equal(typeof updateAppCardStatus, 'function',
    'updateAppCardStatus doit être une fonction après chargement du module');

// ===== 1. Vue groupée : aucune carte individuelle, badge recalculé quand même =====

selectedCards = [];
unavailableCalls.length = 0;
badgeCalls = 0;
updateAppCardStatus('a', 'running', 'unhealthy');
assert.equal(badgeCalls, 1,
    'cards=[] (vue groupée) → refreshGroupBadges appelé exactement 1 fois (SSE app_health_changed)');
assert.equal(unavailableCalls.length, 0,
    'cards=[] → aucun grisé de carte (rien à griser, mais le badge doit suivre)');

// ===== 2. Slug falsy : early-return conservé =====

badgeCalls = 0;
updateAppCardStatus('', 'running', 'unhealthy');
assert.equal(badgeCalls, 0, 'slug falsy → refreshGroupBadges jamais appelé');

// ===== 3. Carte individuelle présente : grisage + recalcul badge =====

const fakeCard = { dataset: { appSlug: 'a' } };
selectedCards = [fakeCard];
unavailableCalls.length = 0;
badgeCalls = 0;
updateAppCardStatus('a', 'running', 'unhealthy');
assert.deepEqual(unavailableCalls, [{ card: fakeCard, reason: 'unhealthy' }],
    'carte présente → applyAppCardUnavailableState(card, "unhealthy")');
assert.equal(badgeCalls, 1,
    'carte présente → refreshGroupBadges appelé exactement 1 fois');

console.log('OK — test_update_app_card_status : toutes les assertions passent.');
