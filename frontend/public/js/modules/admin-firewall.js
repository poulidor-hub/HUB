// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Hub Application — Vue admin « Firewall » (plan 2026-12-24-hub-admin-
 * acces-firewall-connexions, Task 14 ; spec §8-§9 de docs/superpowers/
 * specs/2026-12-24-admin-acces-firewall-connexions-design.md).
 *
 * Panneau délégué par l'outil « Accès & routage » (admin-routing.js,
 * sous-onglet « Firewall ») : vue TECHNIQUE en LECTURE SEULE en six
 * sous-onglets — Ports exposés (DNAT Docker), Règles (iptables via le
 * conteneur VPN), ufw, Écoutes hôte, Débits (interfaces + conteneurs),
 * Brut (iptables-save). Chaque bloc porte sa commande CLI équivalente
 * (texte CONSTANT du module, bouton « Copier ») et dit par quelle voie la
 * donnée a été lue (« via le conteneur VPN », « via le service hôte »).
 *
 * Sources : /admin/firewall/ports (API Docker), /admin/firewall/rules
 * (exec combiné dans hub-wireguard, sections brutes renvoyées telles
 * quelles), /admin/firewall/host (service hôte /host-state), /admin/
 * network/counters (Débits, cadence 2 s, débits par rateDelta — utils.js).
 *
 * Quand la source manque : « Relevé indisponible », la raison (« le
 * conteneur VPN est arrêté »…), puis la commande CLI à passer soi-même —
 * jamais une erreur pour l'administrateur.
 *
 * Contrat de délégation (revue T12) : renderFirewallPanel peut être appelé
 * sans passer par routingSubTab (bouton « Actualiser », SSE) — il fait donc
 * TOUJOURS stop-then-start de son minuteur, UNIQUE par module ; un tick
 * saute si document.hidden. L'arrêt sur sortie de vue est fait par
 * routingSubTab / leaveAdminHubView.
 *
 * Sécurité : TOUTES les sorties brutes (iptables, ss, ufw) et les noms de
 * conteneurs/IP passent par escapeHtml avant innerHTML, et toute valeur
 * placée ENTRE les guillemets d'un attribut par escapeAttr (convention
 * utils.js:73-88) ; les commandes
 * copiées viennent de FIREWALL_TAB_COMMANDS (constantes), jamais d'une
 * donnée reçue. Aucune écriture : aucune commande exécutée depuis ici.
 * Aucune animation ni transition ; pas de zone de défilement interne
 * (tableau des ports paginé).
 *
 * Le module ne touche ni au DOM ni à l'API au chargement (harnais Node OK,
 * cf. frontend/tests/test_admin_firewall.mjs).
 */

const FIREWALL_TABS = ['ports', 'rules', 'ufw', 'listen', 'debits', 'raw'];

// Commandes CLI affichées par onglet — textes CONSTANTS : fwCopyCommand ne
// copie JAMAIS une donnée reçue (spec §11).
const FIREWALL_TAB_COMMANDS = {
    ports: [
        "docker ps --format '{{.Names}}\\t{{.Ports}}'",
        'sudo iptables -t nat -S DOCKER',
    ],
    rules: [
        'sudo iptables -nvL DOCKER-USER --line-numbers',
        'sudo iptables -nvL INPUT --line-numbers',
        "sudo iptables -S | grep '^-P'",
        'systemctl status hub-vpn-firewall',
    ],
    ufw: ['sudo ufw status verbose'],
    listen: ['sudo ss -Hlntup'],
    debits: ['ip -s link'],
    raw: ['sudo iptables-save -c', 'sudo ip6tables-save -c'],
};

const FIREWALL_POLL_MS = 30000;        // sous-onglets techniques (§12)
const FIREWALL_DEBITS_POLL_MS = 2000;  // onglet Débits : débit instantané
const FW_PORTS_PAGE = 20;              // pagination du tableau des ports

const FW_TAB_LABELS = {
    ports: 'Ports exposés',
    rules: 'Règles',
    ufw: 'ufw',
    listen: 'Écoutes hôte',
    debits: 'Débits',
    raw: 'Brut',
};

// État de la vue (aucun effet de bord au chargement).
let fwTab = 'ports';
let fwPorts = null;        // {mappings, summary, hub_ports} | null
let fwRules = null;        // verdict read_rules (available, reason, sections, facts)
let fwHost = null;         // verdict /host-state (available, data)
let fwPrevCounters = null; // { at: <Date.now()>, data: <payload cumulé> }
let fwRates = null;        // { ifaces: {nom: {rx_bps, tx_bps, kind}}, conts: {nom: {rx_bps, tx_bps}} }
let fwCountersAt = null;
let fwCountersError = null;
let fwCountersSources = null;   // sources{docker, host} du dernier relevé (ok | unavailable) — spec §10
let fwChip = 'all';        // 'all' | 'hub' | 'apps' | 'ateliers'
let fwQuery = '';          // recherche ports (conteneur, slug, port…)
let fwPage = 1;            // pagination du tableau des ports
let fwTimer = null;        // minuteur UNIQUE du module

