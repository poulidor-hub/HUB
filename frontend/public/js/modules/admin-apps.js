// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Hub Application - administration des applications
 *
 * Extrait mécaniquement de frontend/public/js/app.js.
 * Les fonctions restent globales pour conserver la compatibilité avec les handlers HTML inline.
 */

// ===== Admin Panel =====

async function loadAdminData() {
    console.log('loadAdminData: Chargement des données admin...');
    try {
        const [apps, serviceAccounts] = await Promise.all([
            api.getAllApps(adminAppsWorkshopFilter),
            api.getServiceAccounts()
        ]);

        console.log('loadAdminData: Apps chargées:', apps?.length || 0);
        console.log('loadAdminData: Service accounts chargés:', serviceAccounts?.length || 0);

        allApps = Array.isArray(apps) ? apps : [];
        allServiceAccounts = Array.isArray(serviceAccounts) ? serviceAccounts : [];

        syncAdminAppsFilterControls();
        renderAppsTable(getFilteredAdminApps());
        renderServiceAccountsTable(allServiceAccounts);

        // Groupes d'applications (module admin-app-groups.js)
        loadAppGroups().catch(e => console.error('loadAdminData: groupes non chargés:', e));
    } catch (error) {
        console.error('loadAdminData: Erreur:', error);
        throw error;
    }
}

function compareAdminAppsByName(leftApp, rightApp) {
    const leftName = (leftApp?.name || leftApp?.slug || '').trim();
    const rightName = (rightApp?.name || rightApp?.slug || '').trim();
    return leftName.localeCompare(rightName, 'fr', { sensitivity: 'base', numeric: true });
}

function getAdminAppCategories() {
    return [...new Set(
        allApps
            .map(app => (app.category || '').trim())
            .filter(Boolean)
    )].sort((left, right) => left.localeCompare(right, 'fr', { sensitivity: 'base', numeric: true }));
}

function syncAdminAppsFilterControls() {
    const searchInput = document.getElementById('adminAppsSearch');
    const statusSelect = document.getElementById('adminAppsStatusFilter');
    const categorySelect = document.getElementById('adminAppsCategoryFilter');
    const clearBtn = document.getElementById('adminAppsSearchClear');

    if (searchInput && searchInput.value !== adminAppsSearchQuery) {
        searchInput.value = adminAppsSearchQuery;
    }

    if (statusSelect) {
        statusSelect.value = adminAppsStatusFilter;
    }

    if (categorySelect) {
        const categories = getAdminAppCategories();
        categorySelect.innerHTML = [
            '<option value="all">Toutes</option>',
            ...categories.map(category => `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`)
        ].join('');

        if (!categories.includes(adminAppsCategoryFilter)) {
            adminAppsCategoryFilter = 'all';
        }
        categorySelect.value = adminAppsCategoryFilter;
    }

    if (clearBtn) {
        clearBtn.classList.toggle('d-none', !adminAppsSearchQuery.trim());
    }

    const unmanagedSelect = document.getElementById('adminAppsUnmanagedFilter');
    if (unmanagedSelect) unmanagedSelect.value = adminAppsUnmanagedFilter;
}

function getFilteredAdminApps() {
    const normalizedQuery = adminAppsSearchQuery.trim().toLowerCase();

    return allApps.filter(app => {
        const isPending = app.approval_status === 'pending';
        const isRejected = app.approval_status === 'rejected';

        if (normalizedQuery) {
            const matchesQuery = [
                app.name,
                app.slug,
                app.frontend_url,
                app.description,
                app.category,
            ].some(value => (value || '').toLowerCase().includes(normalizedQuery));

            if (!matchesQuery) {
                return false;
            }
        }

        if (adminAppsStatusFilter === 'active' && (isPending || isRejected || !app.is_active)) {
            return false;
        }

        if (adminAppsStatusFilter === 'inactive' && (isPending || isRejected || app.is_active)) {
            return false;
        }

        if (adminAppsStatusFilter === 'pending' && !isPending) {
            return false;
        }

        if (adminAppsStatusFilter === 'rejected' && !isRejected) {
            return false;
        }

        if (adminAppsCategoryFilter !== 'all' && (app.category || '').trim() !== adminAppsCategoryFilter) {
            return false;
        }

        if (adminAppsWorkshopFilter === 'true' && !app.is_workshop) {
            return false;
        }

        if (adminAppsWorkshopFilter === 'false' && app.is_workshop) {
            return false;
        }

        if (adminAppsUnmanagedFilter === 'unmanaged' && !app.is_unmanaged) {
            return false;
        }
        if (adminAppsUnmanagedFilter === 'managed' && app.is_unmanaged) {
            return false;
        }

        return true;
    });
}

