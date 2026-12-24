// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Hub Application — Vue admin « Connexions » (plan 2026-12-24-hub-admin-
 * acces-firewall-connexions, Task 13 ; spec §7 de docs/superpowers/specs/
 * 2026-12-24-admin-acces-firewall-connexions-design.md).
 *
 * Panneau délégué par l'outil « Accès & routage » (admin-routing.js,
 * sous-onglet « Connexions ») : schéma live en trois colonnes — cartes de
 * canal (VPN / Local / Externe) à gauche, nœud Hub au centre, applications
 * puis sites externes routés en pointillés à droite — avec deux lectures :
 *  - « Connexions » (défaut, relevé /api/admin/connections toutes les 10 s) :
 *    un trait par (canal × application), couleur du canal, épaisseur selon
 *    le nombre de personnes (échelle logarithmique plafonnée) ;
 *  - « Débits » (relevé /api/admin/network/counters toutes les 2 s) : un
 *    trait par application dont le débit est non nul (teinte unique,
 *    épaisseur selon le débit) et un trait par canal (VPN = interface
 *    wireguard, Local = somme des interfaces physical). Le débit est
 *    calculé côté navigateur par rateDelta (utils.js) entre deux relevés
 *    cumulés — jamais recopié.
 *
 * Honnêteté (§7.5) : les trois mentions sous le schéma (« temps réel »,
 * « canal selon l'adresse au moment de la connexion », départ à idle_minutes
 * — lu du relevé), la fraîcheur « relevé il y a N s », une personne sans
 * application porte la mention « Hub », un peer sans session « VPN seul »,
 * les sites externes sont « routé, usage non enregistré ». État dégradé
 * (§13) : hub_host non IPv4 (local_network_known: false) → canal Local
 * « non disponible » et sessions rangées en Externe avec la mention
 * « réseau local inconnu ».
 *
 * Contrat de délégation (revue T12) : renderConnectionsPanel peut être
 * appelé sans passer par routingSubTab (bouton « Actualiser », SSE) — il
 * fait donc TOUJOURS stop-then-start de son propre minuteur, UNIQUE par
 * module (effacé avant d'être reposé) ; un tick saute si document.hidden.
 * L'arrêt sur sortie de vue est fait par routingSubTab / leaveAdminHubView.
 *
 * Sécurité : toutes les valeurs dynamiques (noms d'utilisateurs, conteneurs,
 * IP, messages) passent par escapeHtml avant innerHTML ; toute valeur placée
 * ENTRE les guillemets d'un attribut (value=, data-arg1=…) passe par
 * escapeAttr (convention utils.js:73-88). Aucune animation ni
 * transition : le SVG est une chaîne réécrite à chaque relevé (charte perf).
 * Pas de zone de défilement interne : la vue Liste est paginée.
 *
 * Le module ne touche ni au DOM ni à l'API au chargement (harnais Node OK,
 * cf. frontend/tests/test_admin_connections.mjs).
 */

const CONNECTIONS_POLL_MS = 10000;   // relevé /connections (§7, cadence 10 s)
const DEBITS_POLL_MS = 2000;         // relevé /network/counters (§7.3, 2 s)
const CONN_LIST_PAGE = 20;           // pagination de la vue Liste
const CONN_LANE_CAP = 8;             // personnes affichées par carte de canal
const CONN_APP_CAP = 12;             // applications affichées par colonne
const CONN_RATE_HISTORY = 30;        // échantillons de débit par application

// État de la vue (aucun effet de bord au chargement).
let connState = null;          // dernier instantané /connections
let connMode = 'connexions';   // 'connexions' | 'debits'
let connView = 'schema';       // 'schema' | 'liste'
let connFilter = 'all';        // 'all' | 'vpn' | 'local' | 'external'
let connQuery = '';            // recherche personne ou application
let connSelected = null;       // '<kind>:<key>' | null (canal, personne, app, site)
let connPage = 1;              // page courante de la vue Liste
let connPrevCounters = null;   // { at: <Date.now()>, data: <payload cumulé> }
let connRates = null;          // { apps: {slug: {rx_bps, tx_bps}}, lanes: {vpn, local} }
let connRateHistory = {};      // slug → [total, …] ≤ CONN_RATE_HISTORY (courbe 60 s)
let connStateAt = null;        // Date.now() du dernier relevé /connections
let connCountersAt = null;     // Date.now() du dernier relevé /network/counters
let connStateError = null;     // dernier échec /connections (dégradé, jamais bloquant)
let connCountersError = null;  // dernier échec /network/counters
let connTimer = null;          // minuteur UNIQUE du module

// Classe SVG de trait par canal (couleur = canal, §7.3) — définies dans
// style.css uniquement avec des var(--hub-*).
const CONN_LANE_EDGE_CLASS = { vpn: 'cx-lane-vpn', local: 'cx-lane-local', external: 'cx-lane-external' };

// ===== Fonctions pures =====

/**
 * Agrège l'instantané : une arête par (canal × application) dans l'ordre du
 * relevé (comptes cumulés quand plusieurs personnes partagent un flux), le
 * nombre de personnes par canal, le nombre de flux (couples personne ×
 * application) et les personnes en ligne — un peer « VPN seul » (sans
 * session) n'est pas en ligne.
 */
function connAggregate(snapshot) {
    const edges = [];
    const index = new Map();   // 'lane|app' → arête (ordre d'insertion conservé)
    const laneCounts = { vpn: 0, local: 0, external: 0 };
    let flowCount = 0;
    let online = 0;
    for (const lane of (snapshot && snapshot.lanes) || []) {
        const key = lane.key;
        const users = lane.users || [];
        laneCounts[key] = (laneCounts[key] || 0) + users.length;
        for (const user of users) {
            const apps = user.apps || [];
            if (!user.vpn_only) online += 1;
            flowCount += apps.length;
            for (const app of apps) {
                const k = `${key}|${app}`;
                const existing = index.get(k);
                if (existing) existing.count += 1;
                else {
                    const edge = { lane: key, app, count: 1 };
                    index.set(k, edge);
                    edges.push(edge);
                }
            }
        }
    }
    return { edges, laneCounts, flowCount, online };
}