// Liaison « toutes les interfaces » — mêmes graphies que host_firewall.py.
const FW_ALL_INTERFACE_IPS = ['0.0.0.0', '::', '*'];

// ===== Fonctions pures =====

/** Texte brut dans <pre class="fw-pre"> — TOUJOURS échappé (spec §11). */
function fwPreHtml(text) {
    return `<pre class="fw-pre">${escapeHtml(text == null ? '' : text)}</pre>`;
}

/** Lignes de politique (commençant par « -P »), ordre conservé. */
function fwPolicyLines(text) {
    return String(text || '')
        .split('\n')
        .filter(line => line.startsWith('-P'))
        .join('\n');
}

/** Lignes concernant wg0 (contenant « wg0 » encadré d'espaces), ordre conservé. */
function fwWg0Lines(text) {
    return String(text || '')
        .split('\n')
        .filter(line => line.includes(' wg0 '))
        .join('\n');
}

/** Atelier = instance suffixée « -ws » (convention du parc, cf. apps.py). */
function fwIsAtelierMapping(mapping) {
    return String((mapping && mapping.app_slug) || '').endsWith('-ws');
}

/** Synthèse des liaisons : ports hôtes distincts / toutes interfaces / IP précise. */
function fwBindingsSummary(mappings) {
    const list = mappings || [];
    const allInterfaces = list.filter(m => FW_ALL_INTERFACE_IPS.includes(m && m.host_ip)).length;
    return {
        ports: new Set(list.map(m => m && m.host_port)).size,
        mappings: list.length,
        allInterfaces,
        specificIp: list.length - allInterfaces,
    };
}

/** Filtre du tableau des ports : chip (Tout/Hub/Applications/Ateliers) + recherche. */
function fwFilterMappings(mappings, chip, query) {
    const q = String(query || '').trim().toLowerCase();
    return (mappings || []).filter((m) => {
        if (!m) return false;
        if (chip === 'hub' && !m.hub) return false;
        if (chip === 'apps' && (m.hub || fwIsAtelierMapping(m))) return false;
        if (chip === 'ateliers' && !fwIsAtelierMapping(m)) return false;
        if (!q) return true;
        const hay = [m.container, m.app_slug, m.host_ip, m.host_port, m.container_port, m.proto]
            .map(v => String(v == null ? '' : v).toLowerCase())
            .join(' ');
        return hay.includes(q);
    });
}

/**
 * Bandeau de faits (une ligne par voie de lecture) : ip_forward / noyau /
 * version d'iptables « via le conteneur VPN », unité hub-vpn-firewall et
 * ufw « via le service hôte ». Toute source absente → mention explicite,
 * jamais une erreur.
 */
function fwFactLines(rules, host) {
    const lines = [];
    const rf = rules && rules.available ? (rules.facts || {}) : null;
    if (rf) {
        const bits = [];
        if (rf.ip_forward !== null && rf.ip_forward !== undefined) bits.push(`ip_forward = ${rf.ip_forward}`);
        if (rf.kernel) bits.push(`noyau ${rf.kernel}`);
        if (rf.iptables_version) bits.push(String(rf.iptables_version));
        lines.push(`Conteneur VPN : ${bits.join(' · ') || 'aucun fait exploitable'} (via le conteneur VPN)`);
    } else {
        lines.push('Conteneur VPN : relevé indisponible (via le conteneur VPN)');
    }
    const d = host && host.available ? (host.data || {}) : null;
    if (d) {
        const unit = ((d.units || {})['hub-vpn-firewall']) || {};
        const ufw = d.ufw || {};
        const bits = [];
        if (unit.enabled) bits.push(`unité ${unit.enabled}`);
        if (unit.active) bits.push(unit.active);
        const pol = ufw.policies || {};
        const polBits = [];
        if (pol.default_input) polBits.push(`input ${pol.default_input}`);
        if (pol.default_output) polBits.push(`output ${pol.default_output}`);
        if (pol.default_forward) polBits.push(`forward ${pol.default_forward}`);
        const ufwState = ufw.enabled === true ? 'ENABLED' : ufw.enabled === false ? 'désactivé' : 'état inconnu';
        lines.push(`hub-vpn-firewall : ${bits.join(' · ') || 'état inconnu'} — ufw : ${ufwState}`
            + `${polBits.length ? ` (${polBits.join(', ')})` : ''} (via le service hôte)`);
    } else {
        lines.push('Hôte : état indisponible (via le service hôte)');
    }
    return lines.join('\n');
}