function filterAdminApps() {
    const previousWorkshopFilter = adminAppsWorkshopFilter;
    // Nouvelle recherche/filtre = retour page 1 (pagination 15/page).
    adminAppsCurrentPage = 1;
    adminAppsSearchQuery = document.getElementById('adminAppsSearch')?.value || '';
    adminAppsStatusFilter = document.getElementById('adminAppsStatusFilter')?.value || 'all';
    adminAppsCategoryFilter = document.getElementById('adminAppsCategoryFilter')?.value || 'all';
    adminAppsWorkshopFilter = document.getElementById('adminAppsWorkshopFilter')?.value || 'false';
    adminAppsUnmanagedFilter = document.getElementById('adminAppsUnmanagedFilter')?.value || 'all';

    // Le filtre Mode est appliqué côté serveur (api.getAllApps(filter)) :
    // changer le sélecteur doit relancer loadAdminData(), sinon on ne
    // refiltre qu'une liste déjà amputée par l'ancien filtre (« Atelier »
    // afficherait 0 après un fetch initial en Production). La recherche
    // texte et les autres filtres restent des refiltrages client.
    if (adminAppsWorkshopFilter !== previousWorkshopFilter) {
        loadAdminData().catch(error => {
            console.error('filterAdminApps: re-fetch après changement de Mode:', error);
            showToast('Erreur', error.message, 'danger');
        });
        return;
    }

    syncAdminAppsFilterControls();
    renderAppsTable(getFilteredAdminApps());
}

/**
 * Clic sur le badge « apps en attente » de l'onglet : filtre le tableau sur
 * les pending AVEC les ateliers visibles (masqués par défaut). Sans cela, un
 * atelier pending (ex. fantôme après suppression hors API) est compté par le
 * badge sans jamais être visible ni actionnable — faux « à approuver » permanent.
 * L'activation de l'onglet Applications reste assurée par le bouton parent
 * (data-bs-toggle="tab"), le clic du badge bouillonnant vers lui.
 */
function focusPendingApps() {
    const statusSelect = document.getElementById('adminAppsStatusFilter');
    const workshopSelect = document.getElementById('adminAppsWorkshopFilter');
    if (statusSelect) statusSelect.value = 'pending';
    if (workshopSelect) workshopSelect.value = 'all';
    filterAdminApps();
}

function clearAdminAppsSearch() {
    adminAppsSearchQuery = '';
    // Nouvelle recherche = retour page 1 (pagination 15/page).
    adminAppsCurrentPage = 1;
    const searchInput = document.getElementById('adminAppsSearch');
    if (searchInput) {
        searchInput.value = '';
        searchInput.focus();
    }
    syncAdminAppsFilterControls();
    renderAppsTable(getFilteredAdminApps());
}

function resetAdminAppsFilters() {
    // Le reset peut changer le Mode (cf. filterAdminApps) : re-fetch serveur
    // nécessaire, sinon la liste affichée reste celle de l'ancien filtre.
    const workshopFilterChanged = adminAppsWorkshopFilter !== 'false';
    // Réinitialisation = retour page 1 (pagination 15/page).
    adminAppsCurrentPage = 1;
    adminAppsSearchQuery = '';
    adminAppsStatusFilter = 'all';
    adminAppsCategoryFilter = 'all';
    adminAppsWorkshopFilter = 'false';
    adminAppsUnmanagedFilter = 'all';
    syncAdminAppsFilterControls();
    if (workshopFilterChanged) {
        loadAdminData().catch(error => {
            console.error('resetAdminAppsFilters: re-fetch après reset du Mode:', error);
            showToast('Erreur', error.message, 'danger');
        });
        return;
    }
    renderAppsTable(getFilteredAdminApps());
}

// ===== Status Monitoring =====

/**
 * État d'exécution par slug : {health, docker, latency_ms, error}.
 * Alimenté par le test manuel de connectivité (refreshAppsStatus, bouton
 * « Tester connectivité » + appel initial à l'ouverture) et par les SSE
 * docker_status_changed / app_health_changed. La pastille composite de la
 * colonne État est re-rendue depuis cet état combiné (santé prioritaire
 * visuellement, Docker dans le title).
 */
const runtimeStates = {};

/**
 * Pastille composite de la colonne État : « En ligne » (vert) /
 * « Hors ligne » (rouge) / « Stoppée » (gris neutre — app volontairement
 * arrêtée, pas une erreur) / « Vérification » (gris, état inconnu).
 * Le title combine connectivité (+ latence), Docker et erreur de sonde.
 * Variante `compact` (liste 30/70) : pastille seule — le libellé disparaît,
 * le détail complet reste dans le title (même contrat SSE).
 */
