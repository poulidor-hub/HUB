#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) du panneau « Firewall »
 * (plan 2026-12-24-hub-admin-acces-firewall-connexions, Task 14 ; spec §8).
 *
 * Couvert :
 *  - helpers purs : fwPreHtml (échappement dans <pre class="fw-pre">),
 *    fwPolicyLines (lignes -P), fwWg0Lines (lignes wg0, ordre conservé),
 *    fwBindingsSummary (ports distincts / toutes interfaces / IP précise),
 *    fwFilterMappings (chips Tout/Hub/Applications/Ateliers + recherche),
 *    fwFactLines (bandeau de faits avec la voie de lecture) ;
 *  - commandes CLI constantes par onglet (textes EXACTS, jamais une donnée
 *    reçue) et fwCopyCommand qui copie FIREWALL_TAB_COMMANDS[fwTab][index] ;
 *  - état indisponible (conteneur VPN arrêté) : message + raison, jamais
 *    une erreur ; sorties brutes iptables/ss/ufw toujours échappées ;
 *  - six sous-onglets techniques, stop-then-start du minuteur UNIQUE à
 *    chaque renderFirewallPanel (contrat revue T12), cadence 30 s (2 s sur
 *    l'onglet Débits), tick sauté si document.hidden ;
 *  - fwDownloadRaw : téléchargement sûr, no-op explicite si rien à exporter.
 *
 * Chargement INDIRECT : utils.js est chargé RÉELLEMENT (escapeHtml,
 * formatRateFr, rateDelta — cf. test_format_rate.mjs) puis le module ; le
 * presse-papier est remplacé par un espion le temps du test de copie.
 *
 * Usage : node frontend/tests/test_admin_firewall.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

// --- Stubs globaux minimaux (normalement fournis par le navigateur) ---
globalThis.window = globalThis;
const store = new Map();
globalThis.localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
    clear: () => store.clear(),
};
globalThis.showToast = () => {};
globalThis.HubEvents = { on() {} };

// --- utils.js RÉEL : escapeHtml, formatRateFr, rateDelta, copyToClipboard ---
(0, eval)(readFileSync(join(here, '..', 'public', 'js', 'modules', 'utils.js'), 'utf8'));
assert.equal(typeof globalThis.escapeHtml, 'function', 'escapeHtml attendu de utils.js');
assert.equal(typeof globalThis.rateDelta, 'function', 'rateDelta attendu de utils.js');
assert.equal(typeof globalThis.formatRateFr, 'function', 'formatRateFr attendu de utils.js');