/**
 * Épaisseur d'un trait (§7.3 : échelle logarithmique, plafonnée) —
 * 1,5 ≤ résultat ≤ 10 ; value <= 0 ou max <= 0 → 1,5 (jamais de trait nul).
 */
function connScale(value, max) {
    if (!(value > 0) || !(max > 1)) return 1.5;   // log(max) = 0 pour max = 1 : échelle indéfinie
    const ratio = Math.min(1, Math.max(0, Math.log(value) / Math.log(max)));
    return 1.5 + ratio * (10 - 1.5);
}

/** Plafond d'affichage d'une carte de canal (§7.4 : au plus 8 personnes). */
function connVisibleUsers(users, max = CONN_LANE_CAP) {
    const list = users || [];
    return { shown: list.slice(0, max), more: Math.max(0, list.length - max) };
}

/** Plafond d'affichage de la colonne applications (§7.4 : au plus 12). */
function connVisibleApps(apps, max = CONN_APP_CAP) {
    const list = apps || [];
    return { shown: list.slice(0, max), more: Math.max(0, list.length - max) };
}

/**
 * Débits entre deux relevés cumulés (rateDelta, Task 11 — jamais recopié) :
 * par application (somme des conteneurs portant le app_slug) et par canal
 * (VPN = interfaces wireguard, Local = somme des interfaces physical).
 */
function connComputeRates(prev, cur, dtMs) {
    const acc = (payload) => {
        const bySlug = {};
        for (const c of (payload && payload.containers) || []) {
            if (!c || !c.app_slug) continue;   // services internes du Hub : hors applications
            const sum = bySlug[c.app_slug] || { rx: 0, tx: 0 };
            sum.rx += c.rx_bytes || 0;
            sum.tx += c.tx_bytes || 0;
            bySlug[c.app_slug] = sum;
        }
        return bySlug;
    };
    const prevBy = acc(prev);
    const curBy = acc(cur);
    const apps = {};
    const slugs = new Set([...Object.keys(prevBy), ...Object.keys(curBy)]);
    for (const slug of slugs) apps[slug] = rateDelta(prevBy[slug], curBy[slug], dtMs);
    const iface = (payload, kind) => {
        let rx = 0;
        let tx = 0;
        for (const it of (payload && payload.interfaces) || []) {
            if (!it || it.kind !== kind) continue;
            rx += it.rx_bytes || 0;
            tx += it.tx_bytes || 0;
        }
        return { rx, tx };
    };
    // Sources du relevé (spec §3/§10) : une source morte ne fabrique pas de débit.
    const sources = (cur && cur.sources) || {};
    const hostUnavailable = Boolean(sources.host && sources.host !== 'ok');
    const dockerUnavailable = Boolean(sources.docker && sources.docker !== 'ok');
    const lanes = {
        vpn: hostUnavailable ? null : rateDelta(iface(prev, 'wireguard'), iface(cur, 'wireguard'), dtMs),
        local: hostUnavailable ? null : rateDelta(iface(prev, 'physical'), iface(cur, 'physical'), dtMs),
    };
    return { apps, lanes, hostUnavailable, dockerUnavailable };
}

// ===== Petits helpers d'affichage =====

function connRateTotal(r) {
    return r ? (r.rx_bps || 0) + (r.tx_bps || 0) : 0;
}

function connFreshText() {
    const at = connMode === 'debits' ? connCountersAt : connStateAt;
    if (!at) return 'relevé en cours…';
    const s = Math.max(0, Math.round((Date.now() - at) / 1000));
    return `relevé il y a ${s} s`;
}

function connUserMatchesQuery(user) {
    if (!connQuery) return true;
    const q = connQuery.toLowerCase();
    return String(user.username || '').toLowerCase().includes(q);
}

function connAppMatchesQuery(slug, name) {
    if (!connQuery) return true;
    const q = connQuery.toLowerCase();
    return String(slug || '').toLowerCase().includes(q)
        || String(name || '').toLowerCase().includes(q);
}

/** Personne repérée par sa clé de sélection 'user:<id>' → {lane, user}. */
function connFindUser(userId) {
    for (const lane of (connState && connState.lanes) || []) {
        for (const user of lane.users || []) {
            if (String(user.user_id) === String(userId)) return { lane, user };
        }
    }
    return null;
}

/** L'élément ('lane:x' | 'user:3' | 'app:y' | 'svc:z') est-il dans la sélection ? */
function connTouchesSelection(kind, key) {
    if (!connSelected) return true;
    const [selKind, selKey] = connSelected.split(':');
    if (selKind === 'lane') return kind === 'lane' && key === selKey;
    if (selKind === 'app') {
        if (kind === 'app') return key === selKey;
        if (kind === 'edge') return key === selKey;
        if (kind === 'user') {
            const found = connFindUser(selKey);
            return !!found && (found.user.apps || []).includes(key);
        }
        return false;
    }
    if (selKind === 'user') {
        if (kind === 'user') return key === selKey;
        if (kind === 'edge') {
            const found = connFindUser(selKey);
            return !!found && found.lane.key === key.split('|')[0] && (found.user.apps || []).includes(key.split('|')[1]);
        }
        if (kind === 'app') {
            const found = connFindUser(selKey);
            return !!found && (found.user.apps || []).includes(key);
        }
        return false;
    }
    if (selKind === 'svc') return kind === 'svc' && key === selKey;
    return true;
}