/** Raison d'indisponibilité verbalisée (spec §8 « Quand la source manque »). */
function fwUnavailableReason(reason) {
    if (reason === 'vpn-container-stopped') return 'le conteneur VPN est arrêté';
    if (reason === 'unreachable') return 'le service hôte est injoignable';
    if (reason === 'token-missing') return 'le jeton du service hôte est absent';
    if (reason === 'host-error') return 'le service hôte a répondu en erreur';
    if (reason === 'exec-failed') return "l'exécution dans le conteneur VPN a échoué";
    return String(reason || 'raison inconnue');
}

/** Débits entre deux relevés cumulés — par interface et par conteneur. */
function fwComputeRates(prev, cur, dtMs) {
    const pick = (payload) => {
        const ifaces = {};
        const conts = {};
        for (const it of (payload && payload.interfaces) || []) {
            if (!it || !it.name) continue;
            ifaces[it.name] = { rx: it.rx_bytes || 0, tx: it.tx_bytes || 0, kind: it.kind };
        }
        for (const c of (payload && payload.containers) || []) {
            if (!c || !c.name) continue;
            conts[c.name] = { rx: c.rx_bytes || 0, tx: c.tx_bytes || 0, app_slug: c.app_slug };
        }
        return { ifaces, conts };
    };
    const p = pick(prev);
    const c = pick(cur);
    const ifaces = {};
    const conts = {};
    for (const name of new Set([...Object.keys(p.ifaces), ...Object.keys(c.ifaces)])) {
        const a = p.ifaces[name] || {};
        const b = c.ifaces[name] || {};
        const r = rateDelta({ rx: a.rx, tx: a.tx }, { rx: b.rx, tx: b.tx }, dtMs);
        ifaces[name] = { rx_bps: r.rx_bps, tx_bps: r.tx_bps, kind: b.kind || a.kind };
    }
    for (const name of new Set([...Object.keys(p.conts), ...Object.keys(c.conts)])) {
        const a = p.conts[name] || {};
        const b = c.conts[name] || {};
        const r = rateDelta({ rx: a.rx, tx: a.tx }, { rx: b.rx, tx: b.tx }, dtMs);
        conts[name] = { rx_bps: r.rx_bps, tx_bps: r.tx_bps, app_slug: b.app_slug || a.app_slug };
    }
    return { ifaces, conts };
}

// ===== Relevés (tolérants : un échec dégrade, jamais bloquant) =====

async function fwFetchPorts() {
    try {
        fwPorts = await api.getFirewallPorts();
    } catch (error) {
        fwPorts = null;
    }
}

async function fwFetchRules() {
    try {
        fwRules = await api.getFirewallRules();
    } catch (error) {
        fwRules = null;
    }
}

async function fwFetchHost() {
    try {
        fwHost = await api.getFirewallHost();
    } catch (error) {
        fwHost = null;
    }
}

async function fwFetchCounters() {
    let payload;
    try {
        payload = await api.getNetworkCounters();
    } catch (error) {
        fwCountersError = (error && error.message) || 'Compteurs indisponibles';
        fwRender();
        return;
    }
    fwCountersError = null;
    fwCountersSources = (payload && payload.sources) || null;
    const now = Date.now();
    const prev = fwPrevCounters;
    fwPrevCounters = { at: now, data: payload };
    fwRates = prev ? fwComputeRates(prev.data, payload, Math.max(1, now - prev.at)) : null;
    fwCountersAt = now;
    fwRender();
}

// ===== Polling (minuteur UNIQUE, cadence selon l'onglet) =====

function fwCadenceMs() {
    return fwTab === 'debits' ? FIREWALL_DEBITS_POLL_MS : FIREWALL_POLL_MS;
}

async function fwTick() {
    if (typeof document !== 'undefined' && document.hidden) return;   // pause : tick sauté
    if (fwTab === 'debits') {
        await fwFetchCounters();   // cadence 2 s : compteurs seulement
        return;
    }
    const jobs = [];
    if (!fwHost) jobs.push(fwFetchHost());   // bandeau de faits : service hôte
    if (fwTab === 'ports') {
        jobs.push(fwFetchPorts());
        jobs.push(fwFetchRules());   // bloc « Chaîne NAT de Docker » : alimenté dès cet onglet
    } else {
        jobs.push(fwFetchRules());   // rules / ufw / listen / raw : conteneur VPN
        if (fwTab === 'listen') jobs.push(fwFetchPorts());   // ports publiés à repérer
    }
    await Promise.all(jobs);
    fwRender();
}