// --- Conteneurs minimal (même sémantique que test_routing_subtabs) ---
function fakeElement(id) {
    return {
        id,
        _html: '',
        set innerHTML(v) { this._html = String(v); },
        get innerHTML() { return this._html; },
        className: '',
        classList: {
            contains: () => false,
            toggle: () => {},
            remove: () => {},
            add: () => {},
        },
        addEventListener() {},
    };
}
const els = {
    fwPanel: fakeElement('fwPanel'),
    fwTabs: fakeElement('fwTabs'),
    fwFacts: fakeElement('fwFacts'),
    fwPortsTools: fakeElement('fwPortsTools'),
    fwChips: fakeElement('fwChips'),
    fwBody: fakeElement('fwBody'),
};
globalThis.document = {
    getElementById: id => els[id] || null,
    hidden: false,
    addEventListener() {},
    // escapeHtml (utils.js) passe par createElement('div').textContent →
    // innerHTML ; fwDownloadRaw passe par createElement('a') + click().
    createElement: (tag) => {
        const el = { tag, href: '', download: '', textContent: '', clicked: false, click() { el.clicked = true; } };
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
    body: { appendChild() {}, removeChild() {} },
};

// --- Chargement indirect du module + shim d'exposition ---
const modulePath = join(here, '..', 'public', 'js', 'modules', 'admin-firewall.js');
(0, eval)(
    readFileSync(modulePath, 'utf8')
    + `
;globalThis.__fwTest = {
    FIREWALL_TABS: (typeof FIREWALL_TABS !== 'undefined') ? FIREWALL_TABS : undefined,
    FIREWALL_TAB_COMMANDS: (typeof FIREWALL_TAB_COMMANDS !== 'undefined') ? FIREWALL_TAB_COMMANDS : undefined,
    FIREWALL_POLL_MS: (typeof FIREWALL_POLL_MS !== 'undefined') ? FIREWALL_POLL_MS : undefined,
    FIREWALL_DEBITS_POLL_MS: (typeof FIREWALL_DEBITS_POLL_MS !== 'undefined') ? FIREWALL_DEBITS_POLL_MS : undefined,
    get fwTab() { return fwTab; },
    set fwTab(v) { fwTab = v; },
    get fwPorts() { return fwPorts; },
    set fwPorts(v) { fwPorts = v; },
    get fwRules() { return fwRules; },
    set fwRules(v) { fwRules = v; },
    get fwHost() { return fwHost; },
    set fwHost(v) { fwHost = v; },
    get fwPrevCounters() { return fwPrevCounters; },
    set fwPrevCounters(v) { fwPrevCounters = v; },
    get fwRates() { return fwRates; },
    set fwRates(v) { fwRates = v; },
    get fwCountersError() { return fwCountersError; },
    set fwCountersError(v) { fwCountersError = v; },
    get fwCountersSources() { return (typeof fwCountersSources !== 'undefined') ? fwCountersSources : undefined; },
    set fwCountersSources(v) { if (typeof fwCountersSources !== 'undefined') fwCountersSources = v; },
    fwTick: (typeof fwTick !== 'undefined') ? fwTick : undefined,
    get fwChip() { return fwChip; },
    set fwChip(v) { fwChip = v; },
    get fwQuery() { return fwQuery; },
    set fwQuery(v) { fwQuery = v; },
    get fwTimer() { return fwTimer; },
    fwSkeletonHtml: (typeof fwSkeletonHtml !== 'undefined') ? fwSkeletonHtml : undefined,
    renderFirewallPanel: (typeof renderFirewallPanel !== 'undefined') ? renderFirewallPanel : undefined,
    fwRender: (typeof fwRender !== 'undefined') ? fwRender : undefined,
    startFirewallPolling: (typeof startFirewallPolling !== 'undefined') ? startFirewallPolling : undefined,
    stopFirewallPolling: (typeof stopFirewallPolling !== 'undefined') ? stopFirewallPolling : undefined,
};`
);
const t = globalThis.__fwTest;

assert.equal(typeof fwPreHtml, 'function', 'fwPreHtml manquante');
assert.equal(typeof fwPolicyLines, 'function', 'fwPolicyLines manquante');
assert.equal(typeof fwWg0Lines, 'function', 'fwWg0Lines manquante');
assert.equal(typeof fwBindingsSummary, 'function', 'fwBindingsSummary manquante');
assert.equal(typeof fwFilterMappings, 'function', 'fwFilterMappings manquante');
assert.equal(typeof fwFactLines, 'function', 'fwFactLines manquante');
assert.equal(typeof fwRender, 'function', 'fwRender manquante');

// ===== Constantes publiées =====

assert.deepEqual(t.FIREWALL_TABS, ['ports', 'rules', 'ufw', 'listen', 'debits', 'raw']);
assert.equal(t.FIREWALL_POLL_MS, 30000);
assert.equal(t.FIREWALL_DEBITS_POLL_MS, 2000);

// ===== Commandes CLI constantes, textes EXACTS (spec §8) =====

assert.deepEqual(t.FIREWALL_TAB_COMMANDS.ports,
    ["docker ps --format '{{.Names}}\\t{{.Ports}}'", 'sudo iptables -t nat -S DOCKER']);
assert.deepEqual(t.FIREWALL_TAB_COMMANDS.rules, [
    'sudo iptables -nvL DOCKER-USER --line-numbers',
    'sudo iptables -nvL INPUT --line-numbers',
    "sudo iptables -S | grep '^-P'",
    'systemctl status hub-vpn-firewall',
]);
assert.deepEqual(t.FIREWALL_TAB_COMMANDS.ufw, ['sudo ufw status verbose']);
assert.deepEqual(t.FIREWALL_TAB_COMMANDS.listen, ['sudo ss -Hlntup']);
assert.deepEqual(t.FIREWALL_TAB_COMMANDS.debits, ['ip -s link']);
assert.deepEqual(FIREWALL_TAB_COMMANDS.raw, ['sudo iptables-save -c', 'sudo ip6tables-save -c']);
assert.ok(FIREWALL_TAB_COMMANDS.rules.includes("sudo iptables -S | grep '^-P'"));

// ===== Helpers purs =====

assert.equal(
    fwPreHtml('<script>alert(1)</script>'),
    '<pre class="fw-pre">&lt;script&gt;alert(1)&lt;/script&gt;</pre>'
);
assert.equal(fwPreHtml(null), '<pre class="fw-pre"></pre>');
assert.equal(
    fwPolicyLines('-P INPUT ACCEPT\n-A INPUT -i lo -j ACCEPT\n-P FORWARD DROP\n'),
    '-P INPUT ACCEPT\n-P FORWARD DROP'
);
assert.equal(fwPolicyLines(''), '');
assert.equal(
    fwWg0Lines('1 0 0 ACCEPT all -- wg0 * ctstate DNAT\n2 7245 612K DROP all -- wg0 *\n3 1 2 ACCEPT all -- eth0 *\n'),
    '1 0 0 ACCEPT all -- wg0 * ctstate DNAT\n2 7245 612K DROP all -- wg0 *'
);

// fwBindingsSummary : ports distincts, liaisons, toutes interfaces vs IP précise
const MAPPINGS_3 = [
    { container: 'app-alpha-api-1', app_slug: 'app-alpha', hub: false, host_ip: '0.0.0.0', host_port: 9001, container_port: 8000, proto: 'tcp' },
    { container: 'hub-frontend', app_slug: null, hub: true, host_ip: '::', host_port: 4200, container_port: 80, proto: 'tcp' },
    { container: 'hub-api-1', app_slug: null, hub: true, host_ip: '192.0.2.10', host_port: 9443, container_port: 8000, proto: 'tcp' },
];
assert.deepEqual(fwBindingsSummary(MAPPINGS_3), { ports: 3, mappings: 3, allInterfaces: 2, specificIp: 1 });
assert.deepEqual(fwBindingsSummary([]), { ports: 0, mappings: 0, allInterfaces: 0, specificIp: 0 });

// fwFilterMappings : chips + recherche
assert.equal(fwFilterMappings(MAPPINGS_3, 'all', '').length, 3, 'chip Tout : tout');
assert.deepEqual(fwFilterMappings(MAPPINGS_3, 'hub', '').map(m => m.host_port), [4200, 9443]);
assert.deepEqual(fwFilterMappings(MAPPINGS_3, 'apps', '').map(m => m.host_port), [9001]);
assert.deepEqual(fwFilterMappings(MAPPINGS_3, 'ateliers', ''), [], 'aucun atelier (-ws) dans la fixture');
assert.deepEqual(
    fwFilterMappings([
        { container: 'ged-ws-api-1', app_slug: 'app-alpha-ws', hub: false, host_ip: '0.0.0.0', host_port: 9100, container_port: 8000, proto: 'tcp' },
    ], 'ateliers', '').map(m => m.host_port),
    [9100], 'slug suffixé -ws → atelier'
);
assert.equal(fwFilterMappings(MAPPINGS_3, 'all', '9443').length, 1, 'recherche sur le port');
assert.equal(fwFilterMappings(MAPPINGS_3, 'all', 'app-alpha').length, 1, 'recherche sur le conteneur');
assert.equal(fwFilterMappings(MAPPINGS_3, 'hub', 'ged').length, 0, 'recherche ET chip se combinent');

// fwFactLines : bandeau de faits avec la voie de lecture, tolérant aux nulls
const facts = fwFactLines(
    { available: true, facts: { ip_forward: 1, kernel: '6.1.0-13-amd64', iptables_version: 'iptables v1.8.7 (nf_tables)' } },
    { available: true, data: {
        units: { 'hub-vpn-firewall': { enabled: 'enabled', active: 'active' }, ufw: { enabled: 'enabled', active: 'inactive' } },
        ufw: { enabled: true, policies: { default_input: 'DROP', default_output: 'ACCEPT', default_forward: 'DROP' } },
        facts: {},
    } }
);
assert.match(facts, /ip_forward = 1/);
assert.match(facts, /via le conteneur VPN/);
assert.match(facts, /via le service hôte/);
assert.match(facts, /ENABLED/);
assert.equal(fwFactLines({ available: false }, null).includes('indisponible'), true, 'sources absentes → dégradé, jamais une erreur');

// ===== Rendu : état indisponible → message + raison, jamais une erreur =====

t.fwRules = { available: false, reason: 'vpn-container-stopped', sections: {}, facts: {} };
t.fwTab = 'rules'; fwRender();
assert.match(els.fwBody.innerHTML, /conteneur VPN est arrêté/);
assert.match(els.fwBody.innerHTML, /Relevé indisponible/);

// Raison générique (exec-failed) : verbalisée aussi, avec la commande à passer
t.fwRules = { available: false, reason: 'exec-failed', sections: {}, facts: {} };
fwRender();
assert.match(els.fwBody.innerHTML, /Relevé indisponible/);
assert.match(els.fwBody.innerHTML, /iptables -nvL DOCKER-USER/, 'la commande CLI reste affichée à passer soi-même');

// Sorties brutes échappées dans le rendu (iptables, ss, ufw)
t.fwRules = { available: true, reason: null, sections: { docker_user: '<b>x</b>' }, facts: {} };
fwRender();
assert.match(els.fwBody.innerHTML, /&lt;b&gt;x&lt;\/b&gt;/);
assert.doesNotMatch(els.fwBody.innerHTML, /<b>x<\/b>/);

// ===== I1 (revue T14) : échappement en contexte d'ATTRIBUT =====
// Convention utils.js:73-88 : la requête libre de l'onglet Ports est placée
// ENTRE les guillemets de value= — elle passe par escapeAttr (escapeHtml ne
// neutralise pas " : la valeur sortirait de l'attribut).

{
    t.fwQuery = 'a"onfocus="x';
    const skeleton = t.fwSkeletonHtml();
    assert.doesNotMatch(skeleton, /"onfocus=/,
        'le guillemet ne doit pas sortir de l\'attribut value (pas de brut "onfocus=)');
    assert.match(skeleton, /value="a&quot;onfocus=&quot;x"/,
        'valeur d\'attribut échappée avec escapeAttr (&quot; présent, attribut intègre)');
    t.fwQuery = '';
}

// Chaque bloc disponible porte sa commande CLI + un bouton « Copier »
assert.match(els.fwBody.innerHTML, /data-action="fwCopyCommand"/);
assert.match(els.fwBody.innerHTML, /via le conteneur VPN/);

// ===== fwCopyCommand : copie la COMMANDE constante, jamais une donnée =====

{
    const copied = [];
    const realCopy = globalThis.copyToClipboard;
    globalThis.copyToClipboard = async (text) => { copied.push(text); };
    t.fwTab = 'rules';
    await fwCopyCommand({ dataset: { index: '2' } });
    assert.deepEqual(copied, ["sudo iptables -S | grep '^-P'"], 'index 2 → grep politique');
    await fwCopyCommand({ dataset: { index: '0' } });
    assert.deepEqual(copied[1], 'sudo iptables -nvL DOCKER-USER --line-numbers');
    await fwCopyCommand({ dataset: { index: '99' } });
    assert.equal(copied.length, 2, 'index hors borne : no-op sûr');
    globalThis.copyToClipboard = realCopy;
}

// ===== Onglet Ports : résumé, échappement, badge Hub, puces =====

t.fwPorts = {
    mappings: MAPPINGS_3,
    summary: { ports: 3, mappings: 3, all_interfaces: 2, specific_ip: 1 },
    hub_ports: { api: 9000, frontend: 4200, https: 443, https_enabled: true },
};
t.fwTab = 'ports'; fwRender();
{
    const body = els.fwBody.innerHTML;
    assert.match(body, /3 ports, 3 règles/, 'résumé « N ports, M règles »');
    assert.match(body, /liaison toutes interfaces/, 'synthèse « toutes interfaces vs IP précise »');
    assert.match(body, /app-alpha-api-1/, 'conteneur rendu (échappé si besoin)');
    assert.match(body, /hub/, 'Hub signalé');
    assert.match(body, /data-action="fwCopyCommand"/, 'commande docker ps avec Copier');
}
// échappement d'un nom de conteneur hostile
t.fwPorts = { mappings: [{ container: '<script>y</script>', app_slug: null, hub: false, host_ip: '0.0.0.0', host_port: 1, container_port: 2, proto: 'tcp' }], summary: { ports: 1, mappings: 1, all_interfaces: 1, specific_ip: 0 }, hub_ports: {} };
fwRender();
assert.match(els.fwBody.innerHTML, /&lt;script&gt;y&lt;\/script&gt;/);
assert.doesNotMatch(els.fwBody.innerHTML, /<script>y/);
t.fwPorts = { mappings: MAPPINGS_3, summary: { ports: 3, mappings: 3, all_interfaces: 2, specific_ip: 1 }, hub_ports: {} };

// chips rendues + bascule
assert.match(els.fwChips.innerHTML, /data-action="fwSetChip"/, 'puces Tout / Hub / Applications / Ateliers');
fwSetChip('hub');
assert.equal(t.fwChip, 'hub');
fwSetChip('all');

// ===== Onglet ufw : ENABLED + chaînes ufw-* extraites d'iptables-save =====

t.fwTab = 'ufw';
t.fwRules = { available: true, reason: null, facts: {}, sections: {
    iptables_save: ':ufw-input - [0:0]\n-A ufw-input -p tcp -j ACCEPT\n-A INPUT -j ufw-input\n:FORWARD - [0:0]\n',
    ip6tables_save: '',
    policies: '-P INPUT ACCEPT',
} };
t.fwHost = { available: true, data: {
    units: { 'hub-vpn-firewall': { enabled: 'enabled', active: 'active' }, ufw: { enabled: 'enabled', active: 'inactive' } },
    ufw: { enabled: true, policies: { default_input: 'DROP', default_output: 'ACCEPT', default_forward: 'DROP' } },
    facts: {},
} };
fwRender();
{
    const body = els.fwBody.innerHTML;
    assert.match(body, /ENABLED/, 'état ufw lu du service hôte');
    assert.match(body, /via le service hôte/);
    assert.match(body, /ufw-input/, 'chaînes ufw-* extraites d’iptables-save');
    assert.doesNotMatch(body, /:FORWARD - \[0:0\]/, 'les chaînes hors ufw ne sont pas mélangées');
}

// ===== Onglet listen : ports publiés par Docker repérés =====

t.fwTab = 'listen';
t.fwRules = { available: true, reason: null, facts: {}, sections: {
    listen: 'LISTEN 0 128 0.0.0.0:9001 0.0.0.0:*\nLISTEN 0 4096 192.0.2.10:9443 0.0.0.0:*\nLISTEN 0 128 0.0.0.0:22 0.0.0.0:*\n',
    iptables_save: '', ip6tables_save: '', policies: '',
} };
fwRender();
{
    const body = els.fwBody.innerHTML;
    assert.match(body, /fw-hit/, 'les lignes des ports publiés sont mises en évidence');
    assert.match(body, /:22 /, 'les autres écoutes restent affichées');
    assert.ok((body.match(/fw-line/g) || []).length >= 3, 'toutes les lignes sont rendues');
}

// ===== Onglet Débits : tableaux interface/conteneur, débits via rateDelta =====

t.fwTab = 'debits';
t.fwPrevCounters = null;   // premier relevé : débits encore « — »
t.fwRender ? null : null;
fwRender();
assert.match(els.fwBody.innerHTML, /deux relevés/, 'honnêteté : rien avant deux relevés');

// ===== fwDownloadRaw : téléchargement sûr, no-op explicite si indisponible =====

{
    const toasts = [];
    const realToast = globalThis.showToast;
    globalThis.showToast = (title, msg, type) => toasts.push({ title, type });
    t.fwRules = { available: false, reason: 'vpn-container-stopped', sections: {}, facts: {} };
    fwDownloadRaw();
    assert.equal(toasts.length, 1, 'rien à télécharger → avertissement explicite');

    const appended = [];
    const realBody = globalThis.document.body;
    globalThis.document.body = { appendChild: (el) => appended.push(el), removeChild: () => {} };
    const realURL = globalThis.URL;
    globalThis.URL = { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} };
    globalThis.Blob = class { constructor(parts) { this.parts = parts; } };
    t.fwRules = { available: true, reason: null, sections: { iptables_save: '-A INPUT -j ACCEPT', ip6tables_save: '-A INPUT -j ACCEPT6' }, facts: {} };
    fwDownloadRaw();
    const anchor = appended.find(el => el.tag === 'a');
    assert.ok(anchor, 'ancre de téléchargement créée');
    assert.equal(anchor.download, 'hub-firewall-raw.txt', 'nom de fichier posé');
    assert.equal(anchor.clicked, true, 'clic déclenché');
    globalThis.document.body = realBody;
    globalThis.URL = realURL;
    delete globalThis.Blob;
    globalThis.showToast = realToast;
}