function appRuntimeStateHtml(state, compact = false) {
    const health = state?.health || null;   // 'healthy' | 'unhealthy' | 'stopped' | null
    const docker = state?.docker || null;   // 'running' | autre statut | null
    const latency = state?.latency_ms || null;
    const probeError = state?.error || null;

    let tone;
    let label;
    if (health === 'healthy') {
        tone = 'text-success';
        label = 'En ligne';
    } else if (health === 'stopped') {
        tone = 'text-muted';
        label = 'Stoppée';
    } else if (health === 'unhealthy') {
        tone = 'text-danger';
        label = 'Hors ligne';
    } else {
        tone = 'text-muted';
        label = 'Vérification';
    }

    const titleParts = [];
    if (health === 'healthy') {
        titleParts.push('Connectivité : en ligne' + (latency ? ` (${latency} ms)` : ''));
    } else if (health === 'stopped') {
        titleParts.push('Connectivité : app arrêtée volontairement');
    } else if (health === 'unhealthy') {
        titleParts.push('Connectivité : hors ligne' + (probeError ? ` — ${probeError}` : ''));
    } else {
        titleParts.push('Connectivité : non vérifiée');
    }
    titleParts.push(docker ? `Docker : ${docker}` : 'Docker : inconnu');

    const dot = '<span aria-hidden="true" style="width:.5rem;height:.5rem;border-radius:50%;background-color:currentColor;display:inline-block;flex:0 0 auto;"></span>';

    // Variante compacte (lignes du split 30/70) : pastille seule, libellé
    // reporté en aria-label — le title garde le détail (latence, Docker).
    if (compact) {
        return '<span class="app-status-dot d-inline-flex align-items-center ' + tone + '"'
            + ' role="img" aria-label="' + escapeHtml(label) + '"'
            + ' title="' + escapeHtml(titleParts.join(' · ')) + '"'
            + ' style="flex:0 0 auto">'
            + dot
            + '</span>';
    }

    return '<span class="d-inline-flex align-items-center gap-1 ' + tone + '"'
        + ' title="' + escapeHtml(titleParts.join(' · ')) + '">'
        + dot
        + '<span>' + label + '</span>'
        + '</span>';
}

/**
 * Re-rend la pastille composite d'une app (cellule .app-status-cell —
 * même cible que les hooks SSE). Variante compacte : la liste 30/70
 * n'affiche que la pastille (les SSE re-rendent le même format que le
 * rendu initial — pas de bascule visuelle au premier event).
 */
function renderAppRuntimeState(slug) {
    if (!slug) return;
    const cell = document.querySelector(`.app-status-cell[data-app-slug="${slug}"]`);
    if (cell) {
        cell.innerHTML = appRuntimeStateHtml(runtimeStates[slug], true);
    }
    // Fiche application ouverte : même alimentation que la cellule du tableau
    // (SSE docker_status_changed / app_health_changed, test de connectivité) —
    // no-op si la fiche est fermée (admin-app-detail.js).
    if (typeof updateAppDetailStatusBadges === 'function') updateAppDetailStatusBadges();
}

/**
 * Rafraîchit le statut de connectivité des applications (test manuel ou
 * appel initial à l'ouverture) et alimente runtimeStates.
 */
async function refreshAppsStatus() {
    try {
        const status = await api.getAppsStatus();
        console.log('📡 Statut des applications:', status);

        (Array.isArray(status?.apps) ? status.apps : []).forEach(appStatus => {
            if (!appStatus?.slug) return;
            runtimeStates[appStatus.slug] = {
                ...(runtimeStates[appStatus.slug] || {}),
                // 'stopped' n'est ni healthy ni unhealthy : app volontairement
                // arrêtée → état neutre, sans erreur affichée.
                health: appStatus.status === 'online' ? 'healthy'
                    : (appStatus.status === 'stopped' ? 'stopped' : 'unhealthy'),
                latency_ms: appStatus.status === 'online' ? (appStatus.response_time_ms || null) : null,
                error: (appStatus.status === 'online' || appStatus.status === 'stopped')
                    ? null : (appStatus.error || null)
            };
            renderAppRuntimeState(appStatus.slug);
        });

        // Afficher un résumé dans un toast discret. Déclencheur : VRAIS
        // problèmes de connectivité uniquement (offline/error) — les apps
        // volontairement arrêtées (stopped) ne doivent pas le faire sonner.
        const summary = status.summary;
        if (summary.offline > 0 || summary.error > 0) {
            showToast('Connectivité',
                `${summary.online}/${summary.total} applications en ligne`,
                summary.offline > 0 ? 'warning' : 'info');
        }
    } catch (error) {
        console.error('Erreur lors du test de connectivité:', error);
        // En cas d'erreur réseau, conserver le dernier état connu (pastilles inchangées)
    }
}

/**
 * Met à jour le statut de santé (health check) d'une app dans le tableau
 * admin (hook SSE app_health_changed) : alimente runtimeStates puis re-rend
 * la pastille composite (la santé est prioritaire visuellement).
 */
function updateAppHealthStatusInTable(slug, healthStatus) {
    if (!slug) return;

    runtimeStates[slug] = {
        ...(runtimeStates[slug] || {}),
        // 'stopped' traverse tel quel (valeur de santé à part entière, contrat
        // app_health_changed) — il n'est PAS filtré comme une valeur inconnue.
        health: healthStatus === 'healthy' || healthStatus === 'unhealthy' || healthStatus === 'stopped'
            ? healthStatus : null
    };
    renderAppRuntimeState(slug);

    console.log(`🏥 Health status mis à jour pour ${slug}: ${healthStatus}`);
}