/** Opacité d'un élément selon la sélection (les autres s'estompent, §7.4). */
function connDim(kind, key) {
    if (!connSelected) return 1;
    return connTouchesSelection(kind, key) ? 1 : 0.25;
}

// ===== Relevés (tOLÉRANTS : un échec dégrade, jamais bloquant) =====

async function connFetchState() {
    try {
        connState = await api.getConnections();
        connStateAt = Date.now();
        connStateError = null;
    } catch (error) {
        connStateError = (error && error.message) || 'Relevé indisponible';
    }
    connRender();
}

async function connFetchDebits() {
    let payload;
    try {
        payload = await api.getNetworkCounters();
    } catch (error) {
        connCountersError = (error && error.message) || 'Compteurs indisponibles';
        connRender();
        return;
    }
    connCountersError = null;
    const now = Date.now();
    const prev = connPrevCounters;
    connPrevCounters = { at: now, data: payload };
    // Premier relevé : pas de débit calculable — l'affiche reste « — ».
    connRates = prev ? connComputeRates(prev.data, payload, Math.max(1, now - prev.at)) : null;
    if (connRates) {
        // Courbe « Top débits — 60 dernières secondes » (§7.4) : 30 échantillons.
        for (const [slug, r] of Object.entries(connRates.apps)) {
            const arr = connRateHistory[slug] || [];
            arr.push(connRateTotal(r));
            if (arr.length > CONN_RATE_HISTORY) arr.splice(0, arr.length - CONN_RATE_HISTORY);
            connRateHistory[slug] = arr;
        }
    }
    connCountersAt = now;
    connRender();
}

// ===== Polling (minuteur UNIQUE, cadence selon la lecture) =====

function connCadenceMs() {
    return connMode === 'debits' ? DEBITS_POLL_MS : CONNECTIONS_POLL_MS;
}

async function connTick() {
    if (typeof document !== 'undefined' && document.hidden) return;   // pause : tick sauté
    if (connMode === 'debits') await connFetchDebits();
    else await connFetchState();
}

function startConnectionsPolling() {
    // Contrat revue T12 : effacé AVANT d'être reposé — minute unique.
    stopConnectionsPolling();
    connTick();
    connTimer = setInterval(connTick, connCadenceMs());
}

function stopConnectionsPolling() {
    if (connTimer) {
        clearInterval(connTimer);
        connTimer = null;
    }
}

// ===== Point d'entrée délégué par admin-routing.js =====

function renderConnectionsPanel(container) {
    if (!container) return;
    container.innerHTML = connSkeletonHtml();
    // Contrat de délégation (revue T12) : ce panneau est re-rendu SANS passer
    // par routingSubTab (bouton « Actualiser », SSE) — le polling est donc
    // (re)armé ICI en stop-then-start, jamais seulement à l'ouverture.
    startConnectionsPolling();
}

function connSkeletonHtml() {
    return `
        <div class="cx-head">
            <div id="connMode"></div>
            <div id="connView"></div>
            <input id="connSearchInput" type="search" class="form-control form-control-sm cx-search"
                   placeholder="Personne ou application…" value="${escapeAttr(connQuery)}"
                   data-action="connSearch" data-args="$el">
        </div>
        <div id="connKpis"></div>
        <div id="connSchema"></div>
        <div id="connDetail"></div>
        <div id="connListe"></div>
        <div id="connTopDebits"></div>
    `;
}

// ===== Rendu (chaînes réécrites ; escapeHtml pour le texte, escapeAttr
// pour tout ce qui est placé entre guillemets d'un attribut) =====

function connRender() {
    const mode = document.getElementById('connMode');
    if (mode) mode.innerHTML = connModeToggleHtml();
    const view = document.getElementById('connView');
    if (view) view.innerHTML = connViewToggleHtml();
    const kpis = document.getElementById('connKpis');
    if (kpis) kpis.innerHTML = connKpisHtml();
    const schema = document.getElementById('connSchema');
    if (schema) schema.innerHTML = connView === 'schema' ? connSchemaHtml() : '';
    const detail = document.getElementById('connDetail');
    if (detail) detail.innerHTML = connDetailHtml();
    const liste = document.getElementById('connListe');
    if (liste) liste.innerHTML = connView === 'liste' ? connListeHtml() : '';
    const top = document.getElementById('connTopDebits');
    if (top) top.innerHTML = connTopDebitsHtml();
}

function connModeToggleHtml() {
    const btn = (value, label) => `
        <button type="button" class="btn btn-sm ${connMode === value ? 'btn-primary' : 'btn-outline-primary'}"
                data-action="connSetMode" data-args="${value}">${label}</button>
    `;
    return `
        <div class="btn-group btn-group-sm" role="group" aria-label="Lecture">
            ${btn('connexions', 'Connexions')}
            ${btn('debits', 'Débits')}
        </div>
    `;
}

function connViewToggleHtml() {
    const btn = (value, label) => `
        <button type="button" class="btn btn-sm ${connView === value ? 'btn-primary' : 'btn-outline-secondary'}"
                data-action="connSetView" data-args="${value}">${label}</button>
    `;
    return `
        <div class="btn-group btn-group-sm" role="group" aria-label="Vue">
            ${btn('schema', 'Schéma')}
            ${btn('liste', 'Liste')}
        </div>
    `;
}