// ===== Polling : contrat de délégation (revue T12) =====

{
    const calls = { set: [], clear: [] };
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    globalThis.setInterval = (fn, ms) => { calls.set.push(ms); return 11; };
    globalThis.clearInterval = (id) => { calls.clear.push(id); return undefined; };
    const fetched = [];
    globalThis.api = {
        getFirewallPorts: async () => { fetched.push('ports'); return t.fwPorts; },
        getFirewallRules: async () => { fetched.push('rules'); return t.fwRules; },
        getFirewallHost: async () => { fetched.push('host'); return t.fwHost; },
        getNetworkCounters: async () => { fetched.push('counters'); return { containers: [], interfaces: [], sources: {} }; },
    };

    t.fwTab = 'ports'; t.fwHost = null;
    renderFirewallPanel(els.fwPanel);
    assert.deepEqual(calls.set, [30000], '1er rendu : minuteur posé à 30 s');
    assert.deepEqual(calls.clear, [], '1er rendu : rien à effacer');
    assert.ok(t.fwTimer !== null, 'minuteur actif après le rendu');

    renderFirewallPanel(els.fwPanel);   // « Actualiser » ou SSE : re-render sans routingSubTab
    assert.deepEqual(calls.clear, [11], 're-rendu : l’ANCIEN minuteur est effacé (stop-then-start)');
    assert.deepEqual(calls.set, [30000, 30000], 're-rendu : minute unique respecté');

    fwSetTab('debits');
    assert.deepEqual(calls.set, [30000, 30000, 2000], 'onglet Débits : cadence 2 s');
    assert.deepEqual(calls.clear, [11, 11], 'changement d’onglet : minute unique respecté');
    await new Promise(r => setTimeout(r, 10));
    assert.ok(fetched.includes('counters'), 'relevé immédiat des compteurs sur Débits');
    assert.ok(fetched.includes('ports'), 'relevé immédiat des ports à l’ouverture');

    fwSetTab('rules');
    assert.deepEqual(calls.set, [30000, 30000, 2000, 30000], 'retour sur un onglet technique : 30 s');

    // Tick sauté si document.hidden
    globalThis.document.hidden = true;
    const before = fetched.length;
    startFirewallPolling();
    await new Promise(r => setTimeout(r, 10));
    assert.equal(fetched.length, before, 'tick sauté si document.hidden');
    stopFirewallPolling();
    assert.deepEqual(calls.clear, [11, 11, 11, 11, 11], 'chaque start est soldé par un clear (minuteur unique)');
    globalThis.document.hidden = false;

    stopFirewallPolling();   // déjà arrêté : no-op (idempotent)
    assert.deepEqual(calls.clear, [11, 11, 11, 11, 11], 'double arrêt : aucun clear supplémentaire');
    assert.equal(t.fwTimer, null, 'aucun minuteur résiduel');

    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
}