/**
 * Met à jour le statut d'une carte d'app sur le dashboard (hooks SSE
 * docker_status_changed / app_health_changed).
 *
 * Règle de grisage alignée sur le rendu initial (dashboard.js /
 * applyAppCardUnavailableState) : griser si health_status est non-null ET
 * != 'healthy' ('stopped' → « Arrêtée », 'unhealthy' → « Hors ligne ») ;
 * docker != 'running' → « Arrêtée » aussi. health null + docker null/running
 * → dégrisée (null = indéterminé, on ne grise JAMAIS sur de l'inconnu).
 * is_active=false et absence d'URL sont relus depuis le cache dashboardApps
 * pour ne pas dégriser une carte grisée pour une autre raison.
 * Couvre la grille ET la modale de groupe (cartes data-app-slug identiques),
 * puis recalcule les badges « X/Y indisponibles » des tuiles de groupe —
 * y compris en vue groupée où l'app d'un groupe n'a PAS de carte individuelle
 * (le recalcul des badges n'est jamais conditionné à l'existence d'une carte).
 * @param {string} slug - Slug de l'application
 * @param {string|null} dockerStatus - Statut Docker ('running', 'exited', …) ou null
 * @param {string|null} healthStatus - Statut santé ('healthy', 'unhealthy', 'stopped') ou null
 */
function updateAppCardStatus(slug, dockerStatus, healthStatus) {
    if (!slug) return;

    const app = (typeof dashboardApps !== 'undefined' && Array.isArray(dashboardApps))
        ? dashboardApps.find(a => a.slug === slug)
        : null;

    const cards = document.querySelectorAll(`.app-card[data-app-slug="${slug}"]`);

    // Grisage : seulement s'il existe des cartes (grille ou modale de groupe).
    // En vue groupée, l'app d'un groupe n'a pas de carte individuelle
    // (cards=[]) : rien à griser, mais le badge de la tuile doit suivre.
    if (cards.length > 0) {
        let reason = null;
        if (app && app.is_active === false) {
            reason = 'inactive';
        } else if (healthStatus && healthStatus !== 'healthy') {
            reason = healthStatus === 'stopped' ? 'stopped' : 'unhealthy';
        } else if (dockerStatus && dockerStatus !== 'running') {
            reason = 'stopped';
        } else if (app && !appHasLaunchUrl(app)) {
            reason = 'no-url';
        }

        cards.forEach(card => applyAppCardUnavailableState(card, reason));
    }

    // Recalcul des badges groupe INCONDITIONNEL (hors slug falsy) : une app
    // membre d'un groupe sans carte individuelle doit quand même faire
    // évoluer le badge « X/Y indisponibles » de sa tuile (SSE temps réel).
    if (typeof refreshGroupBadges === 'function') refreshGroupBadges();
}

/**
 * Rafraîchissement automatique de la connectivité : SUPPRIMÉ (design 2026-11).
 * La colonne État est tenue à jour par les SSE (docker_status_changed /
 * app_health_changed) et par le test manuel « Tester connectivité »
 * (refreshAppsStatus, aussi appelé à l'ouverture de la vue).
 * start/stop restent définis en no-op : leurs appelants (admin-hub.js,
 * auth-navigation.js) n'ont pas à changer.
 */
function startConnectivityRefresh() {
    console.log('⏱️ Rafraîchissement automatique de la connectivité désactivé (SSE + test manuel).');
}

function stopConnectivityRefresh() {
    // Ancien interval 30 s supprimé : no-op conservé pour les appelants.
}

/**
 * Rafraîchit le statut des Service Accounts
 */
async function refreshServiceAccountsStatus() {
    const credentialsCells = document.querySelectorAll('.sa-credentials-status');
    
    // Indicateur subtil de rafraîchissement
    credentialsCells.forEach(cell => {
        cell.style.opacity = '0.6';
    });
    
    try {
        const status = await api.getServiceAccountsStatus();
        console.log('📡 Statut des Service Accounts:', status);
        
        // Mettre à jour chaque cellule avec une icône
        status.service_accounts.forEach(saStatus => {
            const cell = document.querySelector(`.sa-credentials-status[data-sa-id="${saStatus.id}"]`);
            if (cell) {
                cell.style.opacity = '1';
                let icon = '';
                switch (saStatus.credentials_status) {
                    case 'file_exists':
                        icon = `<i class="bi bi-file-earmark-check-fill text-success" title="Credentials OK: ${saStatus.credentials_file || ''}"></i>`;
                        break;
                    case 'file_missing':
                        icon = `<i class="bi bi-file-earmark-x-fill text-danger" title="Fichier de credentials manquant"></i>`;
                        break;
                    case 'no_app':
                        icon = `<i class="bi bi-dash-circle text-muted" title="Pas d'application associée"></i>`;
                        break;
                    default:
                        icon = `<i class="bi bi-question-circle text-muted" title="Credentials: Inconnu"></i>`;
                }
                cell.innerHTML = icon;
            }
        });

        // Restaurer l'opacité
        credentialsCells.forEach(cell => {
            cell.style.opacity = '1';
        });
        
        // Afficher un résumé
        const summary = status.summary;
        if (summary.missing_credentials > 0) {
            showToast('Service Accounts', 
                `${summary.missing_credentials} SA sans fichier de credentials`, 
                'warning');
        }
    } catch (error) {
        console.error('Erreur lors de la vérification des SA:', error);
        credentialsCells.forEach(cell => {
            cell.style.opacity = '1';
        });
    }
}

// ===== Split 30/70 liste / fiche (design 2026-12-20) =====

/**
 * Slug de l'application sélectionnée dans la liste compacte (colonne gauche
 * du split 30/70) ; null = aucune sélection. La ligne correspondante est
 * surlignée (.apps-row-selected) et l'état survit aux re-rendus du tableau
 * (renderAppsTableRow relit cette variable).
 */