function connKpisHtml() {
    const chips = ['all', 'vpn', 'local', 'external'].map((lane) => {
        const labels = { all: 'Tout', vpn: 'VPN', local: 'Local', external: 'Externe' };
        return `<button type="button" class="btn btn-sm rounded-pill ${connFilter === lane ? 'btn-primary' : 'btn-outline-secondary'}"
                    data-action="connSetFilter" data-args="${lane}">${labels[lane]}</button>`;
    }).join('');
    if (!connState) {
        const problem = connStateError
            ? `<span class="cx-fresh">${escapeHtml(connStateError)}</span>`
            : '';
        return `<div class="cx-chips">${chips}</div><div class="cx-empty">Premier relevé en cours… ${problem}</div>`;
    }
    const agg = connAggregate(connState);
    const rateMode = connMode === 'debits';
    const laneRate = (r) => (rateMode ? formatRateFr(r ? connRateTotal(r) : null) : null);
    const rates = (connRates && connRates.lanes) || {};
    // Source hôte morte (service hôte injoignable) : « non disponible », jamais un zéro fabriqué.
    const hostDown = Boolean(rateMode && connRates && connRates.hostUnavailable);
    const laneTile = (r) => (hostDown ? 'non disponible' : laneRate(r));
    const tiles = [
        { label: 'En ligne', value: String(agg.online) },
        { label: 'VPN', value: rateMode ? laneTile(rates.vpn) : String(agg.laneCounts.vpn || 0) },
        { label: rateMode ? 'carte réseau (LAN et Internet)' : 'Local',
          value: rateMode ? laneTile(rates.local) : String(agg.laneCounts.local || 0) },
        { label: 'Externe', value: rateMode ? '—' : String(agg.laneCounts.external || 0) },
    ].map(tile => `
        <div class="cx-tile">
            <span class="cx-tile-value">${escapeHtml(tile.value)}</span>
            <span class="cx-tile-label">${escapeHtml(tile.label)}</span>
        </div>
    `).join('');
    return `
        <div class="cx-chips">${chips}</div>
        <div class="cx-tiles">${tiles}<span class="cx-fresh">${escapeHtml(connFreshText())}</span></div>
    `;
}

// ----- Schéma (SVG réécrit à chaque relevé, aucune animation) -----

function connSchemaHtml() {
    if (connStateError && !connState) {
        return `<div class="cx-empty">${escapeHtml(connStateError)}</div>`;
    }
    if (!connState) return '<div class="cx-empty">Premier relevé en cours…</div>';
    return connSchemaSvg() + connSchemaFootHtml();
}

/** Les trois mentions §7.5 + légende, sous le schéma. */
function connSchemaFootHtml() {
    const rateMode = connMode === 'debits';
    const legend = rateMode
        ? 'Couleur = canal · teinte unique = applications · épaisseur = débit du moment'
        : "Couleur = canal d'arrivée · épaisseur = nombre de personnes";
    const idle = (connState && connState.idle_minutes) || 20;
    return `
        <div class="cx-foot">
            <p class="cx-mention">VPN : temps réel · sessions : à ~2 min, départ à ~5 min</p>
            <p class="cx-mention">canal selon l'adresse au moment de la connexion</p>
            <p class="cx-mention">une application sans flux temps réel avec le Hub est considérée quittée ${escapeHtml(String(idle))} minutes après son dernier échange</p>
            <p class="cx-legend">${escapeHtml(legend)} · ${escapeHtml(connFreshText())}</p>
        </div>
    `;
}

const CONN_GEO = {
    width: 920,
    height: 512,
    cardX: 12,
    cardW: 230,
    cardH: 148,
    cardStep: 168,
    cardTop: 14,
    hubX: 390,
    hubW: 120,
    hubY: 221,
    hubH: 70,
    appsX: 660,
    appsW: 248,
    appsTop: 40,
    appsStep: 30,
    svcY: 412,
    svcH: 88,
};

function connSchemaSvg() {
    const rateMode = connMode === 'debits';
    const agg = connAggregate(connState);
    const lanes = ((connState.lanes) || [])
        .map(lane => ({ lane, users: (lane.users || []).filter(connUserMatchesQuery) }))
        .filter(entry => connFilter === 'all' || entry.lane.key === connFilter);
    const appRows = connSchemaApps(agg, rateMode);
    const appVisible = connVisibleApps(appRows);
    const g = CONN_GEO;
    const parts = [];
    parts.push(`<svg class="cx-svg" viewBox="0 0 ${g.width} ${g.height}" role="img" aria-label="Schéma des connexions par canal">`);
    // Arêtes d'abord (dessinées sous les cartes).
    parts.push(connEdgesSvg(agg, lanes, appVisible.shown, rateMode));
    lanes.forEach((entry, k) => parts.push(connLaneCardSvg(entry, k, rateMode)));
    parts.push(connHubNodeSvg());
    parts.push(connAppsColumnSvg(appVisible));
    parts.push(connServicesBoxSvg());
    parts.push('</svg>');
    return parts.join('');
}

/** Applications de la colonne droite (plafonnées, triées par activité). */
function connSchemaApps(agg, rateMode) {
    const appsIndex = {};
    for (const a of (connState && connState.apps) || []) appsIndex[a.slug] = a;
    let rows;
    if (rateMode) {
        // §7.3 : une ligne par application dont le débit est non nul.
        const rates = (connRates && connRates.apps) || {};
        rows = Object.entries(rates)
            .map(([slug, r]) => ({ slug, count: connRateTotal(r), rate: r }))
            .filter(row => row.count > 0)
            .sort((a, b) => b.count - a.count || a.slug.localeCompare(b.slug));
    } else {
        const byApp = {};
        for (const e of agg.edges) byApp[e.app] = (byApp[e.app] || 0) + e.count;
        rows = Object.entries(byApp)
            .map(([slug, count]) => ({ slug, count }))
            .sort((a, b) => b.count - a.count || a.slug.localeCompare(b.slug));
    }
    rows = rows.filter(row => connAppMatchesQuery(row.slug, (appsIndex[row.slug] || {}).name));
    return rows;   // plafond appliqué au rendu (connVisibleApps) pour compter le « + n autres »
}

/** Intitulé d'état dégradé d'un canal (spec §13) : le canal Local sans réseau
 *  connu (hub_host non IPv4, local_network_known: false) est « non
 *  disponible » ; « indisponible » est réservé au conteneur VPN arrêté. */
