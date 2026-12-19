#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) du module PUR
 * modules/socle-model.js — état du chip socle des vignettes santé
 * (plan 19/12/2026 socle-indicator-build-action, Task 4).
 *
 * Couvert : socleChipState — 3 états (behind ambré / ok neutre / unknown
 * gris), libellé COMPLET « Socle x → y » quand l'app est en retard (choix
 * maquette A), app devant le serveur = ok (pas d'alerte), versions non
 * comparables (pré-release) → neutre sans exception (Review Focus 3),
 * clé d'app absente (legacy pré-socle) → « Socle ? » (Review Focus 1),
 * référence serveur absente (/code/hubsocle/VERSION absent) → « Socle ? »
 * (Review Focus 2), entrées dégénérées (null, champs vides) → jamais
 * d'exception.
 *
 * semverGt est la VRAIE fonction de updates-model.js (chargée AVANT
 * socle-model.js dans index.html) : le harnais l'évalue d'abord et pinne
 * son contrat « incomparable → null » (Review Focus 3).
 *
 * Usage : node --test frontend/tests/socle-model.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const modulesDir = join(
    dirname(fileURLToPath(import.meta.url)),
    '..', 'public', 'js', 'modules'
);

// hub-events.js est chargé par index.html avant les modules porteurs :
// le harnais fournit le bus minimal (patron updates-center.mjs).
globalThis.HubEvents = globalThis.HubEvents
    || { on() { return () => {}; }, off() {}, emit() {} };

// --- updates-model.js d'abord (ordre index.html) : semverGt est une
// GLOBALE consommée par socle-model.js — le test tourne avec la vraie
// implémentation, pas un doublon.
(0, eval)(readFileSync(join(modulesDir, 'updates-model.js'), 'utf8'));
assert.equal(typeof globalThis.semverGt, 'function',
    'semverGt (updates-model.js) doit être une globale après chargement');

// --- Chargement du module testé (script à globales, pas un module ESM) ---
(0, eval)(
    readFileSync(join(modulesDir, 'socle-model.js'), 'utf8')
    + '\n;globalThis.__socleModelTest = { socleChipState };'
);
const t = globalThis.__socleModelTest;
assert.equal(typeof t.socleChipState, 'function',
    'socleChipState doit être une fonction après chargement du module');

// ─── behind : app en retard → libellé complet « app → serveur » (maquette A)
let st = t.socleChipState({ socle_version: '2.48.1', socle_server_version: '2.50.0' });
assert.equal(st.state, 'behind');
assert.equal(st.label, 'Socle 2.48.1 → 2.50.0');
assert.equal(st.serverVersion, '2.50.0');
assert.ok(st.title && st.title.includes('2.50.0'), 'title porte la référence serveur');

// ─── ok : aligné
st = t.socleChipState({ socle_version: '2.50.0', socle_server_version: '2.50.0' });
assert.equal(st.state, 'ok');
assert.equal(st.label, 'Socle 2.50.0');

// ─── ok : app DEVANT le serveur — pas une alerte
st = t.socleChipState({ socle_version: '2.51.0', socle_server_version: '2.50.0' });
assert.equal(st.state, 'ok');
assert.equal(st.label, 'Socle 2.51.0');

// ─── incomparable (pré-release) → neutre, title l'explique (Review Focus 3)
st = t.socleChipState({ socle_version: '2.50.0-rc1', socle_server_version: '2.50.0' });
assert.equal(st.state, 'ok');
assert.equal(st.label, 'Socle 2.50.0-rc1');
assert.ok(/comparab/i.test(st.title), 'title explique la non-comparabilité');
// Contrat semverGt sous-jacent : incomparable → null (jamais d'ordre déduit).
assert.equal(globalThis.semverGt('2.50.0-rc1', '2.50.0'), null);
assert.equal(globalThis.semverGt('2.50.0', '2.50.0-rc1'), null);

// ─── unknown : clé APP_SOCLE_VERSION absente (legacy pré-socle, Focus 1)
st = t.socleChipState({ socle_version: null, socle_server_version: '2.50.0' });
assert.equal(st.state, 'unknown');
assert.equal(st.label, 'Socle ?');

// ─── unknown : rien de connu des deux côtés
st = t.socleChipState({ socle_version: null, socle_server_version: null });
assert.equal(st.state, 'unknown');
assert.equal(st.label, 'Socle ?');

// ─── unknown : référence serveur absente (VERSION socle absent, Focus 2) —
// le title garde ce qui EST connu (socle de l'app).
st = t.socleChipState({ socle_version: '2.48.1', socle_server_version: null });
assert.equal(st.state, 'unknown');
assert.equal(st.label, 'Socle ?');
assert.ok(st.title.includes('2.48.1'), 'title conserve la version socle connue de l\'app');

// ─── composants courts PADÉS par semverGt (« 2.50 » vaut « 2.50.0 »)
st = t.socleChipState({ socle_version: '2.50', socle_server_version: '2.50.0' });
assert.equal(st.state, 'ok');
st = t.socleChipState({ socle_version: '2.49.9', socle_server_version: '2.50' });
assert.equal(st.state, 'behind');
assert.equal(st.label, 'Socle 2.49.9 → 2.50');

// ─── dégénéré : jamais d'exception, toujours un état rendable
assert.equal(t.socleChipState({}).state, 'unknown');
assert.equal(t.socleChipState(null).state, 'unknown');
assert.equal(t.socleChipState(undefined).state, 'unknown');
assert.equal(t.socleChipState({ socle_version: '', socle_server_version: '' }).state, 'unknown');
assert.equal(t.socleChipState({ socle_version: '2.50.0' }).state, 'unknown',
    'champ serveur manquant du payload → unknown (pas d\'écart déductible)');
assert.equal(t.socleChipState({ socle_version: '   ', socle_server_version: '2.50.0' }).state, 'unknown');

console.log('socle-model.mjs : tout est vert (3 états du chip socle, libellé maquette A, '
    + 'app devant = ok, incomparable → neutre sans exception, '
    + 'app/référence absentes → « Socle ? », entrées dégénérées)');