function startFirewallPolling() {
    // Contrat revue T12 : effacé AVANT d'être reposé — minute unique.
    stopFirewallPolling();
    fwTick();
    fwTimer = setInterval(fwTick, fwCadenceMs());
}

function stopFirewallPolling() {
    if (fwTimer) {
        clearInterval(fwTimer);
        fwTimer = null;
    }
}

// ===== Point d'entrée délégué par admin-routing.js =====

function renderFirewallPanel(container) {
    if (!container) return;
    container.innerHTML = fwSkeletonHtml();
    // Contrat de délégation (revue T12) : ce panneau est re-rendu SANS passer
    // par routingSubTab (bouton « Actualiser », SSE) — le polling est donc
    // (re)armé ICI en stop-then-start, jamais seulement à l'ouverture.
    startFirewallPolling();
}

function fwSkeletonHtml() {
    return `
        <div class="fw-head">
            <div id="fwTabs"></div>
            <button type="button" class="btn btn-sm btn-outline-secondary"
                    data-action="fwRefresh" title="Relever à nouveau les sources visibles">Actualiser</button>
        </div>
        <div id="fwFacts" class="fw-facts"></div>
        <div id="fwPortsTools" class="d-none fw-portstools">
            <input id="fwSearchInput" type="search" class="form-control form-control-sm fw-search"
                   placeholder="Conteneur, slug, port…" value="${escapeAttr(fwQuery)}"
                   data-action="fwSearch" data-args="$el">
            <div id="fwChips" class="fw-chips"></div>
        </div>
        <div id="fwBody"></div>
    `;
}

// ===== Rendu (chaînes réécrites ; escapeHtml pour le texte, escapeAttr
// pour tout ce qui est placé entre guillemets d'un attribut) =====

function fwRender() {
    const tabs = document.getElementById('fwTabs');
    if (tabs) tabs.innerHTML = fwTabsHtml();
    const facts = document.getElementById('fwFacts');
    if (facts) facts.innerHTML = fwFactsHtml();
    const tools = document.getElementById('fwPortsTools');
    if (tools) tools.classList.toggle('d-none', fwTab !== 'ports');
    const chips = document.getElementById('fwChips');
    if (chips) chips.innerHTML = fwTab === 'ports' ? fwChipsHtml() : '';
    const body = document.getElementById('fwBody');
    if (body) body.innerHTML = fwBodyHtml();
}

function fwTabsHtml() {
    // Seconde rangée de pilules, plus petite que la rangée des sections.
    return `<div class="nav nav-pills fw-tabs" role="tablist">
        ${FIREWALL_TABS.map(tab => `
            <button type="button" class="fw-tab btn btn-sm ${fwTab === tab ? 'btn-primary' : 'btn-outline-secondary'}"
                    data-action="fwSetTab" data-args="${tab}">${FW_TAB_LABELS[tab]}</button>
        `).join('')}
    </div>`;
}

function fwFactsHtml() {
    return fwFactLines(fwRules, fwHost)
        .split('\n')
        .map(line => `<div class="fw-fact">${escapeHtml(line)}</div>`)
        .join('');
}

function fwChipsHtml() {
    const chips = [['all', 'Tout'], ['hub', 'Hub'], ['apps', 'Applications'], ['ateliers', 'Ateliers']];
    return chips.map(([value, label]) => `
        <button type="button" class="btn btn-sm rounded-pill ${fwChip === value ? 'btn-primary' : 'btn-outline-secondary'}"
                data-action="fwSetChip" data-args="${value}">${label}</button>
    `).join('');
}

function fwBodyHtml() {
    if (fwTab === 'ports') return fwPortsBodyHtml();
    if (fwTab === 'rules') return fwRulesBodyHtml();
    if (fwTab === 'ufw') return fwUfwBodyHtml();
    if (fwTab === 'listen') return fwListenBodyHtml();
    if (fwTab === 'debits') return fwDebitsBodyHtml();
    return fwRawBodyHtml();
}

/** Bloc technique : titre, commande CLI (constante) + bouton Copier, contenu. */
function fwBlockHtml(title, commandIndex, innerHtml, viaText) {
    const cmd = (FIREWALL_TAB_COMMANDS[fwTab] || [])[commandIndex] || '';
    return `
        <div class="fw-block">
            <div class="fw-block-head">
                <b>${escapeHtml(title)}</b>
                ${viaText ? `<span class="fw-via">${escapeHtml(viaText)}</span>` : ''}
            </div>
            ${cmd ? `
            <div class="fw-command">
                <code>${escapeHtml(cmd)}</code>
                <button type="button" class="btn btn-sm btn-outline-secondary" data-action="fwCopyCommand" data-args="$el" data-index="${commandIndex}">Copier</button>
            </div>` : ''}
            ${innerHtml}
        </div>
    `;
}

