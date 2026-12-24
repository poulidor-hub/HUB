// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Hub Application — Vue admin « Accès & routage » (chantier B)
 *
 * Maquette B-v2 validée :
 * - Bandeau d'état : zone (éditable, confirmation renforcée), résolveur,
 *   wildcard PKI, IP serveur (éditable), dernière erreur de publication.
 * - Onglet Applications : liste compacte + panneau de détail (URL canonique,
 *   nom de routage éditable, statuts, fallback ports lecture seule, actions).
 * - Onglet Services tiers : liste + ajout/édition/suppression.
 * - Onglet Ports : lecture seule + libération d'orphelins (transition).
 * - Onglets Firewall / Connexions : contenu délégué à admin-firewall.js et
 *   admin-connections.js (Tasks 13-14) — le bandeau d'état et l'écran
 *   « non configuré » ne concernent que les trois onglets de routage, les
 *   cinq pilules restent rendues sans zone configurée.
 * - Publication AUTOMATIQUE : aucun bouton « propager » — toute modification
 *   est publiée immédiatement dans la zone. Temps réel (Task 3 plan temps
 *   réel) : le poll 5 s est SUPPRIMÉ — chaque mutation/publication émet
 *   `routing_updated` (broadcast) et ce module refetch via le bus HubEvents.
 *   Fallbacks : refetch à l'ouverture de la vue (loadAdminHubTool) et après
 *   chaque action locale.
 *
 * Icônes : sprite Lucide uniquement (hubIcon, admin-hub.js) — ni emojis ni
 * classes Bootstrap Icons.
 *
 * Charte : pas d'animations (perf/stabilité) ; tokens HUBCSS/Bootstrap existants.
 */

let routingState = null;
let routingSelectedSlug = null;
let routingActiveSubTab = 'apps';

// Cinq sous-onglets de l'outil : les trois onglets du routage par noms plus
// les deux outils délégués à leurs modules dédiés (Tasks 13-14).
const ROUTING_SUB_TABS = ['apps', 'services', 'ports', 'firewall', 'connections'];

// Vrai pour les onglets qui dépendent de la zone : seuls ceux-ci affichent le
// bandeau d'état et l'écran « non configuré » — firewall/connections restent
// accessibles même sans zone configurée.
function isRoutingTab(key) {
    return key === 'apps' || key === 'services' || key === 'ports';
}

function routingIcon(name, extraClass) {
    // hubIcon (admin-hub.js, chargé après ce module dans index.html) rend
    // l'icône via le sprite Lucide. Garde typeof : le module reste chargeable
    // seul (harnais Node, cf. HubEvents ci-dessous).
    return typeof hubIcon === 'function' ? hubIcon(name, extraClass) : '';
}

// ===== Temps réel : sse:routing_updated (remplace le poll 5 s supprimé) =====
// Backend : routes/routing.py émet {action: 'mutated', zone?} après chaque
// mutation et routing_service.publish émet {action: 'published', zone?} à la
// fin d'une publication réussie. La donnée de l'event n'est PAS lue : le
// refetch est inconditionnel (simple et sûr — contrat plan Task 3).

let _routingResyncTimer = null;

function onSSERoutingUpdated() {
    // Vue fermée : no-op — l'ouverture refetch déjà (loadAdminHubTool
    // 'routing' → loadRoutingAdmin, fallback Review Focus 1).
    const panel = document.getElementById('tabRouting');
    if (!panel || panel.classList.contains('d-none')) return;
    // mutated + published arrivent rapprochés (mutation → publish async) :
    // debounce court, un seul refetch.
    if (_routingResyncTimer) clearTimeout(_routingResyncTimer);
    _routingResyncTimer = setTimeout(() => {
        _routingResyncTimer = null;
        loadRoutingState(true);
    }, 250);
}

// hub-events.js est chargé avant admin-routing.js (cf. index.html). Garde
// d'existence : le module doit rester chargable seul (harnais Node).
if (typeof HubEvents !== 'undefined') {
    HubEvents.on('sse:routing_updated', onSSERoutingUpdated);
}

