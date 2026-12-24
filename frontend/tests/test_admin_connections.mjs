#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) du panneau « Connexions »
 * (plan 2026-12-24-hub-admin-acces-firewall-connexions, Task 13).
 *
 * Couvert :
 *  - connAggregate : arêtes (canal × application) dans l'ordre du relevé,
 *    comptes de personnes par canal, nombre de flux, personnes en ligne
 *    (un peer « VPN seul » n'est pas en ligne) ;
 *  - connScale : échelle logarithmique 1,5–10, gardes value/max <= 0 ;
 *  - plafonds : connVisibleUsers (8), connVisibleApps (12) → {shown, more} ;
 *  - rendu : échappement XSS des noms dans le SVG (sortie « &lt;script&gt; »,
 *    jamais de balise brute), les trois mentions §7.5 sous le schéma (dont
 *    « 20 minutes » lu dans idle_minutes), légende couleur/épaisseur ;
 *  - sélection : bloc de détail personnes × applications, échappé ;
 *  - lecture Débits : canal Local intitulé « carte réseau (LAN et Internet) »,
 *    zone Top débits qui attend deux relevés avant d'afficher ;
 *  - vue Liste : filtrage par puces, pagination 20/page sans zone de
 *    défilement interne ;
 *  - polling (contrat de délégation de la revue T12) : chaque
 *    renderConnectionsPanel fait stop-then-start de son minuteur UNIQUE,
 *    la cadence suit connMode (10 s / 2 s), un tick saute si document.hidden,
 *    l'arrêt ne laisse aucun minuteur résiduel.
 *
 * Chargement INDIRECT du module (script à globales, pas un module ESM) —
 * même pattern que test_deps_view.mjs / test_routing_subtabs.mjs : eval
 * indirect + shim d'exposition évalué dans le même scope lexical (les
 * déclarations de fonction deviennent globales ; les `let`/`const` restent
 * confinés au scope de l'eval → accesseurs get/set dans le shim).
 *
 * Usage : node frontend/tests/test_admin_connections.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const modulePath = join(
    dirname(fileURLToPath(import.meta.url)),
    '..', 'public', 'js', 'modules', 'admin-connections.js'
);

// --- Stubs (le module ne touche ni au DOM ni à l'API au chargement) ---

// Conteneurs minimal : innerHTML stocké (le rendu est du template string —
// seule la chaîne produite est vérifiée).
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
        addEventListener() {},
    };
}
const els = {
    connPanel: fakeElement('connPanel'),
    connMode: fakeElement('connMode'),
    connView: fakeElement('connView'),
    connKpis: fakeElement('connKpis'),
    connSchema: fakeElement('connSchema'),
    connDetail: fakeElement('connDetail'),
    connListe: fakeElement('connListe'),
    connTopDebits: fakeElement('connTopDebits'),
};
globalThis.document = {
    getElementById: id => els[id] || null,
    hidden: false,
    addEventListener() {},
};
// Même sémantique que utils.js : échappe & < >.
globalThis.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Même sémantique que utils.js (escapeAttr, convention utils.js:73-88) :
// échappement pour un CONTEXTE D'ATTRIBUT — neutralise aussi " et '.
globalThis.escapeAttr = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
// Object.assign(window, …) en pied de module : dans le navigateur window EST
// le global ; dans Node on pointe window vers globalThis.
globalThis.window = globalThis;
globalThis.api = {};
globalThis.showToast = () => {};
globalThis.HubEvents = { on() {} };
// Task 11 déjà testée (test_format_rate.mjs) : stubs suffisants ici.
globalThis.formatRateFr = () => '—';
globalThis.rateDelta = () => ({ rx_bps: null, tx_bps: null });