let selectedAppSlug = null;
let _splitSyncRunning = false;

/** Media query du split : ≥ 1200px, liste et fiche côte à côte. */
const APPS_SPLIT_MEDIA = (typeof window.matchMedia === 'function')
    ? window.matchMedia('(min-width: 1200px)')
    : null;

function appsSplitActive() {
    return Boolean(APPS_SPLIT_MEDIA && APPS_SPLIT_MEDIA.matches);
}

/**
 * Fiche « pleine largeur » (comportement historique : la fiche remplace la
 * liste) : mode création (__new__ — hash dédié posé par openAppDetailCreate)
 * et fiche réduite d'approbation pending/rejected (#appDetailReducedPane).
 */
function isAppDetailFullBleedMode() {
    if ((window.location.hash || '').startsWith('#admin/apps/new')) return true;
    const reduced = document.getElementById('appDetailReducedPane');
    return Boolean(reduced && !reduced.classList.contains('d-none'));
}

/**
 * Reconcilie l'état du split après chaque ouverture/fermeture de fiche :
 * - fiche fermée : grille normale + .apps-split--empty → indicateur
 *   « Sélectionnez une application » dans la colonne droite (affichage
 *   100 % CSS, .apps-empty-state, split ≥ 1200px uniquement —
 *   hideAppDetailPane a déjà restauré la liste) ;
 * - split (≥ 1200px) + fiche consultable : la liste RESTE visible à gauche
 *   (openAppDetail la masque via d-none — on l'annule ici) ;
 * - création / approbation / repli < 1200px : .apps-split--full rend la
 *   fiche pleine largeur et la liste reste masquée.
 * Idempotent. Les cellules .app-status-cell de la liste restant dans le
 * DOM, les handlers SSE (app_health_changed, docker_status_changed…)
 * continuent de rafraîchir liste ET fiche sans état supplémentaire.
 */
function applyAppsSplitState() {
    if (_splitSyncRunning) return; // garde anti-réentrance (jamais récursif)
    const grid = document.getElementById('appsSplitGrid');
    const list = document.getElementById('appsListWrap');
    const pane = document.getElementById('appDetailPane');
    if (!grid || !list || !pane) return;

    _splitSyncRunning = true;
    try {
        if (pane.classList.contains('d-none')) {
            grid.classList.remove('apps-split--full');
            // Aucune fiche ouverte : indicateur « Sélectionnez une
            // application » dans la colonne droite (affichage 100 % CSS,
            // split ≥ 1200px — .apps-empty-state). Idempotent.
            grid.classList.add('apps-split--empty');
            return;
        }
        grid.classList.remove('apps-split--empty');

        const fullBleed = !appsSplitActive() || isAppDetailFullBleedMode();
        grid.classList.toggle('apps-split--full', fullBleed);
        list.classList.toggle('d-none', fullBleed);
    } finally {
        _splitSyncRunning = false;
    }
}

/**
 * Point d'entrée appelé par admin-app-detail.js après chaque bascule de
 * visibilité liste/fiche (openAppDetail / openAppDetailCreate /
 * hideAppDetailPane). L'ancien MutationObserver sur la grille (3.145.x) a
 * été remplacé par ces appels explicites : l'observateur en subtree
 * réagissait aux classes qu'applyAppsSplitState écrivait elle-même dans le
 * même sous-arbre → boucle microtask → page unresponsive
 * (incident du 20/12/2026, crash du menu admin).
 */
function appsSplitSyncAfterDetailChange() {
    applyAppsSplitState();
}

/**
 * Câblage du split : PAS de MutationObserver (voir appsSplitSyncAfterDetailChange
 * — les bascules appellent explicitement la synchronisation). Seul le
 * changement de media query (franchissement 1200px) re-déclenche la
 * synchronisation ici, plus une passe immédiate pour les liens directs
 * #admin/apps/<slug>.
 */
function bindAppsSplitSync() {
    if (window.__appsSplitSyncBound === '1') return;
    window.__appsSplitSyncBound = '1';

    if (APPS_SPLIT_MEDIA) {
        const onMediaChange = () => applyAppsSplitState();
        if (typeof APPS_SPLIT_MEDIA.addEventListener === 'function') {
            APPS_SPLIT_MEDIA.addEventListener('change', onMediaChange);
        } else if (typeof APPS_SPLIT_MEDIA.addListener === 'function') {
            APPS_SPLIT_MEDIA.addListener(onMediaChange); // anciens WebKit
        }
    }
    // État déjà en place avant le premier rendu de la liste (lien direct
    // #admin/apps/<slug>) : synchronisation immédiate.
    applyAppsSplitState();
}

/**
 * Sélection d'une ligne (split 30/70, applications actives/approuvées
 * uniquement — les lignes pending/rejected n'ont pas de data-app-slug) :
 * surlignage de la ligne + ouverture de la fiche dans la colonne droite.
 * openAppDetail est réutilisée telle quelle ; la visibilité liste/fiche
 * est reconciliée par bindAppsSplitSync (observateur DOM).
 */