// ===== Correctifs de la relecture finale (I-1, I-2) =====
// I-1 : sur l'onglet par défaut « Ports exposés », le bloc « Chaîne NAT de Docker » ne doit
// jamais être un <pre> muet : règles non relevées → « Relevé indisponible » + raison.
{
    t.fwTab = 'ports';
    t.fwRules = null;
    t.fwHost = { available: true, data: {} };
    t.fwPorts = { mappings: [], summary: { ports: 0, mappings: 0, all_interfaces: 0, specific_ip: 0 }, hub_ports: {} };
    fwRender();
    const html = els.fwBody.innerHTML;
    assert.match(html, /Chaîne NAT de Docker/, 'I-1 : bloc NAT présent sur l’onglet ports');
    assert.match(html, /Relevé indisponible/, 'I-1 : règles non relevées → état indisponible verbalisé');
    assert.doesNotMatch(html, /<pre class="fw-pre"><\/pre>/, 'I-1 : aucun <pre> vide');
    // et l'onglet ports relève bien les règles (sinon le bloc resterait vide jusqu'au prochain onglet)
    const fetched = [];
    globalThis.api = {
        getFirewallPorts: async () => { fetched.push('ports'); return t.fwPorts; },
        getFirewallRules: async () => {
            fetched.push('rules');
            return { available: true, reason: null, sections: { nat_docker: '-A DOCKER -p tcp --dport 80 -j DNAT' }, facts: {} };
        },
        getFirewallHost: async () => { fetched.push('host'); return t.fwHost; },
        getNetworkCounters: async () => ({ containers: [], interfaces: [], sources: {} }),
    };
    t.fwRules = null;
    await fwTick();
    assert.ok(fetched.includes('rules'), 'I-1 : l’onglet ports relève aussi les règles (bloc NAT)');
    assert.ok(t.fwRules && t.fwRules.available, 'I-1 : règles disponibles après le relevé');
    assert.match(els.fwBody.innerHTML, /-A DOCKER -p tcp --dport 80 -j DNAT/, 'I-1 : bloc NAT alimenté dès le premier relevé');
}