// --- Chargement indirect + shim d'exposition ---
(0, eval)(
    readFileSync(modulePath, 'utf8')
    + `
;globalThis.__connTest = {
    CONNECTIONS_POLL_MS: (typeof CONNECTIONS_POLL_MS !== 'undefined') ? CONNECTIONS_POLL_MS : undefined,
    DEBITS_POLL_MS: (typeof DEBITS_POLL_MS !== 'undefined') ? DEBITS_POLL_MS : undefined,
    CONN_LIST_PAGE: (typeof CONN_LIST_PAGE !== 'undefined') ? CONN_LIST_PAGE : undefined,
    CONN_LANE_CAP: (typeof CONN_LANE_CAP !== 'undefined') ? CONN_LANE_CAP : undefined,
    CONN_APP_CAP: (typeof CONN_APP_CAP !== 'undefined') ? CONN_APP_CAP : undefined,
    CONN_RATE_HISTORY: (typeof CONN_RATE_HISTORY !== 'undefined') ? CONN_RATE_HISTORY : undefined,
    get connState() { return connState; },
    set connState(v) { connState = v; },
    get connMode() { return connMode; },
    set connMode(v) { connMode = v; },
    get connView() { return connView; },
    set connView(v) { connView = v; },
    get connFilter() { return connFilter; },
    set connFilter(v) { connFilter = v; },
    get connQuery() { return connQuery; },
    set connQuery(v) { connQuery = v; },
    get connSelected() { return connSelected; },
    set connSelected(v) { connSelected = v; },
    get connRates() { return connRates; },
    set connRates(v) { connRates = v; },
    get connCountersError() { return connCountersError; },
    set connCountersError(v) { connCountersError = v; },
    get connTimer() { return connTimer; },
    connSkeletonHtml: (typeof connSkeletonHtml !== 'undefined') ? connSkeletonHtml : undefined,
    renderConnectionsPanel: (typeof renderConnectionsPanel !== 'undefined') ? renderConnectionsPanel : undefined,
    connRender: (typeof connRender !== 'undefined') ? connRender : undefined,
    startConnectionsPolling: (typeof startConnectionsPolling !== 'undefined') ? startConnectionsPolling : undefined,
    stopConnectionsPolling: (typeof stopConnectionsPolling !== 'undefined') ? stopConnectionsPolling : undefined,
};`
);
const t = globalThis.__connTest;

// Fonctions pures : déclarations globales via l'eval indirect — typeof pour
// un rouge propre tant que le module n'est pas implémenté.
assert.equal(typeof connAggregate, 'function', 'connAggregate manquante');
assert.equal(typeof connScale, 'function', 'connScale manquante');
assert.equal(typeof connVisibleUsers, 'function', 'connVisibleUsers manquante');
assert.equal(typeof connVisibleApps, 'function', 'connVisibleApps manquante');
assert.equal(typeof connRender, 'function', 'connRender manquante');

// ===== Constantes publiées =====

assert.equal(t.CONNECTIONS_POLL_MS, 10000, 'cadence Connexions : 10 s');
assert.equal(t.DEBITS_POLL_MS, 2000, 'cadence Débits : 2 s');
assert.equal(t.CONN_LIST_PAGE, 20, 'pagination Liste : 20 lignes');
assert.equal(t.CONN_LANE_CAP, 8, 'plafond personnes par canal : 8');
assert.equal(t.CONN_APP_CAP, 12, 'plafond applications : 12');
assert.equal(t.CONN_RATE_HISTORY, 30, 'historique débits : 30 échantillons');

// ===== Instantané de référence (forme §10 du backend) =====

const SNAP = {
    generated_at: '2026-12-24T10:00:00', idle_minutes: 20, local_network_known: true,
    lanes: [
        { key: 'vpn', label: 'VPN', state: 'ok', users: [{ user_id: 1, username: '<script>x</script>',
            device: 'Laptop', ip: '10.8.0.2', apps: ['app-alpha', 'compta-gestion'], vpn_only: false }] },
        { key: 'local', label: 'Local', state: 'ok', users: [{ user_id: 2, username: 'j.bernard',
            device: null, ip: '192.168.1.32', apps: ['app-alpha'], vpn_only: false }] },
        { key: 'external', label: 'Externe', state: 'ok', users: [] },
    ],
    apps: [], services: [],
};

// ===== Agrégation (une arête par canal × application, ordre du relevé) =====