function connLaneStateText(lane) {
    if (lane.state === 'disabled') return 'désactivé';
    if (lane.state !== 'unavailable') return '';
    return lane.key === 'local' ? 'non disponible' : 'indisponible';
}

/** Mention spec §13 : quand le réseau local est inconnu, les sessions non
 *  VPN sont rangées en Externe — le canal Externe porte la mention
 *  « réseau local inconnu » (carte du schéma et lignes de la vue Liste). */
function connLocalUnknown(lane) {
    return lane.key === 'external'
        && connState && connState.local_network_known === false;
}

function connLaneCardSvg(entry, k, rateMode) {
    const g = CONN_GEO;
    const lane = entry.lane;
    const y0 = g.cardTop + k * g.cardStep;
    const key = lane.key;
    // §7.3 : en lecture Débits, le canal Local s'intitule « carte réseau (LAN et Internet) ».
    const title = (rateMode && key === 'local') ? 'carte réseau (LAN et Internet)' : (lane.label || key);
    const stateText = connLaneStateText(lane);
    // §13 : sessions rangées en Externe quand le réseau local est inconnu.
    const unknownNote = connLocalUnknown(lane)
        ? `<text x="${g.cardX + g.cardW - 12}" y="${y0 + 22}" text-anchor="end" class="cx-state-warn">réseau local inconnu</text>`
        : '';
    const visible = connVisibleUsers(entry.users, CONN_LANE_CAP);
    const rows = visible.shown.map((user, i) => {
        const ty = y0 + 42 + i * 13;
        const mention = user.vpn_only ? 'VPN seul' : ((user.apps || []).length === 0 ? 'Hub' : '');
        const dim = connDim('user', String(user.user_id));
        return `<g class="cx-hit" data-action="connSelect" data-arg1="user:${escapeAttr(String(user.user_id))}" opacity="${dim}">
            <text x="${g.cardX + 12}" y="${ty}" class="cx-user">${escapeHtml(user.username || '—')}</text>
            <text x="${g.cardX + 128}" y="${ty}" class="cx-user-meta">${escapeHtml(user.device || user.ip || '—')}</text>
            ${mention ? `<text x="${g.cardX + g.cardW - 12}" y="${ty}" text-anchor="end" class="cx-mention-badge">${mention}</text>` : ''}
        </g>`;
    }).join('');
    const more = visible.more > 0
        ? `<text x="${g.cardX + 12}" y="${y0 + 42 + visible.shown.length * 13}" class="cx-more">+ ${visible.more} autre${visible.more > 1 ? 's' : ''} — voyez la vue Liste</text>`
        : (entry.users.length === 0 ? `<text x="${g.cardX + 12}" y="${y0 + 46}" class="cx-more">aucune personne</text>` : '');
    return `<g class="cx-hit" data-action="connSelect" data-arg1="lane:${escapeAttr(key)}">
        <rect x="${g.cardX}" y="${y0}" width="${g.cardW}" height="${g.cardH}" rx="10" class="cx-card"/>
        <text x="${g.cardX + 12}" y="${y0 + 22}" class="cx-card-title cx-title-${escapeHtml(key)}">${escapeHtml(title)}</text>
        ${stateText ? `<text x="${g.cardX + g.cardW - 12}" y="${y0 + 22}" text-anchor="end" class="cx-state-warn">${stateText}</text>` : ''}
        ${unknownNote}
        ${rows}
        ${more}
    </g>`;
}

function connHubNodeSvg() {
    const g = CONN_GEO;
    const cy = g.hubY + g.hubH / 2;
    return `<g>
        <rect x="${g.hubX}" y="${g.hubY}" width="${g.hubW}" height="${g.hubH}" rx="12" class="cx-hub"/>
        <text x="${g.hubX + g.hubW / 2}" y="${cy - 2}" text-anchor="middle" class="cx-hub-title">Hub</text>
        <text x="${g.hubX + g.hubW / 2}" y="${cy + 16}" text-anchor="middle" class="cx-hub-sub">routeur SNI · VPN</text>
    </g>`;
}

function connAppsColumnSvg(appVisible) {
    const g = CONN_GEO;
    const appsIndex = {};
    for (const a of (connState && connState.apps) || []) appsIndex[a.slug] = a;
    const title = `<text x="${g.appsX + 2}" y="${g.appsTop - 10}" class="cx-col-title">APPLICATIONS</text>`;
    const tiles = appVisible.shown.map((row, i) => {
        const meta = appsIndex[row.slug] || {};
        const y = g.appsTop + i * g.appsStep;
        const badge = meta.is_workshop ? `<text x="${g.appsX + g.appsW - 10}" y="${y + 17}" text-anchor="end" class="cx-mention-badge">atelier</text>` : '';
        return `<g class="cx-hit" data-action="connSelect" data-arg1="app:${escapeAttr(row.slug)}" opacity="${connDim('app', row.slug)}">
            <rect x="${g.appsX}" y="${y}" width="${g.appsW}" height="26" rx="7" class="cx-app"/>
            <text x="${g.appsX + 10}" y="${y + 17}" class="cx-app-name">${escapeHtml(meta.name || row.slug)}</text>
            ${badge}
        </g>`;
    }).join('');
    const more = appVisible.more > 0
        ? `<text x="${g.appsX + 2}" y="${g.appsTop + appVisible.shown.length * g.appsStep + 14}" class="cx-more">+ ${appVisible.more} autre${appVisible.more > 1 ? 's' : ''} — voyez la vue Liste</text>`
        : '';
    return `${title}${tiles}${more}`;
}