function selectAppRow(slug, row) {
    selectedAppSlug = slug;
    document.querySelectorAll('#appsTable tr.apps-row-selected')
        .forEach(el => el.classList.remove('apps-row-selected'));
    if (row) row.classList.add('apps-row-selected');
    openAppDetail(slug);
}

/**
 * Clic sur une ligne active : sélectionne la ligne et ouvre la fiche
 * application dans la colonne droite du split (openAppDetail, fournie par
 * le module de fiche — passe 2). Les lignes pending/rejected ne sont pas
 * cliquables (flux d'approbation uniquement via leurs boutons) et les
 * clics interactifs (boutons, toggle switch, menu déroulant) sont
 * exclus pour ne pas déclencher la fiche. Liaison unique au conteneur
 * #appsTable — elle survit aux re-rendus innerHTML.
 */
function bindAppsTableRowClick(container) {
    if (!container || container.dataset.rowClickBound === '1') return;
    container.dataset.rowClickBound = '1';
    container.addEventListener('click', event => {
        if (event.target.closest('button, a, input, select, textarea, label, .form-check, .dropdown-menu, [data-action]')) return;
        const row = event.target.closest('tr[data-app-slug]');
        if (!row) return;
        const slug = row.getAttribute('data-app-slug');
        if (!slug) return;
        // Garde-fou : la fiche application (openAppDetail) est fournie par le
        // module dédié ; sans elle, le clic-ligne ne fait rien de cassé.
        if (typeof openAppDetail !== 'function') {
            console.warn('[admin-apps] Fiche application indisponible (openAppDetail non chargée).');
            return;
        }
        selectAppRow(slug, row);
    });
}

/**
 * Ligne compacte de la liste 30/70 (3 colonnes) : Application (icône + nom +
 * badge « partagé » + pastille d'état, version + badges de workflow en
 * sous-ligne), Actif (toggle), Actions. Les lignes hors workflow
 * d'approbation sont cliquables (sélection + fiche — plus de bouton
 * « Fiche ») ; le menu « … » et le toggle Actif restent. L'info ATELIER /
 * « Non gérée » vit dans la fiche application (openAppDetail).
 */
function renderAppsTableRow(app) {
    const approvalStatus = app.approval_status;
    const isPending = approvalStatus === 'pending';
    const isRejected = approvalStatus === 'rejected';
    const needsApproval = isPending || isRejected;

    // Badge de workflow : pending/rejeté restent visibles (sous-ligne).
    let approvalBadge = '';
    if (isPending) {
        approvalBadge = '<span class="badge bg-warning text-dark">En attente</span>';
    } else if (isRejected) {
        approvalBadge = '<span class="badge bg-danger">Rejeté</span>';
    }

    // Actions : flux d'approbation inline pour pending/rejected (pas de
    // clic-ligne) ; pour les autres, menu « … » seul — le clic-ligne ouvre
    // la fiche (le bouton « Fiche » disparaît, design §2-5).
    let actionsHtml;
    if (isPending) {
        actionsHtml = `
            <button class="btn btn-sm btn-success me-1" data-action="approveApp" data-arg1="${escapeHtml(app.slug)}" title="Approuver">
                <i class="bi bi-check-lg"></i>
            </button>
            <button class="btn btn-sm btn-outline-danger me-1" data-app-name="${escapeHtml(app.name)}" data-action="showRejectAppModal" data-arg1="${escapeHtml(app.slug)}" data-arg2="$el" title="Rejeter">
                <i class="bi bi-x-lg"></i>
            </button>
            <button class="btn btn-sm btn-outline-secondary" data-action="deletePendingApp" data-arg1="${escapeHtml(app.slug)}" title="Supprimer">
                <i class="bi bi-trash"></i>
            </button>
        `;
    } else if (isRejected) {
        actionsHtml = `
            <button class="btn btn-sm btn-success me-1" data-action="approveApp" data-arg1="${escapeHtml(app.slug)}" title="Approuver">
                <i class="bi bi-check-lg"></i>
            </button>
            <button class="btn btn-sm btn-outline-secondary" data-action="deletePendingApp" data-arg1="${escapeHtml(app.slug)}" title="Supprimer">
                <i class="bi bi-trash"></i>
            </button>
        `;
    } else {
        // Menu « … » : mise à jour via le moteur (même condition d'affichage
        // que l'ancien item ; le plan puis la confirmation sont gérés par
        // triggerDeploy — admin-app-deploy.js, une app à jour est refusée
        // par le moteur 409/422 verbalisés) + suppression.
        const canDeploy = Boolean(app.git_repo_url) && (!app.last_deployment || app.last_deployment.status !== 'success');
        actionsHtml = `
            <div class="dropdown d-inline-block">
                <button class="btn btn-sm btn-secondary" type="button" data-bs-toggle="dropdown" aria-expanded="false" title="Autres actions">
                    <i class="bi bi-three-dots"></i>
                </button>
                <ul class="dropdown-menu dropdown-menu-end">
                    ${canDeploy ? `
                    <li>
                        <button class="dropdown-item" type="button" data-action="triggerDeploy" data-arg1="${escapeHtml(app.slug)}" title="Mettre à jour via le moteur (plan puis confirmation)">
                            ${hubIcon('rocket')}<span class="ms-1">Mettre à jour</span>
                        </button>
                    </li>
                    ` : ''}
                    <li>
                        <button class="dropdown-item text-danger" type="button" data-app-name="${escapeHtml(app.name)}" data-action="deleteApp" data-arg1="${app.id}" data-arg2="$el" title="Supprimer l'application">
                            <i class="bi bi-trash me-1"></i>Supprimer
                        </button>
                    </li>
                </ul>
            </div>
        `;
    }

    // Toggle switch : masqué pour pending/rejected (comme avant)
    const toggleSwitch = needsApproval ? '' : `
        <div class="form-check form-switch d-flex justify-content-center mb-0">
            <input class="form-check-input" type="checkbox" role="switch"
                id="toggleApp-${app.id}"
                ${app.is_active ? 'checked' : ''}
                data-action="toggleAppActive" data-arg1="${app.id}"
                title="${app.is_active ? 'Désactiver' : 'Activer'}">
        </div>
    `;

    const rowClass = [
        isPending ? 'table-warning' : (isRejected ? 'table-danger' : ''),
        // Surlignage de la ligne sélectionnée (split 30/70) : jamais sur une
        // ligne en workflow (non cliquable — statu quo approbation).
        needsApproval ? '' : (selectedAppSlug === app.slug ? 'apps-row-selected' : '')
    ].filter(Boolean).join(' ');

    // Clic-ligne → sélection + fiche : uniquement les lignes hors workflow
    // d'approbation (voir bindAppsTableRowClick).
    const rowAttrs = needsApproval
        ? ''
        : ` data-app-slug="${escapeHtml(app.slug)}" title="Ouvrir la fiche" style="cursor:pointer"`;

    return `
        <tr data-app-id="${app.id}"${rowAttrs} class="${rowClass}">
            <td class="apps-row-main">
                <div class="apps-row-line">
                    <span class="apps-row-icon" style="background-color: ${app.color};"><i class="${app.icon}"></i></span>
                    <span class="apps-row-name" title="${escapeHtml(app.name)}">${escapeHtml(app.name)}</span>
                    ${app.is_shared_service ? '<span class="badge bg-info text-dark" title="API partagée accessible par tous les SA">partagé</span>' : ''}
                    <span class="app-status-cell ms-auto" data-app-slug="${escapeHtml(app.slug)}">${appRuntimeStateHtml(runtimeStates[app.slug], true)}</span>
                </div>
                <div class="apps-row-sub">
                    <span>${app.version ? escapeHtml(app.version) : '—'}</span>
                    ${approvalBadge}
                </div>
            </td>
            <td class="text-center apps-col-toggle">${toggleSwitch}</td>
            <td class="text-end text-nowrap apps-col-actions">${actionsHtml}</td>
        </tr>
    `;
}