/** Écran « Quand la source manque » (spec §8) : message, raison, commandes. */
function fwUnavailableHtml(subject, reason, commands) {
    const cmds = (commands || []).map(cmd => `
        <div class="fw-command">
            <code>${escapeHtml(cmd)}</code>
            <button type="button" class="btn btn-sm btn-outline-secondary" data-action="fwCopyCommand" data-args="$el" data-index="${(FIREWALL_TAB_COMMANDS[fwTab] || []).indexOf(cmd)}">Copier</button>
        </div>
    `).join('');
    return `
        <div class="fw-block fw-unavailable">
            <b>Relevé indisponible</b>
            <p class="fw-reason">${escapeHtml(subject)} — ${escapeHtml(fwUnavailableReason(reason))}.</p>
            <p class="fw-reason">Passez la commande vous-même :</p>
            ${cmds}
        </div>
    `;
}

// ----- Onglet « Ports exposés » (DNAT Docker, spec §8) -----

function fwPortsBodyHtml() {
    if (!fwPorts || !Array.isArray(fwPorts.mappings)) {
        return fwUnavailableHtml('Ports publiés par Docker', 'exec-failed', FIREWALL_TAB_COMMANDS.ports);
    }
    const mappings = fwFilterMappings(fwPorts.mappings, fwChip, fwQuery);
    const summary = fwBindingsSummary(fwPorts.mappings);
    const pct = summary.mappings > 0
        ? Math.round((summary.allInterfaces * 100) / summary.mappings)
        : 0;
    const pages = Math.max(1, Math.ceil(mappings.length / FW_PORTS_PAGE));
    fwPage = Math.min(Math.max(1, fwPage), pages);
    const slice = mappings.slice((fwPage - 1) * FW_PORTS_PAGE, fwPage * FW_PORTS_PAGE);
    const rows = slice.map(m => `
        <tr data-fw-row>
            <td>${escapeHtml(m.container || '—')}
                ${m.hub ? '<span class="badge bg-primary">hub</span>' : ''}
                ${fwIsAtelierMapping(m) ? '<span class="badge bg-warning text-dark">atelier</span>' : ''}</td>
            <td><code>${escapeHtml(String(m.host_ip || ''))}:${escapeHtml(String(m.host_port ?? ''))}</code></td>
            <td><code>${escapeHtml(String(m.container_port ?? ''))}</code></td>
            <td>${escapeHtml(m.proto || 'tcp')}</td>
            <td>${FW_ALL_INTERFACE_IPS.includes(m.host_ip) ? 'toutes interfaces' : `IP précise ${escapeHtml(String(m.host_ip || ''))}`}</td>
        </tr>
    `).join('');
    const hubPorts = fwPorts.hub_ports || {};
    const hubLine = hubPorts.api || hubPorts.frontend || hubPorts.https
        ? `<p class="fw-reason mb-1">Services attendus du Hub — API ${escapeHtml(String(hubPorts.api ?? '—'))}
           · Front ${escapeHtml(String(hubPorts.frontend ?? '—'))}
           · HTTPS ${escapeHtml(String(hubPorts.https ?? '—'))}${hubPorts.https_enabled ? ' (activé)' : ' (désactivé)'}</p>`
        : '';
    return `
        ${fwBlockHtml('Résumé', 0, `
            <p class="fw-reason mb-1">${summary.ports} ports, ${summary.mappings} règles,
               liaison toutes interfaces : ${pct}&nbsp;% (${summary.allInterfaces} sur ${summary.mappings})</p>
            ${hubLine}
        `, 'via l’API Docker')}
        ${fwBlockHtml('Tableau DNAT de Docker', 0, `
            <table class="table table-sm table-striped fw-table mb-1">
                <thead><tr><th>Conteneur</th><th>Hôte:port</th><th>Conteneur:port</th><th>Proto</th><th>Liaison</th></tr></thead>
                <tbody>${rows || '<tr><td colspan="5" class="text-muted">Aucune liaison publiée sur ce filtre.</td></tr>'}</tbody>
            </table>
            ${pages > 1 ? `
            <div class="d-flex align-items-center gap-2">
                <button type="button" class="btn btn-sm btn-outline-secondary" data-action="fwPortsPage" data-args="-1" ${fwPage <= 1 ? 'disabled' : ''}>←</button>
                <span class="fw-muted">page ${fwPage} / ${pages}</span>
                <button type="button" class="btn btn-sm btn-outline-secondary" data-action="fwPortsPage" data-args="1" ${fwPage >= pages ? 'disabled' : ''}>→</button>
                <span class="fw-muted ms-2">${mappings.length} liaison${mappings.length > 1 ? 's' : ''}</span>
            </div>` : ''}
        `, 'via l’API Docker')}
        ${fwBlockHtml('Chaîne NAT de Docker', 1, (!fwRules || !fwRules.available)
            ? fwUnavailableHtml('Chaîne NAT de Docker', (fwRules && fwRules.reason) || 'vpn-container-stopped', [FIREWALL_TAB_COMMANDS.ports[1]])
            : fwPreHtml((fwRules.sections && fwRules.sections.nat_docker) || ''), 'via le conteneur VPN')}
    `;
}