const agg = connAggregate(SNAP);
assert.deepEqual(agg.edges, [
    { lane: 'vpn', app: 'app-alpha', count: 1 },
    { lane: 'vpn', app: 'compta-gestion', count: 1 },
    { lane: 'local', app: 'app-alpha', count: 1 },
]);
assert.deepEqual(agg.laneCounts, { vpn: 1, local: 1, external: 0 });
assert.equal(agg.flowCount, 3);
assert.equal(agg.online, 2);
// le débit entre deux relevés (rateDelta) est testé en Task 11

// ===== Échelle logarithmique 1,5–10 =====

assert.equal(connScale(0, 100), 1.5);
assert.equal(connScale(100, 100), 10);
assert.equal(connScale(50, 0), 1.5);
assert.ok(connScale(10, 100) > 1.5 && connScale(10, 100) < 10, 'valeur intermédiaire dans [1,5 ; 10]');
assert.ok(connScale(1000, 100) <= 10, 'valeur > max plafonnée à 10');

// ===== Plafonds =====

assert.deepEqual(connVisibleUsers(new Array(9).fill({}), 8).more, 1);
assert.equal(connVisibleUsers(new Array(9).fill({}), 8).shown.length, 8);
assert.deepEqual(connVisibleApps(new Array(13).fill({})).more, 1);
assert.equal(connVisibleApps(new Array(13).fill({})).shown.length, 12);
assert.deepEqual(connVisibleUsers([]), { shown: [], more: 0 });

// ===== Rendu : échappement et mentions (snippet du brief) =====

t.connState = SNAP; t.connMode = 'connexions'; t.connView = 'schema';
t.connFilter = 'all'; t.connQuery = ''; t.connSelected = null;
connRender();
const html = els.connSchema.innerHTML;
assert.match(html, /&lt;script&gt;/);
assert.doesNotMatch(html, /<script>x/);
const page = els.connDetail.innerHTML + els.connKpis.innerHTML + html;
assert.match(page, /temps réel/);
assert.match(page, /au moment de la connexion/);
assert.match(page, /20 minutes/);
assert.match(page, /relevé/, 'fraîcheur du relevé présente (« relevé il y a N s »)');
assert.match(html, /routé, usage non enregistré/, 'mention des sites externes routés');
assert.match(html, /Hub/, 'nœud central du schéma');

// ===== I1 (revue T13-T14) : échappement en contexte d'ATTRIBUT =====
// Convention utils.js:73-88 : toute valeur placée ENTRE les guillemets
// doubles d'un attribut (value=, data-arg1=…) passe par escapeAttr —
// escapeHtml ne neutralise pas " : la valeur sortirait de l'attribut.

{
    // Zone de recherche (value=) : requête libre contenant un guillemet
    t.connQuery = 'a"onpointerover="x';
    const skeleton = t.connSkeletonHtml();
    assert.doesNotMatch(skeleton, /"onpointerover=/,
        'le guillemet ne doit pas sortir de l\'attribut value (pas de brut "onpointerover=)');
    assert.match(skeleton, /value="a&quot;onpointerover=&quot;x"/,
        'valeur d\'attribut échappée avec escapeAttr (&quot; présent, attribut intègre)');
    t.connQuery = '';

    // data-arg1= du bloc « Sites externes routés » : nom de site libre
    const svcSnap = {
        ...SNAP,
        services: [{ name: 'portail"onload="x', dns_name: 'portail.exemple.tld',
            target_url: 'https://portail.exemple.tld', is_enabled: true }],
    };
    t.connState = svcSnap; connRender();
    const svcHtml = els.connSchema.innerHTML;
    assert.match(svcHtml, /data-arg1="svc:portail&quot;onload=&quot;x"/,
        'data-arg1 échappé avec escapeAttr (le nom du site ne sort pas de l\'attribut)');
    assert.doesNotMatch(svcHtml, /data-arg1="svc:portail"/,
        'l\'attribut data-arg1 n\'est jamais refermé prématurément par la valeur');
    assert.match(svcHtml, /portail&quot;onload=&quot;x|portail"onload="x/,
        'le site reste affiché (échappé en attribut, texte du schéma présent)');
    t.connState = SNAP;
}

// ===== Sélection : bloc de détail échappé, personnes × applications =====