/** Sites externes routés (pointillés) : usage non enregistré (§7.1). */
function connServicesBoxSvg() {
    const g = CONN_GEO;
    const services = ((connState && connState.services) || []).filter(s => s.is_enabled);
    const visible = connVisibleApps(services, 3);
    const names = visible.shown.map((s, i) => {
        const ty = g.svcY + 38 + i * 14;
        return `<g class="cx-hit" data-action="connSelect" data-arg1="svc:${escapeAttr(s.name || s.dns_name || '')}">
            <text x="${g.appsX + 12}" y="${ty}" class="cx-svc-name">${escapeHtml(s.name || s.dns_name || '—')}</text>
        </g>`;
    }).join('');
    const more = visible.more > 0
        ? `<text x="${g.appsX + 12}" y="${g.svcY + 38 + visible.shown.length * 14}" class="cx-more">+ ${visible.more} autre${visible.more > 1 ? 's' : ''}</text>`
        : (services.length === 0 ? `<text x="${g.appsX + 12}" y="${g.svcY + 38}" class="cx-svc-note">aucun site externe routé</text>` : '');
    return `<g>
        <rect x="${g.appsX}" y="${g.svcY}" width="${g.appsW}" height="${g.svcH}" rx="8" class="cx-svc-box"/>
        <text x="${g.appsX + 12}" y="${g.svcY + 20}" class="cx-svc-title">Sites externes routés</text>
        ${names}
        ${more}
        <text x="${g.appsX + 12}" y="${g.svcY + g.svcH - 8}" class="cx-svc-note">routé, usage non enregistré</text>
    </g>`;
}

/** Traits du schéma (§7.3 : couleur et épaisseur selon la lecture). */
function connEdgesSvg(agg, lanes, appRows, rateMode) {
    const g = CONN_GEO;
    const laneY = (k) => g.cardTop + k * g.cardStep + g.cardH / 2;
    const appY = (i) => g.appsTop + i * g.appsStep + 13;
    const parts = [];
    const maxCount = Math.max(1, ...agg.edges.map(e => e.count));

    if (rateMode) {
        // Une seule teinte d'accentuation pour les applications (§7.3).
        const totals = appRows.map(app => app.count);
        const maxRate = Math.max(1, ...totals);
        // Trait par application (hub → application), débit non nul seulement.
        appRows.forEach((app, i) => {
            if (!(app.count > 0)) return;
            const w = connScale(app.count, maxRate).toFixed(2);
            const op = connDim('app', app.slug);
            parts.push(`<path d="M ${g.hubX + g.hubW} ${appY(i)} H ${g.appsX}" class="cx-edge cx-edge-accent" stroke-width="${w}" opacity="${op}"/>`);
        });
        // Trait par canal (carte → hub) : VPN = wireguard, Local = physical.
        const rates = (connRates && connRates.lanes) || {};
        const laneTotals = lanes.map(entry => connRateTotal(rates[entry.lane.key]));
        const maxLane = Math.max(1, ...laneTotals);
        lanes.forEach((entry, k) => {
            const total = laneTotals[k];
            if (!(total > 0)) return;
            const cls = CONN_LANE_EDGE_CLASS[entry.lane.key] || 'cx-lane-external';
            const w = connScale(total, maxLane).toFixed(2);
            parts.push(`<path d="M ${g.cardX + g.cardW} ${laneY(k)} H ${g.hubX}" class="cx-edge ${cls}" stroke-width="${w}" opacity="${connDim('lane', entry.lane.key)}"/>`);
        });
        return `<g class="cx-edges">${parts.join('')}</g>`;
    }

    // Lecture Connexions : un trait par (canal × application).
    const appIndex = {};
    appRows.forEach((app, i) => { appIndex[app.slug] = i; });
    lanes.forEach((entry, k) => {
        const key = entry.lane.key;
        const cls = CONN_LANE_EDGE_CLASS[key] || 'cx-lane-external';
        for (const edge of agg.edges) {
            if (edge.lane !== key) continue;
            const i = appIndex[edge.app];
            if (i === undefined) continue;   // au-delà du plafond : vu en Liste
            const w = connScale(edge.count, maxCount).toFixed(2);
            const op = connDim('edge', `${key}|${edge.app}`);
            parts.push(`<g opacity="${op}">
                <path d="M ${g.cardX + g.cardW} ${laneY(k)} H ${g.hubX}" class="cx-edge ${cls}" stroke-width="${w}"/>
                <path d="M ${g.hubX + g.hubW} ${appY(i)} H ${g.appsX}" class="cx-edge ${cls}" stroke-width="${w}"/>
            </g>`);
        }
    });
    // Sites externes routés : trait pointillé hub → boîte (usage non enregistré).
    if (connFilter !== 'vpn' && ((connState.services) || []).some(s => s.is_enabled)) {
        const midY = g.hubY + g.hubH / 2;
        parts.push(`<path d="M ${g.hubX + g.hubW} ${midY} H ${(g.hubX + g.hubW + g.appsX) / 2} V ${g.svcY + g.svcH / 2} H ${g.appsX}"
            class="cx-edge cx-lane-external cx-edge-dashed" stroke-width="1.5"/>`);
    }
    return `<g class="cx-edges">${parts.join('')}</g>`;
}

// ----- Bloc de détail de la sélection (personnes × applications) -----

function connDetailHtml() {
    if (!connState) return '';
    if (!connSelected) {
        return '<div class="cx-detail cx-detail-hint">Cliquez un canal, une personne, une application ou un site externe pour isoler ses traits et afficher le détail personnes × applications.</div>';
    }
    const [kind, ...rest] = connSelected.split(':');
    const key = rest.join(':');
    if (kind === 'lane') return connDetailLane(key);
    if (kind === 'user') return connDetailUser(key);
    if (kind === 'app') return connDetailApp(key);
    if (kind === 'svc') return connDetailSvc(key);
    return '';
}