// ----- Onglet « Règles » (iptables via le conteneur VPN) -----

function fwRulesBodyHtml() {
    if (!fwRules || !fwRules.available) {
        return fwUnavailableHtml('Règles iptables', (fwRules && fwRules.reason) || 'vpn-container-stopped',
            FIREWALL_TAB_COMMANDS.rules);
    }
    const sections = fwRules.sections || {};
    const unit = fwHost && fwHost.available ? (((fwHost.data || {}).units || {})['hub-vpn-firewall']) || {} : null;
    const unitText = unit
        ? `<p class="fw-reason mb-1">unité ${escapeHtml(String(unit.enabled ?? '—'))} · ${escapeHtml(String(unit.active ?? '—'))} (via le service hôte)</p>`
        : '<p class="fw-reason mb-1">état de l’unité indisponible (via le service hôte)</p>';
    const wg0 = fwWg0Lines(sections.input);
    const policies = fwPolicyLines(sections.policies);
    return `
        ${fwBlockHtml('hub-vpn-firewall.service', 3, unitText, 'via le service hôte')}
        ${fwBlockHtml('DOCKER-USER', 0, fwPreHtml(sections.docker_user), 'via le conteneur VPN')}
        ${fwBlockHtml('Lignes wg0 de INPUT', 1, wg0
            ? `<div class="fw-pre fw-pre-hit">${escapeHtml(wg0)}</div>`
            : '<p class="fw-reason mb-0">aucune ligne wg0 dans INPUT</p>', 'via le conteneur VPN')}
        ${fwBlockHtml('INPUT complet', 1, fwPreHtml(sections.input), 'via le conteneur VPN')}
        ${fwBlockHtml('Politiques par défaut', 2, fwPreHtml(policies), 'via le conteneur VPN')}
    `;
}

// ----- Onglet « ufw » (fichiers du service hôte + chaînes ufw-*) -----

function fwUfwBodyHtml() {
    if (!fwRules || !fwRules.available) {
        return fwUnavailableHtml('Règles ufw', (fwRules && fwRules.reason) || 'vpn-container-stopped',
            FIREWALL_TAB_COMMANDS.ufw);
    }
    const sections = fwRules.sections || {};
    const ufwChains = String(sections.iptables_save || '')
        .split('\n')
        .filter(line => line.includes('ufw-'))
        .join('\n');
    const d = fwHost && fwHost.available ? (fwHost.data || {}) : null;
    const ufwState = d ? (d.ufw || {}) : null;
    const enabled = ufwState
        ? (ufwState.enabled === true ? 'ENABLED' : ufwState.enabled === false ? 'désactivé' : 'état inconnu')
        : 'état inconnu';
    const pol = ufwState ? (ufwState.policies || {}) : {};
    const polText = ufwState
        ? `<p class="fw-reason mb-1">${escapeHtml(enabled)} — politiques par défaut :
           input ${escapeHtml(String(pol.default_input ?? '—'))} ·
           output ${escapeHtml(String(pol.default_output ?? '—'))} ·
           forward ${escapeHtml(String(pol.default_forward ?? '—'))} (via le service hôte)</p>`
        : '<p class="fw-reason mb-1">état ufw indisponible (via le service hôte)</p>';
    return `
        ${fwBlockHtml('État ufw', 0, polText, 'via le service hôte')}
        ${fwBlockHtml('Chaînes ufw-* (iptables-save)', 0, ufwChains
            ? fwPreHtml(ufwChains)
            : '<p class="fw-reason mb-0">aucune chaîne ufw-* — ufw est probablement inactif</p>', 'via le conteneur VPN')}
    `;
}

// ----- Onglet « Écoutes hôte » (ss -Hlntu, ports publiés repérés) -----

