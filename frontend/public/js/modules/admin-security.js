// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Hub Application — Catégorie hub « Sécurité » (Firewall | Connexions)
 *
 * Plan 2026-12-24-admin-securite (Tasks 2-3) : Firewall et Connexions sortent
 * de l'outil « Accès & routage » (réduit à trois onglets) et deviennent une
 * entrée du hub Administration. Ce module ne possède AUCUN état métier : le
 * contenu des deux pilules est délégué aux modules existants, dont les
 * cockpits restent inchangés :
 *  - pilule Firewall    → renderFirewallPanel(el)    (admin-firewall.js)
 *  - pilule Connexions  → renderConnectionsPanel(el) (admin-connections.js)
 *
 * Contrat polling (stop-then-start, revue T12) : le démarrage est fait par le
 * render…Panel du module délégué ; le switch de pilule (securitySubTab)
 * arrête D'ABORD le polling de la pilule quittée puis re-rend — le re-rend
 * (re)arme le polling de la pilule ouverte ; la sortie de vue est couverte
 * par leaveAdminHubView (admin-hub.js). Gardes typeof : les modules délégués
 * sont chargés après ce fichier dans index.html, et le module doit rester
 * chargeable seul (harnais Node).
 *
 * Aucune nouvelle couche CSS : classes existantes uniquement (nav nav-pills).
 *
 * Icônes : sprite Lucide uniquement (hubIcon, admin-hub.js) — ni emojis ni
 * classes Bootstrap Icons.
 *
 * Charte : pas d'animations (perf/stabilité) ; tokens HUBCSS/Bootstrap existants.
 */

let securityActiveSubTab = 'firewall';

// Deux pilules : les outils Firewall et Connexions (délégation pure).
const SECURITY_SUB_TABS = ['firewall', 'connections'];

function renderSecuritySubTabs() {
    const labels = {
        firewall: 'Firewall',
        connections: 'Connexions',
    };
    return `
        <ul class="nav nav-pills mb-3" id="securitySubTabs">
            ${SECURITY_SUB_TABS.map(tab => `
                <li class="nav-item"><button class="nav-link ${securityActiveSubTab === tab ? 'active' : ''}" data-action="securitySubTab" data-args="$el" data-subtab="${tab}">${labels[tab]}</button></li>
            `).join('')}
        </ul>
    `;
}

function renderSecurityAdmin() {
    const container = document.getElementById('securityContent');
    if (!container) return;

    container.innerHTML = `
        ${renderSecuritySubTabs()}
        <div id="securitySubContent"></div>
    `;

    // Délégation : cockpit inchangé — le module délégué possède ses données
    // et son polling (démarré ICI par le render…Panel, stop-then-start).
    const sub = document.getElementById('securitySubContent');
    if (securityActiveSubTab === 'firewall') {
        if (typeof renderFirewallPanel === 'function') renderFirewallPanel(sub);
    } else if (typeof renderConnectionsPanel === 'function') {
        renderConnectionsPanel(sub);
    }
}

function securitySubTab(button) {
    // Pilule quittée : arrêt de son polling — le démarrage est fait par le
    // render…Panel du module délégué (fonctions définies dans des modules
    // chargés après : gardes typeof obligatoires).
    if (securityActiveSubTab === 'firewall' && typeof stopFirewallPolling === 'function') stopFirewallPolling();
    if (securityActiveSubTab === 'connections' && typeof stopConnectionsPolling === 'function') stopConnectionsPolling();
    securityActiveSubTab = button.dataset.subtab;
    renderSecurityAdmin();
}

function loadSecurityAdmin() {
    // Aucun fetch propre : la donnée appartient aux modules délégués, qui
    // (re)chargent à leur propre cadence (polling cockpit).
    renderSecurityAdmin();
}

// Les fonctions restent globales pour les handlers data-action inline
Object.assign(window, {
    loadSecurityAdmin, renderSecurityAdmin, securitySubTab,
});