function connDetailLane(key) {
    const entry = ((connState.lanes) || []).find(l => l.key === key);
    if (!entry) return '';
    const visible = connVisibleUsers(entry.users, CONN_LANE_CAP);
    const rows = visible.shown.map(user => `
        <tr data-cx-row>
            <td>${escapeHtml(user.username || '—')}</td>
            <td>${escapeHtml(user.device || '—')}</td>
            <td>${escapeHtml(user.ip || '—')}</td>
            <td>${connAppsCell(user)}</td>
        </tr>
    `).join('');
    const more = visible.more > 0 ? `<p class="cx-mention">+ ${visible.more} autre${visible.more > 1 ? 's' : ''} — la vue Liste les détaille.</p>` : '';
    return `
        <div class="cx-detail">
            <h6 class="mb-2">Canal ${escapeHtml(entry.label || key)}${entry.state !== 'ok' ? ` — <span class="text-muted">${connLaneStateText(entry)}</span>` : ''}</h6>
            <table class="table table-sm table-striped mb-2">
                <thead><tr><th>Personne</th><th>Appareil</th><th>Adresse IP</th><th>Applications</th></tr></thead>
                <tbody>${rows || '<tr><td colspan="4" class="text-muted">aucune personne</td></tr>'}</tbody>
            </table>
            ${more}
        </div>
    `;
}

function connDetailUser(key) {
    const found = connFindUser(key);
    if (!found) return '';
    const { lane, user } = found;
    const mention = user.vpn_only ? 'VPN seul' : ((user.apps || []).length === 0 ? 'Hub' : '');
    return `
        <div class="cx-detail">
            <h6 class="mb-2">${escapeHtml(user.username || '—')}
                ${mention ? `<span class="badge bg-secondary ms-1">${mention}</span>` : ''}</h6>
            <p class="cx-mention mb-1">Canal ${escapeHtml(lane.label || lane.key)} ·
                appareil ${escapeHtml(user.device || '—')} · IP ${escapeHtml(user.ip || '—')}</p>
            <p class="mb-0">${connAppsCell(user)}</p>
        </div>
    `;
}

function connDetailApp(key) {
    const meta = ((connState.apps) || []).find(a => a.slug === key) || { slug: key, name: key, lanes: {} };
    const lanesCount = meta.lanes || {};
    const persons = [];
    for (const lane of (connState.lanes) || []) {
        for (const user of lane.users || []) {
            if ((user.apps || []).includes(key)) persons.push({ lane, user });
        }
    }
    const rows = persons.slice(0, CONN_LANE_CAP).map(({ lane, user }) => `
        <tr data-cx-row>
            <td>${escapeHtml(lane.label || lane.key)}</td>
            <td>${escapeHtml(user.username || '—')}</td>
            <td>${escapeHtml(user.device || '—')}</td>
        </tr>
    `).join('');
    const counts = ['vpn', 'local', 'external']
        .map(k => `${escapeHtml(k)} : ${lanesCount[k] || 0}`)
        .join(' · ');
    return `
        <div class="cx-detail">
            <h6 class="mb-2">Application ${escapeHtml(meta.name || key)}
                ${meta.is_workshop ? '<span class="badge bg-warning text-dark ms-1">atelier</span>' : ''}</h6>
            <p class="cx-mention mb-2">Personnes par canal — ${counts}</p>
            <table class="table table-sm table-striped mb-0">
                <thead><tr><th>Canal</th><th>Personne</th><th>Appareil</th></tr></thead>
                <tbody>${rows || '<tr><td colspan="3" class="text-muted">aucune personne</td></tr>'}</tbody>
            </table>
        </div>
    `;
}

function connDetailSvc(key) {
    const svc = (((connState && connState.services) || []))
        .find(s => (s.name || s.dns_name || '') === key);
    if (!svc) return '';
    return `
        <div class="cx-detail">
            <h6 class="mb-2">Site externe ${escapeHtml(svc.name || '—')}</h6>
            <p class="cx-mention mb-1">${escapeHtml(svc.dns_name || '—')} → ${escapeHtml(svc.target_url || '—')}
                · ${svc.is_enabled ? 'routé' : 'désactivé'}</p>
            <p class="cx-mention mb-0">routé, usage non enregistré</p>
        </div>
    `;
}

function connAppsCell(user) {
    const apps = user.apps || [];
    if (apps.length > 0) return escapeHtml(apps.join(', '));
    return `<span class="badge bg-secondary">${user.vpn_only ? 'VPN seul' : 'Hub'}</span>`;
}

// ----- Vue Liste (paginée, sans zone de défilement interne) -----

function connListeRows() {
    const rows = [];
    for (const lane of (connState && connState.lanes) || []) {
        if (connFilter !== 'all' && lane.key !== connFilter) continue;
        for (const user of lane.users || []) {
            if (!connUserMatchesQuery(user)) continue;
            rows.push({ lane, user });
        }
    }
    return rows;
}