connSelect('app:app-alpha');
assert.equal(t.connSelected, 'app:app-alpha');
connRender();
const detail = els.connDetail.innerHTML;
assert.match(detail, /&lt;script&gt;/, 'nom échappé dans le détail');
assert.doesNotMatch(detail, /<script>x/);
assert.match(detail, /j\.bernard/, 'les deux personnes du flux sont listées');
connSelect('app:app-alpha');   // re-clic = désélection
assert.equal(t.connSelected, null);

// ===== Plafonds rendus : « + n autres » (vue Liste les détaille) =====

{
    const capSnap = {
        generated_at: '2026-12-24T10:00:00', idle_minutes: 20, local_network_known: true,
        lanes: [
            { key: 'vpn', label: 'VPN', state: 'ok', users: Array.from({ length: 9 }, (_, i) => ({
                user_id: i + 10, username: `u${i + 1}`, device: null, ip: '10.8.0.9',
                apps: ['app-alpha'], vpn_only: false })) },
            { key: 'local', label: 'Local', state: 'ok', users: [] },
            { key: 'external', label: 'Externe', state: 'ok', users: [] },
        ],
        apps: [], services: [],
    };
    t.connState = capSnap; t.connSelected = null; connRender();
    const capHtml = els.connSchema.innerHTML;
    assert.match(capHtml, /\+ 1 autre\b/, '9e personne → « + 1 autre » (vue Liste détaille)');
    assert.equal((capHtml.match(/data-arg1="user:/g) || []).length, 8, '8 personnes affichées par canal');

    const apps13 = {
        generated_at: '2026-12-24T10:00:00', idle_minutes: 20, local_network_known: true,
        lanes: [
            { key: 'vpn', label: 'VPN', state: 'ok', users: [{ user_id: 1, username: 'multi',
                device: null, ip: '10.8.0.2', apps: Array.from({ length: 13 }, (_, i) => `app-${String(i + 1).padStart(2, '0')}`), vpn_only: false }] },
            { key: 'local', label: 'Local', state: 'ok', users: [] },
            { key: 'external', label: 'Externe', state: 'ok', users: [] },
        ],
        apps: [], services: [],
    };
    t.connState = apps13; connRender();
    const appsHtml = els.connSchema.innerHTML;
    assert.equal((appsHtml.match(/data-arg1="app:/g) || []).length, 12, '12 applications affichées maximum');
    assert.match(appsHtml, /\+ 1 autre\b/, '13e application → « + 1 autre »');
}

// ===== Lecture Débits : intitulé du canal Local, attente du Top débits =====

t.connMode = 'debits';
connRender();
assert.match(els.connKpis.innerHTML + els.connSchema.innerHTML, /carte réseau \(LAN et Internet\)/,
    'en lecture Débits, le canal Local s’intitule « carte réseau (LAN et Internet) »');
assert.match(els.connTopDebits.innerHTML, /deux relevés/i,
    'Top débits honnête : rien avant deux relevés (rateDelta sans précédent)');
t.connMode = 'connexions';
connRender();

// ===== Vue Liste : filtrage et pagination (20/page, sans défilement interne) =====

{
    const rows21 = Array.from({ length: 21 }, (_, i) => ({
        user_id: i + 1, username: `p${String(i + 1).padStart(2, '0')}`, device: null,
        ip: '10.8.0.5', apps: ['app-alpha'], vpn_only: false,
    }));
    t.connState = {
        generated_at: '2026-12-24T10:00:00', idle_minutes: 20, local_network_known: true,
        lanes: [
            { key: 'vpn', label: 'VPN', state: 'ok', users: rows21 },
            { key: 'local', label: 'Local', state: 'ok', users: [] },
            { key: 'external', label: 'Externe', state: 'ok', users: [] },
        ],
        apps: [], services: [],
    };
    t.connView = 'liste'; connRender();
    let liste = els.connListe.innerHTML;
    assert.match(liste, /page 1 \/ 2/, '21 personnes / 20 → 2 pages');
    assert.equal((liste.match(/data-cx-row/g) || []).length, 20, 'page 1 : 20 lignes');
    connListPage(1);
    liste = els.connListe.innerHTML;
    assert.match(liste, /page 2 \/ 2/, 'navigation → page 2');
    assert.equal((liste.match(/data-cx-row/g) || []).length, 1, 'page 2 : la dernière personne');
    connListPage(1);
    assert.match(els.connListe.innerHTML, /page 2 \/ 2/, 'borné à la dernière page');

    // Puces : le filtre canal restreint les lignes
    t.connFilter = 'external'; connRender();
    assert.match(els.connListe.innerHTML, /Aucune personne/, 'canal Externe vide → message honnête');
    t.connFilter = 'all';

    // Recherche : une personne
    t.connQuery = 'p07'; connRender();
    liste = els.connListe.innerHTML;
    assert.match(liste, /p07/, 'la personne cherchée est listée');
    assert.doesNotMatch(liste, /p08/, 'les autres sont filtrées');
    t.connQuery = '';

    t.connView = 'schema';
}

// ===== I2 (revue T13) : état dégradé « hub_host non IPv4 » =====
// local_network_known: false → le canal Local est « non disponible » (spec
// §13, PAS « indisponible » — réservé au conteneur VPN arrêté) et les
// sessions rangées en Externe portent la mention « réseau local inconnu »
// (carte Externe du schéma ET vue Liste).

{
    const unknownSnap = {
        generated_at: '2026-12-24T10:00:00', idle_minutes: 20, local_network_known: false,
        lanes: [
            { key: 'vpn', label: 'VPN', state: 'ok', users: [] },
            { key: 'local', label: 'Local', state: 'unavailable', users: [] },
            { key: 'external', label: 'Externe', state: 'ok', users: [{ user_id: 5,
                username: 'm.martin', device: null, ip: '203.0.113.7', apps: [], vpn_only: false }] },
        ],
        apps: [], services: [],
    };
    t.connState = unknownSnap; t.connSelected = null; t.connFilter = 'all'; t.connQuery = '';
    t.connMode = 'connexions'; t.connView = 'schema'; connRender();
    let degraded = els.connSchema.innerHTML;
    assert.match(degraded, />non disponible</,
        'canal Local : « non disponible » (intitulé spec §13)');
    assert.doesNotMatch(degraded, />indisponible</,
        '« indisponible » est réservé au conteneur VPN arrêté, pas au Local sans réseau connu');
    assert.match(degraded, /réseau local inconnu/,
        'mention « réseau local inconnu » sur la carte Externe (schéma)');

    t.connView = 'liste'; connRender();
    degraded = els.connListe.innerHTML;
    assert.match(degraded, /m\.martin/, 'la session IP externe est listée');
    assert.match(degraded, /réseau local inconnu/,
        'mention « réseau local inconnu » sur la ligne Externe (vue Liste)');

    t.connState = SNAP; t.connSelected = null; t.connView = 'schema';
}

// ===== Polling : contrat de délégation (revue T12) =====
// Chaque renderConnectionsPanel fait stop-then-start de son minuteur UNIQUE ;
// la cadence suit connMode ; un tick saute si document.hidden.

{
    const calls = { set: [], clear: [] };
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    globalThis.setInterval = (fn, ms) => { calls.set.push(ms); return 7; };
    globalThis.clearInterval = (id) => { calls.clear.push(id); return undefined; };
    const fetched = [];
    globalThis.api = {
        getConnections: async () => { fetched.push('conn'); return SNAP; },
        getNetworkCounters: async () => { fetched.push('counters'); return { containers: [], interfaces: [], sources: {} }; },
    };

    t.connState = null; t.connMode = 'connexions';
    renderConnectionsPanel(els.connPanel);
    assert.deepEqual(calls.set, [10000], '1er rendu : minuteur posé à la cadence Connexions (10 s)');
    assert.deepEqual(calls.clear, [], '1er rendu : rien à effacer');
    assert.ok(t.connTimer !== null, 'minuteur actif après le rendu');

    renderConnectionsPanel(els.connPanel);   // « Actualiser » ou SSE : re-render sans routingSubTab
    assert.deepEqual(calls.clear, [7], 're-rendu : l’ANCIEN minuteur est effacé (stop-then-start)');
    assert.deepEqual(calls.set, [10000, 10000], 're-rendu : un seul nouveau minuteur (jamais deux');

    connSetMode('debits');
    assert.deepEqual(calls.set, [10000, 10000, 2000], 'la cadence suit la lecture (Débits : 2 s)');
    assert.deepEqual(calls.clear, [7, 7], 'changement de lecture : minute unique respecté');

    await new Promise(r => setTimeout(r, 10));
    assert.ok(fetched.includes('conn'), 'relevé immédiat des connexions au rendu');
    assert.ok(fetched.includes('counters'), 'relevé immédiat des compteurs en lecture Débits');

    // Tick sauté si document.hidden (pause de la cadence)
    globalThis.document.hidden = true;
    const before = fetched.length;
    startConnectionsPolling();
    await new Promise(r => setTimeout(r, 10));
    assert.equal(fetched.length, before, 'tick sauté si document.hidden');
    stopConnectionsPolling();
    assert.deepEqual(calls.clear, [7, 7, 7, 7], 'chaque start est soldé par un clear (minuteur unique)');
    globalThis.document.hidden = false;

    stopConnectionsPolling();   // déjà arrêté : no-op (idempotent)
    assert.deepEqual(calls.clear, [7, 7, 7, 7], 'double arrêt : aucun clear supplémentaire');
    assert.equal(t.connTimer, null, 'aucun minuteur résiduel');

    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
}

// ===== Correctif I-2 de la relecture finale : sources du payload compteurs =====
// Une source morte (service hôte ou API Docker) s'affiche « non disponible »,
// jamais un débit fabriqué (« 0 o/s ») ni un « Aucun débit mesuré » mensonger.
{
    const prev = {
        sampled_at: 't0',
        containers: [{ id: '1', name: 'a-api', app_slug: 'a', rx_bytes: 100, tx_bytes: 100 }],
        interfaces: [{ name: 'enp6s0', kind: 'physical', rx_bytes: 1000, tx_bytes: 1000 }],
        sources: { docker: 'ok', host: 'ok' },
    };
    const curHostDown = {
        sampled_at: 't1',
        containers: [{ id: '1', name: 'a-api', app_slug: 'a', rx_bytes: 200, tx_bytes: 200 }],
        interfaces: [],
        sources: { docker: 'ok', host: 'unavailable' },
    };
    const r1 = connComputeRates(prev, curHostDown, 2000);
    assert.equal(r1.hostUnavailable, true, 'I-2 : source hôte marquée indisponible');
    assert.equal(r1.dockerUnavailable, false, 'I-2 : source Docker saine');
    assert.equal(r1.lanes.local, null, 'I-2 : aucun débit fabriqué quand la source hôte est morte');
    t.connMode = 'debits'; t.connState = SNAP; t.connView = 'schema'; t.connRates = r1;
    connRender();
    assert.match(els.connKpis.innerHTML, /non disponible/, 'I-2 : tuiles VPN / carte réseau → non disponible');
    assert.doesNotMatch(els.connKpis.innerHTML, /0 o\/s/, 'I-2 : aucun zéro affiché quand la source hôte est morte');

    const curDockerDown = {
        sampled_at: 't1',
        containers: [],
        interfaces: [{ name: 'enp6s0', kind: 'physical', rx_bytes: 2000, tx_bytes: 2000 }],
        sources: { docker: 'unavailable', host: 'ok' },
    };
    const r2 = connComputeRates(prev, curDockerDown, 2000);
    assert.equal(r2.dockerUnavailable, true, 'I-2 : source Docker marquée indisponible');
    t.connRates = r2; connRender();
    assert.match(els.connTopDebits.innerHTML, /non disponibles/i, 'I-2 : débits applicatifs annoncés non disponibles');
    assert.doesNotMatch(els.connTopDebits.innerHTML, /Aucun débit mesuré/, 'I-2 : pas de « Aucun débit mesuré » quand la source Docker est morte');

    t.connRates = null; t.connMode = 'connexions';
}

console.log('OK — test_admin_connections (agrégat, échelle, plafonds, échappement, mentions §7.5, liste paginée, contrat polling) : toutes les assertions passent.');
