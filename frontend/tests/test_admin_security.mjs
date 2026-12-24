#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) de la catégorie hub
 * « Sécurité » (plan 2026-12-24-admin-securite, Task 3) :
 *  - SECURITY_SUB_TABS : deux pilules (firewall, connections), rendues même
 *    sans données (délégation pure — aucun état métier propre au module) ;
 *  - securitySubTab arrête le polling de la pilule quittée (garde typeof)
 *    puis re-rend : la délégation reçoit renderFirewallPanel /
 *    renderConnectionsPanel avec le conteneur #securitySubContent (cockpits
 *    inchangés, contrat Tasks 13-14, stop-then-start du polling) ;
 *  - loadSecurityAdmin rend directement (aucun fetch propre au module) ;
 *  - aucune marque du bandeau de routage (zone · résolveur · publication
 *    automatique) ni des pilules routing dans la vue.
 *
 * Usage : node frontend/tests/test_admin_security.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const modulePath = join(root, 'frontend', 'public', 'js', 'modules', 'admin-security.js');

// --- Stubs (mêmes conventions que test_routing_subtabs.mjs) ---

// Conteneurs minimal : innerHTML stocké, classList inerte (le vrai rendu est
// du template string — seule la chaîne produite est vérifiée).
function fakeElement(id) {
    return {
        id,
        _html: '',
        set innerHTML(v) { this._html = String(v); },
        get innerHTML() { return this._html; },
        classList: {
            contains: () => false,
            toggle: () => {},
            remove: () => {},
            add: () => {},
        },
    };
}
const els = {
    securityContent: fakeElement('securityContent'),
    securitySubContent: fakeElement('securitySubContent'),
};
globalThis.document = { getElementById: id => els[id] || null };
// Object.assign(window, …) en pied de module : dans le navigateur window EST
// le global ; dans Node on pointe window vers globalThis.
globalThis.window = globalThis;

// --- Chargement indirect (script à globales, pas un module ESM) ---
(0, eval)(
    readFileSync(modulePath, 'utf8')
    // Les `let`/`const` d'un eval indirect restent confinés à son scope
    // lexical : on expose l'état et les fonctions testables via un shim
    // évalué dans le même scope (typeof ternaire → rouge propre tant que le
    // module n'existe pas).
    + `
;globalThis.__securityTest = {
    get securityActiveSubTab() { return securityActiveSubTab; },
    set securityActiveSubTab(v) { securityActiveSubTab = v; },
    SECURITY_SUB_TABS: (typeof SECURITY_SUB_TABS !== 'undefined') ? SECURITY_SUB_TABS : undefined,
    renderSecurityAdmin: (typeof renderSecurityAdmin !== 'undefined') ? renderSecurityAdmin : undefined,
    securitySubTab: (typeof securitySubTab !== 'undefined') ? securitySubTab : undefined,
    loadSecurityAdmin: (typeof loadSecurityAdmin !== 'undefined') ? loadSecurityAdmin : undefined,
};`
);
const security = globalThis.__securityTest;

// --- Deux pilules (Firewall | Connexions), rendues sans aucune donnée ---
assert.equal(security.SECURITY_SUB_TABS.join(','), 'firewall,connections');
assert.equal(security.securityActiveSubTab, 'firewall');   // pilule active par défaut
security.renderSecurityAdmin();
const html = els.securityContent.innerHTML;
assert.equal((html.match(/data-subtab="/g) || []).length, 2);
assert.match(html, /data-subtab="firewall"/);
assert.match(html, /data-subtab="connections"/);
assert.match(html, /id="securitySubTabs"/);
assert.match(html, /id="securitySubContent"/);
assert.match(html, /Firewall/);
assert.match(html, /Connexions/);
// Classes existantes uniquement — aucune nouvelle couche CSS.
assert.match(html, /nav nav-pills/);

// --- loadSecurityAdmin : rendu direct, aucun fetch propre au module ---
els.securityContent.innerHTML = '';
security.loadSecurityAdmin();
assert.match(els.securityContent.innerHTML, /id="securitySubTabs"/);

// --- Délégation : cockpit inchangé, l'élément #securitySubContent est passé ---
const stopped = [], rendered = [], containers = [];
globalThis.stopFirewallPolling = () => stopped.push('firewall');
globalThis.stopConnectionsPolling = () => stopped.push('connections');
globalThis.renderFirewallPanel = el => { rendered.push('firewall'); containers.push(el); };
globalThis.renderConnectionsPanel = el => { rendered.push('connections'); containers.push(el); };

security.securityActiveSubTab = 'firewall';
security.renderSecurityAdmin();
assert.deepEqual(rendered, ['firewall']);
assert.equal(containers[0], els.securitySubContent);   // le conteneur délégué est #securitySubContent

// --- securitySubTab : stop du polling de la pilule quittée, puis re-render ---
// (le re-rend déclenche le stop-then-start du polling de la pilule ouverte,
// armé par le render…Panel du module délégué — contrat Tasks 13-14).
stopped.length = 0; rendered.length = 0; containers.length = 0;
security.securitySubTab({ dataset: { subtab: 'connections' } });
assert.deepEqual(stopped, ['firewall']);        // on arrête celui qu'on quitte
assert.deepEqual(rendered, ['connections']);    // puis on rend celui qu'on ouvre
assert.equal(security.securityActiveSubTab, 'connections');

stopped.length = 0; rendered.length = 0;
security.securitySubTab({ dataset: { subtab: 'firewall' } });
assert.deepEqual(stopped, ['connections']);
assert.deepEqual(rendered, ['firewall']);
assert.equal(security.securityActiveSubTab, 'firewall');

// --- Gardes typeof : l'absence du module délégué ne casse pas le switch ---
delete globalThis.stopConnectionsPolling;
delete globalThis.renderConnectionsPanel;
security.securityActiveSubTab = 'connections';
security.securitySubTab({ dataset: { subtab: 'firewall' } });
assert.equal(security.securityActiveSubTab, 'firewall');
assert.deepEqual(rendered, ['firewall', 'firewall']);   // pilule firewall rendue malgré l'absence de connections

// --- Aucune marque du bandeau de routage ni des pilules routing ---
assert.doesNotMatch(els.securityContent.innerHTML,
    /publication automatique|Résolveur|routingSubTab|id="routingSubTabs"/);

console.log('test_admin_security: OK');