function connListeHtml() {
    if (!connState) return '<div class="cx-empty">Premier relevé en cours…</div>';
    const rows = connListeRows();
    const pages = Math.max(1, Math.ceil(rows.length / CONN_LIST_PAGE));
    connPage = Math.min(Math.max(1, connPage), pages);
    const slice = rows.slice((connPage - 1) * CONN_LIST_PAGE, connPage * CONN_LIST_PAGE);
    const trs = slice.map(({ lane, user }) => `
        <tr data-cx-row>
            <td>${escapeHtml(lane.label || lane.key)}${connLocalUnknown(lane)
                ? ' <span class="text-warning">réseau local inconnu</span>' : ''}</td>
            <td>${escapeHtml(user.username || '—')}</td>
            <td>${escapeHtml(user.device || '—')}</td>
            <td>${escapeHtml(user.ip || '—')}</td>
            <td>${connAppsCell(user)}</td>
        </tr>
    `).join('');
    const services = ((connState.services) || []).filter(s => s.is_enabled).map(s => `
        <li data-cx-row>${escapeHtml(s.name || '—')} — <code>${escapeHtml(s.dns_name || '')}</code>
            <span class="cx-muted">→ ${escapeHtml(s.target_url || '')} · routé, usage non enregistré</span></li>
    `).join('');
    return `
        <table class="table table-sm table-striped cx-list mb-2">
            <thead><tr><th>Canal</th><th>Personne</th><th>Appareil</th><th>Adresse IP</th><th>Applications</th></tr></thead>
            <tbody>${trs || '<tr><td colspan="5" class="text-muted">Aucune personne sur ce canal.</td></tr>'}</tbody>
        </table>
        <div class="d-flex align-items-center gap-2 mb-3">
            <button type="button" class="btn btn-sm btn-outline-secondary" data-action="connListPage" data-args="-1" ${connPage <= 1 ? 'disabled' : ''}>←</button>
            <span class="cx-muted">page ${connPage} / ${pages}</span>
            <button type="button" class="btn btn-sm btn-outline-secondary" data-action="connListPage" data-args="1" ${connPage >= pages ? 'disabled' : ''}>→</button>
            <span class="cx-muted ms-2">${rows.length} personne${rows.length > 1 ? 's' : ''} · ${escapeHtml(connFreshText())}</span>
        </div>
        <h6 class="cx-muted">Sites externes routés</h6>
        <ul class="cx-svc-list mb-0">${services || '<li class="cx-muted">aucun site externe routé</li>'}</ul>
    `;
}

// ----- Lecture Débits : tableau « Top débits — 60 dernières secondes » -----

function connSparkSvg(slug) {
    const hist = connRateHistory[slug] || [];
    if (hist.length < 2) return '<span class="cx-muted">—</span>';
    const max = Math.max(1, ...hist);
    const w = 90;
    const h = 18;
    const pts = hist.map((v, i) => {
        const x = (i * w) / (hist.length - 1);
        const y = h - 2 - (v * (h - 4)) / max;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
    return `<svg class="cx-spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true"><polyline points="${pts}"/></svg>`;
}

function connTopDebitsHtml() {
    if (connMode !== 'debits') return '';
    if (connCountersError && !connRates) {
        return `<div class="cx-empty">${escapeHtml(connCountersError)}</div>`;
    }
    if (!connRates) {
        return '<div class="cx-empty">Débits visibles après deux relevés — cadence 2 s.</div>';
    }
    if (connRates.dockerUnavailable) {
        return '<div class="cx-empty">Débits des applications non disponibles — l’API Docker ne répond pas.</div>';
    }
    const appsIndex = {};
    for (const a of (connState && connState.apps) || []) appsIndex[a.slug] = a;
    const rows = Object.entries(connRates.apps)
        .map(([slug, r]) => ({
            slug,
            name: (appsIndex[slug] || {}).name || slug,
            rx: r.rx_bps,
            tx: r.tx_bps,
            total: connRateTotal(r),
        }))
        .filter(row => row.total > 0)
        .sort((a, b) => b.total - a.total)
        .slice(0, 8);
    if (rows.length === 0) {
        return '<div class="cx-empty">Aucun débit mesuré sur les applications du parc.</div>';
    }
    const trs = rows.map(row => `
        <tr data-cx-row>
            <td>${escapeHtml(row.name)}${(appsIndex[row.slug] || {}).is_workshop ? ' <span class="badge bg-warning text-dark">atelier</span>' : ''}</td>
            <td class="cx-num">${escapeHtml(formatRateFr(row.rx))}</td>
            <td class="cx-num">${escapeHtml(formatRateFr(row.tx))}</td>
            <td>${connSparkSvg(row.slug)}</td>
        </tr>
    `).join('');
    return `
        <div class="cx-top">
            <h6 class="mb-2">Top débits — 60 dernières secondes</h6>
            <table class="table table-sm table-striped mb-0">
                <thead><tr><th>Application</th><th>Reçu</th><th>Envoyé</th><th>Courbe</th></tr></thead>
                <tbody>${trs}</tbody>
            </table>
        </div>
    `;
}

// ===== Interactions (handlers globaux — délégation data-action) =====

function connSetMode(mode) {
    if (mode !== 'connexions' && mode !== 'debits') return;
    if (mode === connMode) return;
    connMode = mode;
    connRender();
    // La cadence suit la lecture : stop-then-start du minuteur unique.
    startConnectionsPolling();
}

function connSetView(view) {
    if (view !== 'schema' && view !== 'liste') return;
    connView = view;
    connPage = 1;
    connRender();
}

function connSetFilter(lane) {
    if (!['all', 'vpn', 'local', 'external'].includes(lane)) return;
    connFilter = lane;
    connPage = 1;
    connSelected = null;
    connRender();
}

function connSearch(input) {
    connQuery = String((input && input.value) || '').trim();
    connPage = 1;
    connRender();
}

function connSelect(key) {
    connSelected = (connSelected === key) ? null : key;
    connRender();
}

function connListPage(dir) {
    const pages = Math.max(1, Math.ceil(connListeRows().length / CONN_LIST_PAGE));
    connPage = Math.min(Math.max(1, connPage + Number(dir || 0)), pages);
    connRender();
}

// Les fonctions restent globales pour les handlers data-action inline
// (constantes comprises : les `const` top-level d'un script classique ne
// sont PAS posées sur window — l'assign explicite est obligatoire).
Object.assign(window, {
    CONNECTIONS_POLL_MS, DEBITS_POLL_MS, CONN_LIST_PAGE, CONN_LANE_CAP,
    CONN_APP_CAP, CONN_RATE_HISTORY,
    connAggregate, connScale, connVisibleUsers, connVisibleApps, connComputeRates,
    renderConnectionsPanel, connRender, startConnectionsPolling, stopConnectionsPolling,
    connSetMode, connSetView, connSetFilter, connSearch, connSelect, connListPage,
});