// ===== Pagination de la liste (colonne gauche du split 30/70) =====

/**
 * Pagination client-side de la liste compacte : 15 applications par page
 * (choix 2026-12-21 — pager compact « ‹ Précédent | Page X/Y | Suivant › »,
 * tient dans la colonne de 30 % même si le parc grandit). Le filtrage et le
 * tri restent client-side : renderAppsTable tranche simplement la liste
 * triée-filtrée. La page courante est préservée lors des re-rendus données
 * (loadAdminData, SSE) et clampée à l'intervalle valide ; les changements
 * de filtre/recherche la ramènent à 1 (filterAdminApps,
 * clearAdminAppsSearch, resetAdminAppsFilters). Les handlers SSE restent
 * null-safe sur les lignes hors page (renderAppRuntimeState garde son
 * `if (cell)`) — perf : ~15 lignes dans le DOM au lieu de N
 * (PERFORMANCE.md).
 */
const APPS_PAGE_SIZE = 15;
let adminAppsCurrentPage = 1;

function renderAppsTable(apps) {
    const container = document.getElementById('appsTable');
    bindAppsTableRowClick(container);
    // Câblage du split 30/70 (observateur + media query) : une seule fois,
    // puis synchronisation de l'état déjà en place (lien direct #admin/apps).
    bindAppsSplitSync();
    const sortedApps = [...apps].sort(compareAdminAppsByName);
    const totalApps = allApps.length;
    const hasActiveFilters = Boolean(adminAppsSearchQuery.trim()) || adminAppsStatusFilter !== 'all' || adminAppsCategoryFilter !== 'all' || adminAppsWorkshopFilter !== 'false' || adminAppsUnmanagedFilter !== 'all';

    // Pagination (15/page) : clamp de la page courante puis tranche.
    // maxPage ≥ 1 même liste vide (les branches « aucune application »
    // ci-dessous n'affichent pas de pager).
    const maxPage = Math.max(1, Math.ceil(sortedApps.length / APPS_PAGE_SIZE));
    if (adminAppsCurrentPage > maxPage) adminAppsCurrentPage = maxPage;
    const pageStart = (adminAppsCurrentPage - 1) * APPS_PAGE_SIZE;
    const pageApps = sortedApps.slice(pageStart, pageStart + APPS_PAGE_SIZE);
    const pageEnd = pageStart + pageApps.length;
    const hasPager = sortedApps.length > APPS_PAGE_SIZE;

    syncAdminAppsFilterControls();

    // Badge « en attente » : pending uniquement, via l'updater unifié
    // (même sémantique que loadPendingAppsCount côté SSE/login).
    // Les apps rejetées ne gonflent pas le badge : filtre « Rejetées » dédié.
    updatePendingAppsBadge(allApps.filter(a => a.approval_status === 'pending').length);

    const countLabel = hasActiveFilters
        ? `${sortedApps.length} application(s) sur ${totalApps}`
        : `${totalApps} application(s)`;

    if (totalApps === 0) {
        container.innerHTML = '<p class="text-muted text-center py-4 mb-0">Aucune application configurée</p>';
        return;
    }

    if (sortedApps.length === 0) {
        container.innerHTML = `
            <div class="d-flex justify-content-between align-items-center mb-2">
                <small class="text-muted">${countLabel} • triées de A à Z</small>
                <button class="btn btn-sm btn-outline-secondary" data-action="refreshAppsStatus" title="Vérifier la connectivité">
                    <i class="bi bi-arrow-clockwise me-1"></i>Tester connectivité
                </button>
            </div>
            <div class="border rounded-3 bg-light text-center text-muted py-4 px-3">
                Aucune application ne correspond aux filtres actuels.
            </div>
        `;
        return;
    }

    container.innerHTML = `
        <div class="d-flex justify-content-between align-items-center mb-2">
            <small class="text-muted">${countLabel} • triées de A à Z${hasPager ? ` • affichage ${pageStart + 1}–${pageEnd}` : ''}</small>
            <button class="btn btn-sm btn-outline-secondary" data-action="refreshAppsStatus" title="Vérifier la connectivité">
                <i class="bi bi-arrow-clockwise me-1"></i>Tester connectivité
            </button>
        </div>
        <table class="table align-middle apps-compact-table">
            <thead>
                <tr>
                    <th>Application</th>
                    <th class="text-center">Actif</th>
                    <th class="text-end">Actions</th>
                </tr>
            </thead>
            <tbody id="appsTableBody">
                ${pageApps.map(app => renderAppsTableRow(app)).join('')}
            </tbody>
        </table>
        ${hasPager ? `
        <nav class="apps-pager d-flex justify-content-between align-items-center mt-2" aria-label="Pagination des applications">
            <button class="btn btn-sm btn-outline-secondary" type="button" data-action="adminAppsPagePrev" ${adminAppsCurrentPage <= 1 ? 'disabled' : ''} title="15 applications précédentes">
                <i class="bi bi-chevron-left me-1"></i>Précédent
            </button>
            <small class="text-muted">Page ${adminAppsCurrentPage}/${maxPage}</small>
            <button class="btn btn-sm btn-outline-secondary" type="button" data-action="adminAppsPageNext" ${adminAppsCurrentPage >= maxPage ? 'disabled' : ''} title="15 applications suivantes">
                Suivant<i class="bi bi-chevron-right ms-1"></i>
            </button>
        </nav>` : ''}
    `;

    // État (connectivité/Docker) : les pastilles composites sont alimentées
    // par le test manuel « Tester connectivité » (refreshAppsStatus, aussi
    // appelé à l'ouverture) et par les SSE docker_status_changed /
    // app_health_changed — aucun polling automatique ici.
}

