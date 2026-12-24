#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) des helpers de formatage FR
 * des débits/tailles et des méthodes API des panneaux admin « Connexions »
 * et « Firewall » (plan 2026-12-24-hub-admin-acces-firewall-connexions,
 * tâche 11 — socle des vues des tâches 13/14).
 *
 * Couvert :
 *  - formatRateFr : null/undefined → « — », négatif/NaN → « 0 o/s »,
 *    échelle o/Ko/Mo/Go avec virgule décimale française et arrondi à
 *    chiffres significatifs (présentation de la maquette validée :
 *    « 512 o/s », « 38,8 Ko/s », « 1,10 Mo/s », « 1,20 Go/s ») ;
 *  - formatBytesFr : même échelle sans le suffixe /s (« 1,8 Go ») ;
 *  - rateDelta : débit entre deux relevés cumulés { rx, tx } — prev nul,
 *    dtMs <= 0 ou compteur remis à zéro → { rx_bps: null, tx_bps: null } ;
 *  - méthodes api présentes avec leurs chemins exacts (épinglés sur les
 *    routes backend hub/app/routes/ : connections.py, network_counters.py,
 *    firewall.py) et leurs délais (counters 15 s, rules 20 s).
 *
 * Chargement INDIRECT de utils.js et api.js (scripts à globales, pas des
 * modules ESM) — même pattern que test_copy_to_clipboard.mjs /
 * test_session_resilience.mjs : eval indirect + shim d'exposition.
 *
 * Usage : node frontend/tests/test_format_rate.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url)); // frontend/tests

// --- Stubs globaux minimaux (normalement fournis par le navigateur) ---
globalThis.window = globalThis;
const store = new Map();
globalThis.localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
    clear: () => store.clear(),
};

// --- Chargement de utils.js (fonctions pures, aucun effet de bord) ---
(0, eval)(
    readFileSync(join(here, '..', 'public', 'js', 'modules', 'utils.js'), 'utf8')
    + `
;globalThis.__fmtRateTest = { formatRateFr, formatBytesFr, rateDelta };`
);
const { formatRateFr, formatBytesFr, rateDelta } = globalThis.__fmtRateTest;

// --- Chargement de api.js (instancie `api = new HubAPI()` en pied de module ;
//     le constructeur ne touche que localStorage — stub ci-dessus) ---
(0, eval)(
    readFileSync(join(here, '..', 'public', 'js', 'api.js'), 'utf8')
    + `
;globalThis.__fmtRateApiTest = { api };`
);
const api = globalThis.__fmtRateApiTest.api;

// ===== formatRateFr : échelle et présentation fr =====

assert.equal(formatRateFr(null), '—');
assert.equal(formatRateFr(undefined), '—');
assert.equal(formatRateFr(-5), '0 o/s');
assert.equal(formatRateFr(NaN), '0 o/s');
assert.equal(formatRateFr(512), '512 o/s');
assert.equal(formatRateFr(38.8 * 1024), '38,8 Ko/s');
assert.equal(formatRateFr(1.1 * 1024 * 1024), '1,10 Mo/s');
assert.equal(formatRateFr(1.2 * 1024 ** 3), '1,20 Go/s');

// ===== formatBytesFr : même échelle, sans le suffixe /s =====

assert.equal(formatBytesFr(1.8 * 1024 ** 3), '1,8 Go');

// ===== rateDelta : débit entre deux relevés cumulés =====

assert.deepEqual(rateDelta(null, { rx: 10, tx: 10 }, 2000), { rx_bps: null, tx_bps: null });
assert.deepEqual(rateDelta({ rx: 1000, tx: 2000 }, { rx: 3000, tx: 2000 }, 2000), { rx_bps: 1000, tx_bps: 0 });
assert.deepEqual(rateDelta({ rx: 5000, tx: 0 }, { rx: 10, tx: 0 }, 2000), { rx_bps: null, tx_bps: null });
assert.deepEqual(rateDelta({ rx: 0, tx: 0 }, { rx: 0, tx: 0 }, 0), { rx_bps: null, tx_bps: null });

// ===== méthodes api présentes et chemins exacts =====

assert.equal(typeof api.getConnections, 'function', 'api.getConnections manquante');
assert.equal(typeof api.getNetworkCounters, 'function', 'api.getNetworkCounters manquante');
assert.equal(typeof api.getFirewallPorts, 'function', 'api.getFirewallPorts manquante');
assert.equal(typeof api.getFirewallRules, 'function', 'api.getFirewallRules manquante');
assert.equal(typeof api.getFirewallHost, 'function', 'api.getFirewallHost manquante');
assert.equal(api.getConnections.toString().includes("'/admin/connections'"), true);
assert.equal(api.getNetworkCounters.toString().includes("'/admin/network/counters'"), true);
assert.equal(api.getFirewallPorts.toString().includes("'/admin/firewall/ports'"), true);
assert.equal(api.getFirewallRules.toString().includes("'/admin/firewall/rules'"), true);
assert.equal(api.getFirewallHost.toString().includes("'/admin/firewall/host'"), true);
// Délais pedido (counters 15 s, rules 20 s — routes iptables/ss plus lentes).
assert.equal(api.getNetworkCounters.toString().includes('15000'), true, 'getNetworkCounters : timeout 15 s');
assert.equal(api.getFirewallRules.toString().includes('20000'), true, 'getFirewallRules : timeout 20 s');

console.log('OK — test_format_rate (formatage fr des débits + appels API connexions/pare-feu) : toutes les assertions passent.');
