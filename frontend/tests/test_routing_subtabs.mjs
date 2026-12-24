#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) de la réorganisation de
 * l'outil « Accès & routage » (plan 2026-12-24-hub-admin-acces-firewall-connexions,
 * Task 12) :
 *  - ROUTING_SUB_TABS : cinq sous-onglets (apps, services, ports, firewall,
 *    connections) ; isRoutingTab ne couvre que les trois onglets de routage
 *    par noms ;
 *  - les cinq pilules restent rendues quand le routage n'est pas configuré
 *    (les deux nouveaux onglets restent accessibles sans zone) ;
 *  - le bandeau d'état (zone · résolveur · wildcard · IP serveur) n'est rendu
 *    que sur les onglets de routage — jamais sur firewall ni connections ;
 *  - routingSubTab arrête le polling de l'onglet quitté (gardes typeof) et
 *    délègue le rendu aux modules dédiés (Tasks 13-14) ;
 *  - le partiel n'affiche plus le titre deux fois et n'utilise plus d'icône
 *    emoji ni de classe Bootstrap Icons (sprite Lucide uniquement).
 *
 * Usage : node frontend/tests/test_routing_subtabs.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const modulePath = join(root, 'frontend', 'public', 'js', 'modules', 'admin-routing.js');

// --- Stubs (le module ne touche pas l'API au chargement) ---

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
    routingContent: fakeElement('routingContent'),
    routingSubContent: fakeElement('routingSubContent'),
};
globalThis.document = {
    getElementById: id => els[id] || null,
    // escapeHtmlRouting passe par document.createElement('div') — même
    // sémantique d'échappement que utils.js (sans l'échappement des quotes,
    // refait par le module).
    createElement: () => {
        const el = { textContent: '' };
        Object.defineProperty(el, 'innerHTML', {
            get() {
                return el.textContent
                    .replace(/&/g, '&amp;')
                    .replace(/</g, '&lt;')
                    .replace(/>/g, '&gt;');
            },
        });
        return el;
    },
};
globalThis.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
globalThis.HubEvents = { on() {} };
// Object.assign(window, …) en pied de module : dans le navigateur window EST
// le global ; dans Node on pointe window vers globalThis.
globalThis.window = globalThis;

// --- Chargement indirect (script à globales, pas un module ESM) ---
(0, eval)(
    readFileSync(modulePath, 'utf8')
    // Les `let`/`const` d'un eval indirect restent confinés à son scope
    // lexical : on expose l'état et les fonctions testables via un shim
    // évalué dans le même scope (typeof ternaire → rouge propre tant que la
    // fonction n'existe pas).
    + `
;globalThis.__routingTest = {
    get routingState() { return routingState; },
    set routingState(v) { routingState = v; },
    get routingActiveSubTab() { return routingActiveSubTab; },
    set routingActiveSubTab(v) { routingActiveSubTab = v; },
    ROUTING_SUB_TABS: (typeof ROUTING_SUB_TABS !== 'undefined') ? ROUTING_SUB_TABS : undefined,
    isRoutingTab: (typeof isRoutingTab !== 'undefined') ? isRoutingTab : undefined,
    renderRoutingAdmin: (typeof renderRoutingAdmin !== 'undefined') ? renderRoutingAdmin : undefined,
    routingSubTab: (typeof routingSubTab !== 'undefined') ? routingSubTab : undefined,
};`
);
const routing = globalThis.__routingTest;

// --- Cinq sous-onglets, isRoutingTab réservé au routage par noms ---
assert.equal(routing.ROUTING_SUB_TABS.join(','), 'apps,services,ports,firewall,connections');
assert.equal(routing.isRoutingTab('apps'), true);
assert.equal(routing.isRoutingTab('services'), true);
assert.equal(routing.isRoutingTab('ports'), true);
assert.equal(routing.isRoutingTab('firewall'), false);
assert.equal(routing.isRoutingTab('connections'), false);

// --- Cinq pilules, même quand le routage n'est pas configuré ---
routing.routingState = { configured: false, zone: '', resolver: {}, wildcard: null, apps: [], services: [] };
routing.routingActiveSubTab = 'firewall';
routing.renderRoutingAdmin();
const html = els.routingContent.innerHTML;
assert.equal((html.match(/data-subtab="/g) || []).length, 5);
assert.match(html, /data-subtab="firewall"/);
assert.match(html, /data-subtab="connections"/);

// --- Cinq pilules rendues même sur un hub non configuré (chemin d'entrée par défaut) ---
// La branche !configured ne rend pas renderRoutingSubTabs() seul : les cinq
// pilules (firewall/connections compris) précèdent la carte « non configuré »,
// sans le bandeau d'état — sinon l'admin ne peut jamais atteindre Firewall ni
// Connexions sur un hub sans zone (spec §13, vue Connexions dans cet état).
routing.routingState = { configured: false, zone: '', resolver: {}, wildcard: null, apps: [], services: [] };
routing.routingActiveSubTab = 'apps';
routing.renderRoutingAdmin();
const html0 = els.routingContent.innerHTML;
assert.equal((html0.match(/data-subtab="/g) || []).length, 5);
assert.match(html0, /data-subtab="firewall"/);
assert.match(html0, /data-subtab="connections"/);
assert.match(html0, /non configuré|Configurer/);   // la carte de configuration reste visible

// --- Pas de bandeau d'état sur les nouveaux onglets, bandeau présent sur « apps » ---
routing.routingState = {
    configured: true, zone: 'hub.example.lan', resolver: { active: true, count: 1 },
    wildcard: { expires_at: '2027-01-01' }, apps: [], services: [], last_error: '',
};
routing.routingActiveSubTab = 'firewall';
routing.renderRoutingAdmin();
assert.doesNotMatch(els.routingContent.innerHTML, /Résolveur|publication automatique/);
routing.routingActiveSubTab = 'connections';
routing.renderRoutingAdmin();
assert.doesNotMatch(els.routingContent.innerHTML, /Résolveur|publication automatique/);
routing.routingActiveSubTab = 'apps';
routing.renderRoutingAdmin();
assert.match(els.routingContent.innerHTML, /publication automatique/);

// --- Délégation et arrêt du polling de l'onglet quitté ---
const stopped = [], rendered = [];
globalThis.stopFirewallPolling = () => stopped.push('firewall');
globalThis.stopConnectionsPolling = () => stopped.push('connections');
globalThis.renderConnectionsPanel = () => rendered.push('connections');
routing.routingActiveSubTab = 'firewall';
routing.routingSubTab({ dataset: { subtab: 'connections' } });
assert.deepEqual(stopped, ['firewall']);       // on arrête celui qu'on quitte
assert.deepEqual(rendered, ['connections']);   // on rend celui qu'on ouvre

// --- Le partiel : titre unique, plus d'icône emoji ni de classe bi ---
const partial = readFileSync(join(root, 'frontend', 'partials', 'admin-tab-routing.html'), 'utf8');
assert.equal((partial.match(/Accès &amp; routage/g) || []).length, 1);
assert.doesNotMatch(partial, /✏️|📋|🧪|⚙/);
assert.doesNotMatch(partial, /class="bi /);

console.log('test_routing_subtabs: OK');