function fwListenBodyHtml() {
    if (!fwRules || !fwRules.available) {
        return fwUnavailableHtml('Écoutes de l’hôte', (fwRules && fwRules.reason) || 'vpn-container-stopped',
            FIREWALL_TAB_COMMANDS.listen);
    }
    const listen = String((fwRules.sections || {}).listen || '');
    const published = new Set(((fwPorts && fwPorts.mappings) || []).map(m => String(m.host_port)));
    const lines = listen.split('\n').map((line) => {
        const hit = [...line.matchAll(/[:.](\d+)\s/g)].some(m => published.has(m[1]));
        return `<span class="fw-line${hit ? ' fw-hit' : ''}">${escapeHtml(line)}\n</span>`;
    }).join('');
    const portsText = published.size > 0
        ? `<p class="fw-reason mb-1">Ports publiés par Docker (mis en évidence) :
           ${escapeHtml([...published].sort((a, b) => Number(a) - Number(b)).join(', '))} — sans nom de processus.</p>`
        : '<p class="fw-reason mb-1">aucun port publié par Docker repéré.</p>';
    return `
        ${fwBlockHtml('Écoutes de l’hôte', 0, `
            ${portsText}
            <pre class="fw-pre">${lines}</pre>
        `, 'via le conteneur VPN (espace réseau de l’hôte)')}
    `;
}

// ----- Onglet « Débits » (interfaces + conteneurs, débit instantané) -----

function fwDebitsBodyHtml() {
    const cmd = FIREWALL_TAB_COMMANDS.debits[0];
    const commandHtml = `
        <div class="fw-command">
            <code>${escapeHtml(cmd)}</code>
            <button type="button" class="btn btn-sm btn-outline-secondary" data-action="fwCopyCommand" data-args="$el" data-index="0">Copier</button>
        </div>
    `;
    if (fwCountersError && !fwRates) {
        return `${commandHtml}<div class="fw-reason">${escapeHtml(fwCountersError)}</div>`;
    }
    if (!fwRates) {
        return `${commandHtml}<div class="fw-reason">Débits visibles après deux relevés — cadence 2 s.</div>`;
    }
    // Sources du relevé (spec §3/§10) : une source morte s'affiche « Non disponible », jamais des zéros.
    const sources = fwCountersSources || {};
    const hostDown = Boolean(sources.host && sources.host !== 'ok');
    const dockerDown = Boolean(sources.docker && sources.docker !== 'ok');
    const ifRows = Object.entries(fwRates.ifaces)
        .filter(([, r]) => (r.rx_bps || 0) + (r.tx_bps || 0) > 0)
        .sort((a, b) => ((b[1].rx_bps || 0) + (b[1].tx_bps || 0)) - ((a[1].rx_bps || 0) + (a[1].tx_bps || 0)))
        .slice(0, 12)
        .map(([name, r]) => `
            <tr data-fw-row>
                <td>${escapeHtml(name)}</td>
                <td>${escapeHtml(String(r.kind || '—'))}</td>
                <td class="fw-num">${escapeHtml(formatRateFr(r.rx_bps))}</td>
                <td class="fw-num">${escapeHtml(formatRateFr(r.tx_bps))}</td>
            </tr>
        `).join('');
    const ctRows = Object.entries(fwRates.conts)
        .filter(([, r]) => (r.rx_bps || 0) + (r.tx_bps || 0) > 0)
        .sort((a, b) => ((b[1].rx_bps || 0) + (b[1].tx_bps || 0)) - ((a[1].rx_bps || 0) + (a[1].tx_bps || 0)))
        .slice(0, 12)
        .map(([name, r]) => `
            <tr data-fw-row>
                <td>${escapeHtml(name)}</td>
                <td>${escapeHtml(String(r.app_slug || '—'))}</td>
                <td class="fw-num">${escapeHtml(formatRateFr(r.rx_bps))}</td>
                <td class="fw-num">${escapeHtml(formatRateFr(r.tx_bps))}</td>
            </tr>
        `).join('');
    const fresh = fwCountersAt ? `relevé il y a ${Math.max(0, Math.round((Date.now() - fwCountersAt) / 1000))} s` : 'relevé en cours…';
    return `
        ${commandHtml}
        ${fwBlockHtml('Interfaces de l’hôte (débit instantané)', 0, `
            <table class="table table-sm table-striped fw-table mb-1">
                <thead><tr><th>Interface</th><th>Nature</th><th>Reçu</th><th>Envoyé</th></tr></thead>
                <tbody>${hostDown ? '<tr><td colspan="4" class="fw-reason">Non disponible — le service hôte ne répond pas (route /interfaces).</td></tr>' : (ifRows || '<tr><td colspan="4" class="text-muted">Aucun débit mesuré.</td></tr>')}</tbody>
            </table>
        `, 'via le service hôte')}
        ${fwBlockHtml('Conteneurs', 0, `
            <table class="table table-sm table-striped fw-table mb-0">
                <thead><tr><th>Conteneur</th><th>Application</th><th>Reçu</th><th>Envoyé</th></tr></thead>
                <tbody>${dockerDown ? '<tr><td colspan="4" class="fw-reason">Non disponible — l’API Docker ne répond pas.</td></tr>' : (ctRows || '<tr><td colspan="4" class="text-muted">Aucun débit mesuré.</td></tr>')}</tbody>
            </table>
        `, 'via l’API Docker')}
        <p class="fw-muted mt-2 mb-0">${escapeHtml(fresh)}</p>
    `;
}