/**
 * Navigation du pager compact (« ‹ Précédent | Page X/Y | Suivant › ») :
 * borne la page demandée puis re-rend la liste tranchée. Les boutons sont
 * désactivés aux bornes par renderAppsTable — double garde ici (HTML
 * périmé, raccourci clavier). Handlers globaux : résolus par le dispatcher
 * data-action de app.js (window.adminAppsPagePrev / adminAppsPageNext).
 */
function adminAppsGoToPage(page) {
    const target = Math.max(1, Math.floor(Number(page) || 1));
    if (target === adminAppsCurrentPage) return;
    adminAppsCurrentPage = target;
    renderAppsTable(getFilteredAdminApps());
}
function adminAppsPagePrev() { adminAppsGoToPage(adminAppsCurrentPage - 1); }
function adminAppsPageNext() { adminAppsGoToPage(adminAppsCurrentPage + 1); }

/**
 * Bascule l'état actif/inactif d'une application (toggle switch)
 */
async function toggleAppActive(appId) {
    const toggle = document.getElementById(`toggleApp-${appId}`);
    const originalState = !toggle.checked; // L'état vient de changer, on garde l'ancien
    
    try {
        const result = await api.toggleAppActive(appId);
        showToast('Mise à jour', result.message, 'success');
        
        // Rafraîchir le dashboard si la page est visible
        loadApps();
    } catch (error) {
        console.error('Erreur toggle app:', error);
        // Rollback le switch
        toggle.checked = originalState;
        showToast('Erreur', error.message, 'danger');
    }
}

// Couleurs des badges selon le rôle
function getRoleBadgeColor(role) {
    const colors = {
        'admin': '#dc3545',     // Rouge
        'manager': '#fd7e14',   // Orange
        'user': '#0d6efd',      // Bleu
        'viewer': '#6c757d',    // Gris
        'service': '#6f42c1'    // Violet
    };
    return colors[role] || '#0d6efd';
}