// ===== Chargement =====

async function loadRoutingAdmin() {
    await loadRoutingState();
}

async function loadRoutingState(silent = false) {
    try {
        routingState = await api.getRoutingState();
        renderRoutingAdmin();
    } catch (error) {
        if (error && error.status === 403) {
            // 403 : session refusée — plus de polling (supprimé) ; le refetch
            // à la prochaine ouverture de la vue reste le fallback.
            console.warn('Routage : accès refusé (403).');
            return;
        }
        if (!silent) {
            const container = document.getElementById('routingContent');
            if (container) {
                container.innerHTML =
                    `<div class="alert alert-danger m-3">Chargement du routage impossible : ${escapeHtmlRouting(error.message)}</div>`;
            }
        }
    }
}

function escapeHtmlRouting(text) {
    const div = document.createElement('div');
    div.textContent = text == null ? '' : String(text);
    return div.innerHTML.replace(/"/g, '&quot;');
}

// ===== Rendu principal =====

function renderRoutingSubTabs() {
    const s = routingState;
    const labels = {
        apps: 'Applications',
        services: `Services tiers (${(s.services || []).length})`,
        ports: 'Ports — lecture seule',
        firewall: 'Firewall',
        connections: 'Connexions',
    };
    return `
        <div class="d-flex justify-content-between align-items-center mb-3">
            <ul class="nav nav-pills mb-0" id="routingSubTabs">
                ${ROUTING_SUB_TABS.map(tab => `
                    <li class="nav-item"><button class="nav-link ${routingActiveSubTab === tab ? 'active' : ''}" data-action="routingSubTab" data-args="$el" data-subtab="${tab}">${labels[tab]}</button></li>
                `).join('')}
            </ul>
            <button class="btn btn-outline-secondary btn-sm" data-action="loadRoutingAdmin" title="Recharger l'état du routage">
                ${routingIcon('refresh-cw', 'me-1')}Actualiser
            </button>
        </div>
    `;
}

function renderRoutingAdmin() {
    const container = document.getElementById('routingContent');
    if (!container || !routingState) return;

    const s = routingState;

    // Firewall / Connexions : contenu délégué aux modules dédiés (Tasks
    // 13-14). Ni le bandeau d'état ni l'écran « non configuré » ne
    // s'appliquent — les cinq pilules restent rendues sans zone configurée.
    // Fonctions pas encore définies ici : gardes typeof obligatoires.
    if (!isRoutingTab(routingActiveSubTab)) {
        container.innerHTML = `
            ${renderRoutingSubTabs()}
            <div id="routingSubContent"></div>
        `;
        const dedicated = document.getElementById('routingSubContent');
        if (routingActiveSubTab === 'firewall') {
            if (typeof renderFirewallPanel === 'function') renderFirewallPanel(dedicated);
        } else if (typeof renderConnectionsPanel === 'function') {
            renderConnectionsPanel(dedicated);
        }
        return;
    }

    if (!s.configured) {
        // Les cinq pilules restent rendues sans zone (firewall/connections
        // compris, spec §13) : la carte « non configuré » passe sous les
        // pilules, le bandeau d'état reste réservé au routage configuré.
        container.innerHTML = `
            ${renderRoutingSubTabs()}
            ${renderRoutingNotConfigured()}
        `;
        return;
    }

    container.innerHTML = `
        ${renderRoutingBanner()}
        ${renderRoutingSubTabs()}
        <div id="routingSubContent"></div>
    `;

    const sub = document.getElementById('routingSubContent');
    if (routingActiveSubTab === 'services') {
        sub.innerHTML = renderRoutingServices();
    } else if (routingActiveSubTab === 'ports') {
        sub.innerHTML = `
            <div class="alert alert-warning py-2 small">
                ${routingIcon('clock', 'me-1')}Fallback pendant la transition —
                les noms <code>&lt;slug&gt;.hub.&lt;zone&gt;</code> remplacent ces ports quand le LAN passe au résolveur du hub.
                Aucun port n'est éditable : l'allocation est automatique au déploiement.
            </div>
            <button class="btn btn-sm btn-outline-primary mb-2" data-action="routingCopyHostsBlock">
                ${routingIcon('copy', 'me-1')}Copier le bloc hosts (poste LAN, transition)
            </button>
            <div id="routingPortsReadOnly"></div>
        `;
        loadRoutingPortsReadOnly();
    } else {
        sub.innerHTML = renderRoutingApps();
    }
}

function renderRoutingNotConfigured() {
    return `
        <div class="card">
            <div class="card-body">
                <h5>${routingIcon('signpost', 'me-2')}Routage par noms — non configuré</h5>
                <p class="text-muted mb-3">
                    Choisissez la zone interne du hub : les applications deviennent
                    joignables en <code>https://&lt;slug&gt;.&lt;zone&gt;</code> via le VPN (le résolveur est
                    poussé dans les configs WireGuard). Les accès par IP:ports restent valides
                    pendant toute la transition.
                </p>
                <div class="row g-2 align-items-center" style="max-width:560px">
                    <div class="col-auto flex-grow-1">
                        <input class="form-control" id="routingZoneInput"
                               placeholder="ex. hub.example.lan" value="">
                    </div>
                    <div class="col-auto">
                        <button class="btn btn-primary" data-action="routingConfigureZone">Configurer</button>
                    </div>
                </div>
                ${routingState && routingState.last_error ? `<div class="alert alert-danger mt-3 mb-0 small">${escapeHtmlRouting(routingState.last_error)}</div>` : ''}
            </div>
        </div>
    `;
}

function renderRoutingBanner() {
    const s = routingState;
    const err = s.last_error
        ? `<div class="alert alert-danger py-2 mb-2 small">${routingIcon('triangle-alert', 'me-1')}${escapeHtmlRouting(s.last_error)}</div>`
        : '';
    const wildcard = s.wildcard
        ? `<span class="badge bg-success">${routingIcon('lock')} wildcard valide — ${escapeHtmlRouting(String(s.wildcard.expires_at).slice(0, 10))}</span>`
        : `<span class="badge bg-secondary">${routingIcon('lock')} wildcard absent</span>`;
    const resolver = s.resolver.active
        ? `<span class="badge bg-success">● Résolveur actif · ${s.resolver.count} noms</span>`
        : `<span class="badge bg-warning text-dark">● Résolveur arrêté</span>`;
    return `
        ${err}
        <div class="d-flex flex-wrap gap-2 align-items-center mb-3 p-2 rounded border">
            <span class="badge bg-primary fs-6">hub : ${escapeHtmlRouting(s.zone)}
                <button class="btn btn-link btn-sm text-white p-0 ms-1" data-action="routingEditZone" title="Changer de zone">${routingIcon('pencil')}</button>
            </span>
            ${resolver}
            ${wildcard}
            <span class="ms-auto text-muted small">
                IP serveur : <code>${escapeHtmlRouting(getSettingsRoutingIp())}</code>
                <button class="btn btn-link btn-sm p-0" data-action="routingEditIp" title="Modifier l'IP du hub">${routingIcon('pencil')}</button>
                · publication automatique
            </span>
        </div>
    `;
}

function getSettingsRoutingIp() {
    // L'IP effective est servie par /api/config/network (état) — mémo locale simple.
    return routingState._hubHost || routingState.hub_host || 'auto';
}

function renderRoutingApps() {
    const s = routingState;
    const apps = [...s.apps].sort((a, b) => (a.is_workshop - b.is_workshop) || a.slug.localeCompare(b.slug));
    const selected = apps.find(a => a.slug === routingSelectedSlug) || apps[0] || null;
    return `
        <div class="row g-3">
            <div class="col-md-5">
                <div class="list-group routing-app-list">
                    ${apps.map(a => `
                        <button class="list-group-item list-group-item-action ${selected && selected.slug === a.slug ? 'active' : ''}"
                                data-action="routingSelectApp" data-args="$el" data-slug="${escapeHtmlRouting(a.slug)}">
                            <span>${escapeHtmlRouting(a.name)}</span>
                            ${a.is_workshop ? '<span class="badge bg-warning text-dark ms-1">atelier</span>' : ''}
                            ${a.is_remote ? '<span class="badge bg-info text-dark ms-1">distante</span>' : ''}
                            <span class="float-end">${a.published ? '<span class="text-success">●</span>' : '<span class="text-muted">○</span>'}</span>
                            <br><code class="small ${selected && selected.slug === a.slug ? '' : 'text-muted'}">${escapeHtmlRouting(a.dns_name || a.slug)}</code>
                        </button>
                    `).join('')}
                </div>
            </div>
            <div class="col-md-7">
                ${selected ? renderRoutingAppDetail(selected) : '<div class="text-muted p-3">Sélectionnez une application.</div>'}
            </div>
        </div>
    `;
}

function renderRoutingAppDetail(app) {
    const zone = routingState.zone;
    const fqdn = app.dns_name ? `${app.dns_name}.${zone}` : '';
    const fb = app.fallback || {};
    const fbLabel = (fb.api || fb.front)
        ? `API <code>${fb.api ?? '—'}</code> · Front <code>${fb.front ?? '—'}/${fb.https ?? '—'}</code>`
        : '<span class="text-muted">aucune allocation</span>';
    const stateIcon = app.is_active ? '<span class="text-success">▶ conteneur actif</span>' : '<span class="text-muted">⏸ conteneur arrêté</span>';
    return `
        <div class="card">
            <div class="card-body">
                <div class="d-flex align-items-center gap-2 mb-3">
                    <b>${escapeHtmlRouting(app.name)}</b>
                    ${app.is_workshop ? '<span class="badge bg-warning text-dark">atelier</span>' : ''}
                    ${app.is_remote ? '<span class="badge bg-info text-dark">distante</span>' : ''}
                    ${stateIcon}
                </div>
                <div class="d-flex align-items-center gap-2 border rounded p-2 mb-3">
                    ${fqdn
                        ? `<code class="text-primary fw-bold">https://${escapeHtmlRouting(fqdn)}</code>
                           <span class="ms-auto">
                             <button class="btn btn-sm btn-outline-secondary" data-action="routingCopyUrl" data-args="$el" data-url="https://${escapeHtmlRouting(fqdn)}">${routingIcon('copy')} copier</button>
                             <button class="btn btn-sm btn-primary" data-action="routingOpenUrl" data-args="$el" data-url="https://${escapeHtmlRouting(fqdn)}">ouvrir ↗</button>
                           </span>`
                        : '<span class="text-muted">aucun nom de routage</span>'}
                </div>
                <div class="mb-2">
                    <span class="text-muted small">Nom de routage (publié à l'enregistrement)</span><br>
                    <code class="border rounded px-2 py-1">${escapeHtmlRouting(app.dns_name || app.slug)}</code><span class="text-muted">.${escapeHtmlRouting(zone)}</span>
                    <button class="btn btn-link btn-sm p-0" data-action="routingRename" data-args="$el" data-slug="${escapeHtmlRouting(app.slug)}" data-current="${escapeHtmlRouting(app.dns_name || app.slug)}">${routingIcon('pencil')} renommer</button>
                </div>
                <div class="small mb-2">
                    Statuts : <span class="${app.published ? 'text-success' : 'text-muted'}">${app.published ? '● DNS publié' : '○ non publié'}</span>
                    · ${routingIcon('lock')} cert wildcard partagé
                </div>
                <div class="small text-muted mb-2">
                    Fallback ports (transition) : ${fbLabel}
                </div>
                <button class="btn btn-sm btn-outline-secondary mb-3" data-action="routingTestResolve" data-args="$el" data-slug="${escapeHtmlRouting(app.slug)}">${routingIcon('search')} tester la résolution</button>
                <button class="btn btn-sm btn-outline-secondary" data-action="routingOpenApp" data-slug="${escapeHtmlRouting(app.slug)}">${routingIcon('settings')} Gérer l'app →</button>
            </div>
        </div>
    `;
}

function renderRoutingServices() {
    const s = routingState;
    return `
        <div class="d-flex justify-content-between align-items-center mb-2">
            <span class="text-muted small">Flux externes routés par nom — services tiers, hors parc, exposés via le hub.</span>
            <button class="btn btn-sm btn-outline-primary" data-action="routingAddService">
                ${routingIcon('plus', 'me-1')}Publier un service tiers
            </button>
        </div>
        <div class="list-group">
            ${s.services.map(sv => `
                <div class="list-group-item d-flex justify-content-between align-items-center">
                    <div>
                        <b>${escapeHtmlRouting(sv.name)}</b>
                        ${sv.is_enabled ? '<span class="text-success ms-1">● routé</span>' : '<span class="text-muted ms-1">○ désactivé</span>'}
                        <br><code class="text-primary small">${escapeHtmlRouting(sv.dns_name)}</code>
                        <span class="text-muted small">→ ${escapeHtmlRouting(sv.target_url)}</span>
                    </div>
                    <div class="btn-group">
                        <button class="btn btn-sm btn-outline-secondary" data-action="routingEditService" data-args="$el" data-id="${sv.id}">${routingIcon('pencil')}</button>
                        <button class="btn btn-sm btn-outline-danger" data-action="routingDeleteService" data-args="$el" data-id="${sv.id}" data-name="${escapeHtmlRouting(sv.name)}">${routingIcon('trash-2')}</button>
                    </div>
                </div>
            `).join('') || '<div class="text-muted p-3">Aucun service tiers routé.</div>'}
        </div>
    `;
}

// ===== Actions (handlers globaux — pattern inline des modules admin-*) =====

async function routingConfigureZone() {
    const input = document.getElementById('routingZoneInput');
    const zone = (input?.value || '').trim().toLowerCase();
    if (!zone) { showToast('Zone requise', 'Saisissez la zone interne (ex. hub.example.lan)', 'danger'); return; }
    if (!confirm(`Configurer la zone « ${zone} » ?\n\nUn certificat wildcard sera émis et les applications deviennent joignables en https://<slug>.${zone} (via VPN).`)) return;
    try {
        await api.putRoutingZone(zone);
        showToast('Zone configurée', `Routage par noms actif sur ${zone}`, 'success');
        await loadRoutingState();
    } catch (error) {
        showToast('Erreur', error.message, 'danger');
    }
}

async function routingEditZone() {
    const current = routingState?.zone || '';
    const next = prompt(`Nouvelle zone interne (tous les noms changent, un nouveau wildcard sera émis) :`, current);
    if (next === null) return;
    const zone = next.trim().toLowerCase();
    if (!zone || zone === current) return;
    if (!confirm(`Changer la zone « ${current} » → « ${zone} » ?\n\nTous les noms d'applications changent : les bookmarks existants devront être mis à jour.`)) return;
    try {
        await api.putRoutingZone(zone);
        showToast('Zone mise à jour', `Routage actif sur ${zone}`, 'success');
        await loadRoutingState();
    } catch (error) {
        showToast('Erreur', error.message, 'danger');
    }
}

async function routingEditIp() {
    const current = getSettingsRoutingIp();
    const next = prompt(`IP du serveur Hub (utilisée par les enregistrements DNS et les configs WireGuard) :`, current === 'auto' ? '' : current);
    if (next === null) return;
    const ip = next.trim();
    if (!ip) return;
    try {
        await api.setHubHost(ip);
        showToast('IP mise à jour', `hub_host = ${ip} — zone republiée`, 'success');
        await loadRoutingState();
    } catch (error) {
        showToast('Erreur', error.message, 'danger');
    }
}

function routingSelectApp(target) {
    routingSelectedSlug = target.dataset.slug;
    renderRoutingAdmin();
}

function routingCopyUrl(button) {
    navigator.clipboard?.writeText(button.dataset.url)
        .then(() => showToast('Copié', button.dataset.url, 'success'))
        .catch(() => {});
}

function routingOpenUrl(button) {
    window.open(button.dataset.url, '_blank', 'noopener');
}

async function routingRename(button) {
    const slug = button.dataset.slug;
    const current = button.dataset.current;
    const next = prompt(`Nouveau nom de routage pour « ${slug} » (les bookmarks utilisateurs pointent sur l'actuel) :`, current);
    if (next === null) return;
    const dnsName = next.trim();
    if (!dnsName || dnsName === current) return;
    if (!confirm(`Renommer « ${current} » → « ${dnsName} » ?\n\nLa publication est immédiate.`)) return;
    try {
        await api.putRoutingDnsName(slug, dnsName);
        showToast('Nom de routage mis à jour', `${slug} → ${dnsName}`, 'success');
        routingSelectedSlug = slug;
        await loadRoutingState();
    } catch (error) {
        showToast('Erreur', error.message, 'danger');
    }
}

function routingBuildHostsBlock() {
    // Bloc /etc/hosts pour un poste LAN (transition) — toutes les apps locales
    // publiées, une ligne par IP (format hosts multi-noms).
    if (!routingState || !routingState.zone) return "";
    const hubIp = routingState.hub_host || "";
    const names = (routingState.apps || [])
        .filter(a => a.published && a.dns_name && !a.is_remote)
        .map(a => `${a.dns_name}.${routingState.zone}`)
        .sort();
    if (!hubIp || !names.length) return "";
    const lines = [`# Hub POULIDOR (${routingState.zone}) — routeur SNI sur ${hubIp}:443`];
    lines.push(`${hubIp} ${names.join(" ")}`);
    return lines.join("\n");
}

async function routingCopyHostsBlock() {
    const block = routingBuildHostsBlock();
    if (!block) { showToast("Rien à copier", "Configurez d'abord la zone et publiez des apps", "warning"); return; }
    try {
        await navigator.clipboard.writeText(block);
        showToast("Bloc hosts copié", `${routingState.apps.length} apps — collez dans /etc/hosts (Linux/macOS) ou drivers\\etc\\hosts (Windows)`, "success");
    } catch (error) {
        showToast("Erreur", error.message, "danger");
    }
}

async function routingTestResolve(button) {
    const slug = button.dataset.slug;
    try {
        const r = await api.testRoutingResolve(slug);
        if (r.resolved) showToast('Résolution OK', `${r.fqdn} → ${r.ip}`, 'success');
        else showToast('Non résolu', `${r.fqdn} : le résolveur du hub ne connaît pas ce nom`, 'warning');
    } catch (error) {
        showToast('Erreur', error.message, 'danger');
    }
}

function routingOpenApp(button) {
    // Vue Apps du hub cockpit (l'ancien bootstrap.Tab #apps-tab n'existe plus).
    if (typeof openHubTool === 'function') openHubTool('apps');
}

function routingSubTab(button) {
    // Onglet dédié quitté : arrêt de son polling — le démarrage est fait par
    // le render…Panel du module dédié (Tasks 13-14, fonctions pas encore
    // définies ici : gardes typeof obligatoires).
    if (routingActiveSubTab === 'firewall' && typeof stopFirewallPolling === 'function') stopFirewallPolling();
    if (routingActiveSubTab === 'connections' && typeof stopConnectionsPolling === 'function') stopConnectionsPolling();
    routingActiveSubTab = button.dataset.subtab;
    renderRoutingAdmin();
    if (routingActiveSubTab === 'ports') loadRoutingPortsReadOnly();
}

// ===== Services tiers =====

function routingAddService() {
    routingEditServiceModal(null);
}

function routingEditService(button) {
    const id = Number(button.dataset.id);
    const svc = (routingState?.services || []).find(s => s.id === id);
    if (svc) routingEditServiceModal(svc);
}

function routingEditServiceModal(svc) {
    const name = prompt(`Nom du service tiers :`, svc?.name || '');
    if (name === null) return;
    const dnsName = prompt(`FQDN de routage (ex. service.example.org ou compta.${routingState?.zone || 'hub.zone'}) :`, svc?.dns_name || '');
    if (dnsName === null) return;
    const target = prompt(`URL cible (proxy_pass) :`, svc?.target_url || 'https://');
    if (target === null) return;
    const payload = { name: name.trim(), dns_name: dnsName.trim(), target_url: target.trim(), is_enabled: svc ? svc.is_enabled : true };
    const request = svc
        ? api.updateRoutingService(svc.id, payload)
        : api.createRoutingService(payload);
    request
        .then(async () => {
            showToast(svc ? 'Service mis à jour' : 'Service publié', payload.dns_name, 'success');
            await loadRoutingState();
        })
        .catch(error => showToast('Erreur', error.message, 'danger'));
}

async function routingDeleteService(button) {
    if (!confirm(`Supprimer le service « ${button.dataset.name} » ? Le flux ne sera plus routé par le hub.`)) return;
    try {
        await api.deleteRoutingService(Number(button.dataset.id));
        showToast('Service supprimé', button.dataset.name, 'success');
        await loadRoutingState();
    } catch (error) {
        showToast('Erreur', error.message, 'danger');
    }
}

// ===== Ports (lecture seule, transition) =====

async function loadRoutingPortsReadOnly() {
    const container = document.getElementById('routingPortsReadOnly');
    if (!container) return;
    try {
        const status = await api.getPortsStatus();
        const allocations = status.allocations || [];
        container.innerHTML = `
            <div class="small text-muted mb-2">
                Plages : API ${escapeHtmlRouting(String((status.api_range || [])[0] ?? 9000))}-${escapeHtmlRouting(String((status.api_range || [])[1] ?? 9499))}
                · Front ${escapeHtmlRouting(String((status.frontend_range || [])[0] ?? 4200))}-${escapeHtmlRouting(String((status.frontend_range || [])[1] ?? 4699))}
            </div>
            <table class="table table-sm table-striped">
                <thead><tr><th>App</th><th>Host</th><th>API</th><th>Front</th><th>Front HTTPS</th><th></th></tr></thead>
                <tbody>
                    ${allocations.map(a => `
                        <tr>
                            <td>${escapeHtmlRouting(a.app_slug)}</td>
                            <td><code>${escapeHtmlRouting(a.host)}</code></td>
                            <td>${a.api_port ?? '—'}</td>
                            <td>${a.frontend_port ?? '—'}</td>
                            <td>${a.frontend_https_port ?? '—'}</td>
                            <td><button class="btn btn-sm btn-outline-danger" data-action="routingReleasePorts" data-args="$el" data-id="${a.id}" data-slug="${escapeHtmlRouting(a.app_slug)}">libérer</button></td>
                        </tr>
                    `).join('') || '<tr><td colspan="6" class="text-muted">Aucune allocation.</td></tr>'}
                </tbody>
            </table>
        `;
    } catch (error) {
        container.innerHTML = `<div class="alert alert-danger py-2 small">${escapeHtmlRouting(error.message)}</div>`;
    }
}

async function routingReleasePorts(button) {
    if (!confirm(`Libérer les ports de « ${button.dataset.slug} » ?`)) return;
    try {
        await api.deletePortAllocation(Number(button.dataset.id));
        showToast('Ports libérés', button.dataset.slug, 'success');
        await loadRoutingPortsReadOnly();
    } catch (error) {
        showToast('Erreur', error.message, 'danger');
    }
}

// Les fonctions restent globales pour les handlers data-action inline
Object.assign(window, {
    routingConfigureZone, routingEditZone, routingEditIp, routingSelectApp,
    routingCopyUrl, routingOpenUrl, routingRename, routingOpenApp,
    routingSubTab, routingAddService, routingEditService, routingDeleteService,
    routingReleasePorts, routingTestResolve, routingCopyHostsBlock,
});