// I-2 : une source de compteurs morte s'affiche « Non disponible », jamais des zéros mesurés.
{
    t.fwTab = 'debits';
    t.fwCountersError = null;
    t.fwRates = { ifaces: {}, conts: {} };
    t.fwCountersSources = { docker: 'ok', host: 'unavailable' };
    fwRender();
    const html = els.fwBody.innerHTML;
    const ifStart = html.indexOf('Interfaces de l’hôte');
    const ctStart = html.indexOf('Conteneurs', ifStart);
    const ifBlock = html.slice(ifStart, ctStart);
    const ctBlock = html.slice(ctStart);
    assert.match(ifBlock, /Non disponible/, 'I-2 : source hôte morte → Non disponible');
    assert.doesNotMatch(ifBlock, /Aucun débit mesuré/, 'I-2 : pas de « rien à mesurer » quand la source hôte est morte');
    assert.doesNotMatch(ctBlock, /Non disponible/, 'I-2 : la source Docker, elle, est saine');
    t.fwCountersSources = { docker: 'unavailable', host: 'ok' };
    fwRender();
    const html2 = els.fwBody.innerHTML;
    const ctStart2 = html2.indexOf('Conteneurs', html2.indexOf('Interfaces de l’hôte'));
    assert.match(html2.slice(ctStart2), /Non disponible/, 'I-2 : source Docker morte → Non disponible');
    t.fwCountersSources = null;
    t.fwRates = null;
}

console.log('OK — test_admin_firewall (helpers purs, commandes constantes, dégradé honnête, échappement, sous-onglets, contrat polling) : toutes les assertions passent.');