// ----- Onglet « Brut » (iptables-save, copier + télécharger) -----

function fwRawBodyHtml() {
    if (!fwRules || !fwRules.available) {
        return fwUnavailableHtml('Sorties brutes', (fwRules && fwRules.reason) || 'vpn-container-stopped',
            FIREWALL_TAB_COMMANDS.raw);
    }
    const sections = fwRules.sections || {};
    return `
        ${fwBlockHtml('iptables-save -c', 0, fwPreHtml(sections.iptables_save), 'via le conteneur VPN')}
        ${fwBlockHtml('ip6tables-save -c', 1, fwPreHtml(sections.ip6tables_save), 'via le conteneur VPN')}
        <button type="button" class="btn btn-sm btn-outline-secondary" data-action="fwDownloadRaw">
            Télécharger les deux sorties (fichier texte)
        </button>
    `;
}

// ===== Interactions (handlers globaux — délégation data-action) =====

function fwSetTab(tab) {
    if (!FIREWALL_TABS.includes(tab)) return;
    if (tab === fwTab) return;
    fwTab = tab;
    fwPage = 1;
    fwRender();
    // La cadence suit l'onglet : stop-then-start du minuteur unique.
    startFirewallPolling();
}

/**
 * Copie la commande CLI CONSTANTe de l'onglet courant (index du bouton) —
 * jamais une donnée reçue (spec §11).
 */
async function fwCopyCommand(button) {
    const cmds = FIREWALL_TAB_COMMANDS[fwTab] || [];
    const cmd = cmds[Number(button && button.dataset ? button.dataset.index : -1)];
    if (!cmd) return;
    await copyToClipboard(cmd);
}

function fwSetChip(chip) {
    if (!['all', 'hub', 'apps', 'ateliers'].includes(chip)) return;
    fwChip = chip;
    fwPage = 1;
    fwRender();
}

function fwSearch(input) {
    fwQuery = String((input && input.value) || '').trim();
    fwPage = 1;
    fwRender();
}

function fwPortsPage(dir) {
    const total = fwFilterMappings((fwPorts && fwPorts.mappings) || [], fwChip, fwQuery).length;
    const pages = Math.max(1, Math.ceil(total / FW_PORTS_PAGE));
    fwPage = Math.min(Math.max(1, fwPage + Number(dir || 0)), pages);
    fwRender();
}

/** Releve à nouveau les sources visibles (bouton « Actualiser »). */
function fwRefresh() {
    fwHost = null;
    fwPorts = null;
    fwTick();
}

/** Télécharge iptables-save + ip6tables-save dans un fichier texte. */
function fwDownloadRaw() {
    const sections = (fwRules && fwRules.available && fwRules.sections) || null;
    const raw = sections ? (sections.iptables_save || sections.ip6tables_save) : '';
    if (!raw) {
        if (typeof showToast === 'function') {
            showToast('Rien à télécharger', 'Relevé indisponible — passez les commandes CLI affichées', 'warning');
        }
        return;
    }
    const text = [
        `# iptables-save -c — relevé du ${new Date().toISOString()}`,
        sections.iptables_save || '',
        '',
        '# ip6tables-save -c',
        sections.ip6tables_save || '',
    ].join('\n');
    const blob = new Blob([text], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'hub-firewall-raw.txt';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

// Les fonctions restent globales pour les handlers data-action inline
// (constantes comprises : les `const` top-level d'un script classique ne
// sont PAS posées sur window — l'assign explicite est obligatoire).
Object.assign(window, {
    FIREWALL_TABS, FIREWALL_TAB_COMMANDS, FIREWALL_POLL_MS, FIREWALL_DEBITS_POLL_MS,
    fwPreHtml, fwPolicyLines, fwWg0Lines, fwBindingsSummary, fwFilterMappings, fwFactLines,
    fwComputeRates,
    renderFirewallPanel, fwRender, startFirewallPolling, stopFirewallPolling,
    fwSetTab, fwCopyCommand, fwSetChip, fwSearch, fwPortsPage, fwRefresh, fwDownloadRaw,
});
