// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Hub Application - fiche application v7 (split 30/70 — en-tête compact +
 * onglet Aperçu en cartes de domaines)
 *
 * Fiche détaillée d'une application, ouverte par clic sur une ligne du
 * tableau ou bouton « Fiche » (openAppDetail — câblé par admin-apps.js,
 * passe 1). La fiche vit DANS la vue outil Applications : bascule
 * d'affichage entre la liste (#appsListWrap) et la fiche (#appDetailPane) —
 * pas une nouvelle page admin. Le hash porte un 3ᵉ segment
 * (#admin/apps/<slug>) géré par admin-hub.js : refresh / lien direct /
 * back-forward rouvrent la fiche ; #admin/apps remet la liste.
 *
 * v7 (Task 3 — plan « Admin Applications split 30/70 ») : l'en-tête remplace
 * les 4 grandes cartes métriques (sparklines) par une rangée de chips
 * compactes — santé·latence (existant), CPU %, RAM Mo (x %), uptime (tick
 * cockpit 10 s), version (update-check), conteneur (docker-info) et groupe
 * (cache allApps). La carte Réseau ↓/↑, la note « rafraîchi 1×/10 s » et le
 * résumé Docker dupliqué sont supprimés ; le badge « Docker : inconnu »
 * laisse place à la chip « conteneur : <statut> ». L'onglet Aperçu regroupe
 * les cartes de domaines : Versions & changelog (fusion Mises à jour +
 * Changelog), Docker, Dépendances (helpers globaux du module
 * admin-app-dependencies.js), Sauvegarde, Intégrations (client OIDC + token,
 * atelier) et État (Active / Auth / utilisateurs). Les fetchs de domaines
 * partent à l'ouverture de la fiche et rendent progressivement ; une erreur
 * produit un état vide discret (jamais de stack visible).
 *
 * Le SQUELETTE de la fiche est statique dans index.html (#appDetailPane) —
 * en-tête (tuile, nom + badges, slug/URL, Ouvrir), rangée de chips, barre
 * d'onglets (Aperçu / Configuration / Journaux) commutant 3 panneaux d-none
 * dont les zones identifiées sont remplies par ce module. Aucun innerHTML
 * global : les listeners posés au DOMContentLoaded (init.js) survivent aux
 * ouvertures/fermetures de la fiche.
 *
 * Tick cockpit 10 s UNIQUEMENT tant que la fiche est visible (start/stop aux
 * ouvertures/retours) : source unique GET /apps/{slug}/docker-info —
 * CPU %, RAM Mo (+ % de la limite), uptime_seconds, container_status.
 * Conteneur arrêté/injoignable → chips en état « — » muted (jamais de
 * popup). Latence : sonde /apps/status + SSE via runtimeStates, rendue dans
 * la chip santé de la rangée (aucun buffer dédié).
 *
 * Cas pending/rejected : fiche réduite (workflow d'approbation uniquement),
 * rendue dans #appDetailReducedPane — le squelette n'est jamais détruit.
 *
 * Boutons SOLID Bootstrap. Tout contenu dynamique est échappé
 * (escapeHtml/escapeAttr) ; les logs sont injectés via textContent.
 */

// ===== État de la fiche =====

// Slug affiché, '__new__' (mode création) ou null (fiche fermée / liste).
let _appDetailSlug = null;
// Objet app affiché (cache allApps en priorité, sinon fetch /apps/all).
let _appDetailApp = null;
// Timer du poll mini-cockpit (10 s), null si aucun — démarré à l'ouverture
// d'une fiche active, stoppé à chaque fermeture/retour liste. (Le poll
// « déploiement en cours » 2 s a été supprimé : la carte Mises à jour ne
// se rafraîchit plus qu'à l'ouverture de la fiche et via le bouton
// « Actualiser ».)
let _appDetailCockpitTimer = null;
let _appDetailCockpitSlug = null;
// Garde : le test de connectivité de secours ne part qu'une fois par fiche.
let _appDetailStatusFetchStarted = false;
// Séquence des fetchs de logs : la dernière demande gagne (les réponses
// périmées — service/tail changés entre-temps — sont jetées).
let _appDetailLogFetchSeq = 0;
// Mode courant de la fiche ('view' | 'create' | 'approval') : garde de la
// barre d'onglets (switchAppDetailTab). Tenu à jour par setAppDetailMode.
let _appDetailMode = 'view';
// Onglet actif ('overview' | 'config' | 'logs') : mémoire pour la garde
// cockpit du tick (Configuration actif → skip du fetch) et l'état des
// boutons/panneaux.
let _appDetailActiveTab = 'overview';
// Slug dont les logs ont déjà été chargés au premier affichage de l'onglet
// Journaux (lazy) : remis à null à la fermeture → rechargement à la
// réouverture d'une fiche, pas à chaque bascule d'onglet.
let _appDetailLogsLoadedFor = null;

// ===== État du tick cockpit (en-tête compact) =====

// Poll 10 s tant que la fiche est visible (aucune animation — charte perf).
const APP_DETAIL_COCKPIT_MAX_POINTS = 30;
const APP_DETAIL_COCKPIT_POLL_MS = 10000;
// Dernier relevé exploitable { cpu, memUse, memLimit, uptime } : null si le
// conteneur est arrêté/injoignable ou avant le 1ᵉʳ tick utile. (Les buffers
// sparkline et le delta réseau de v6 sont retirés avec les grandes cartes
// métriques ; APP_DETAIL_COCKPIT_MAX_POINTS reste déclaré : paramètre par
// défaut de appDetailPushPoint, helper pur conservé pour le contrat de test
// test_app_detail_render.mjs.)
let _cockpitLast = null;
// Statut conteneur du sujet (container_status de docker-info : « running »,
// « exited »…) : alimente la chip « conteneur : … » de la rangée d'état.
// Null = pas encore connu (fetch en cours / conteneur non trouvé) → chip
// absente (rendu progressif, jamais d'invention).
let _appDetailContainerStatus = null;
// Dernier HTML de badge version rendu (réponse update-check) : réutilisé par
// updateAppDetailStatusBadges pour que un re-rendu SSE ne fasse pas
// clignoter la chip « version… » — null avant le 1ᵉʳ résultat.
let _appDetailVersionBadgeHtml = null;

// ===== Helpers purs (formats, badges, sparklines) =====

/**
 * Convertit une URL de dépôt git en URL GitHub canonique (sans .git),
 * ou null si le dépôt n'est pas hébergé sur github.com. Supporte les
 * formes https://github.com/o/r(.git) et git@github.com:o/r(.git).
 */
function appDetailGithubUrl(gitRepoUrl) {
    if (!gitRepoUrl || typeof gitRepoUrl !== 'string') return null;
    const raw = gitRepoUrl.trim();
    let match = /^https?:\/\/[^/]*github\.com\/([^/]+)\/([^/#?]+?)(?:\.git)?(?:[/?#].*)?$/i.exec(raw);
    if (match) return 'https://github.com/' + match[1] + '/' + match[2];
    match = /^git@[^:]*:?github\.com[:/]([^/]+)\/([^/#?]+?)(?:\.git)?$/i.exec(raw);
    if (match) return 'https://github.com/' + match[1] + '/' + match[2];
    return null;
}

/** Date ISO → « jj/mm/aaaa hh:mm » (fr), ou « — » si non parsable. */
function formatAppDetailDateTime(iso) {
    const date = parseUTCDate(iso);
    if (!date || isNaN(date)) return '—';
    return date.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' })
        + ' ' + date.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
}

/** Durée entre deux dates ISO (« 42 s », « 3 min 05 s », « 2 h 00 »), null si incomplète. */
function formatAppDetailDuration(startIso, endIso) {
    const start = parseUTCDate(startIso);
    const end = parseUTCDate(endIso);
    if (!start || isNaN(start) || !end || isNaN(end)) return null;
    const seconds = Math.max(0, Math.round((end - start) / 1000));
    if (seconds >= 3600) {
        return Math.floor(seconds / 3600) + ' h ' + String(Math.floor((seconds % 3600) / 60)).padStart(2, '0');
    }
    if (seconds >= 60) {
        return Math.floor(seconds / 60) + ' min ' + String(seconds % 60).padStart(2, '0') + ' s';
    }
    return seconds + ' s';
}

/** Uptime en secondes → « 3 j 2 h » / « 5 h 12 min » / « 42 min » (même format que buildContainerStatsCard). */
function formatAppDetailUptime(seconds) {
    const sec = Number(seconds) || 0;
    if (sec >= 86400) {
        return Math.floor(sec / 86400) + ' j ' + Math.floor((sec % 86400) / 3600) + ' h';
    }
    if (sec >= 3600) {
        return Math.floor(sec / 3600) + ' h ' + Math.floor((sec % 3600) / 60) + ' min';
    }
    return Math.floor(sec / 60) + ' min';
}

/** Nombre → format fr (« 2,1 », « 86 »), « — » si non fini. Décimales bornées. */
function formatAppDetailFrNumber(value, maxDigits = 1) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return n.toLocaleString('fr-FR', { minimumFractionDigits: 0, maximumFractionDigits: maxDigits });
}

/**
 * Débit o/s → chaîne fr auto Ko/s–Mo/s (« 340 o/s », « 2,1 Ko/s », « 1,2 Mo/s »).
 * « — » si non fini/négatif. Helper PUR conservé pour le contrat de test
 * test_app_detail_render.mjs (la carte Réseau v6 est retirée en v7).
 */
function formatAppDetailRate(bytesPerSec) {
    if (bytesPerSec === null || bytesPerSec === undefined || bytesPerSec === '') return '—';
    const n = Number(bytesPerSec);
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n >= 1048576) return formatAppDetailFrNumber(n / 1048576, 1) + ' Mo/s';
    if (n >= 1024) return formatAppDetailFrNumber(n / 1024, n >= 10240 ? 0 : 1) + ' Ko/s';
    return Math.round(n) + ' o/s';
}

/**
 * Poussé dans un buffer de points : valeurs non finies ignorées, taille
 * plafonnée (FIFO) à `max` points (30 par défaut). Les buffers sparkline de
 * l'en-tête v6 sont retirés (chips texte compactes) — helper PUR conservé
 * pour le contrat de test test_app_detail_render.mjs.
 */
function appDetailPushPoint(buffer, value, max = APP_DETAIL_COCKPIT_MAX_POINTS) {
    if (!Array.isArray(buffer)) return buffer;
    const v = Number(value);
    if (!Number.isFinite(v)) return buffer;
    buffer.push(v);
    while (buffer.length > max) buffer.shift();
    return buffer;
}

/**
 * Points SVG d'une sparkline (viewBox 100×22, marge 2) : x réparti sur les
 * n-1 intervalles, y normalisé min/max du buffer inversé (haut = valeur
 * haute). < 2 points → '' (polyline vide) ; palier constant → ligne médiane
 * (min/max écartés artificiellement pour éviter une division par 0).
 * Helper PUR conservé pour le contrat de test test_app_detail_render.mjs
 * (aucune sparkline rendue dans la fiche v7).
 */
function appDetailSparkPoints(values, width = 100, height = 22, pad = 2) {
    const pts = (Array.isArray(values) ? values : [])
        .map(v => Number(v))
        .filter(v => Number.isFinite(v));
    const n = pts.length;
    if (n < 2) return '';
    let min = Math.min(...pts);
    let max = Math.max(...pts);
    if (max - min < 1e-9) { min -= 1; max += 1; }
    const stepX = width / (n - 1);
    const fmt = v => {
        const s = Number(v).toFixed(1);
        return s.endsWith('.0') ? s.slice(0, -2) : s; // « 20 » plutôt que « 20.0 »
    };
    return pts.map((v, i) => {
        const x = fmt(i * stepX);
        const y = fmt(height - pad - ((v - min) / (max - min)) * (height - 2 * pad));
        return x + ',' + y;
    }).join(' ');
}

/**
 * Rendu markdown MINIMAL (maquette apps-fiche-v2, sans lib) : le texte est
 * échappé AVANT parsing ; titres #/##/### en <strong> (div fw-bold),
 * lignes « - »/« * » en puces (groupe <ul>), reste en paragraphes.
 * Entrée/sortie : string → string, aucune dépendance DOM.
 */
function renderAppDetailMarkdown(markdown) {
    if (!markdown || typeof markdown !== 'string') return '';
    const lines = escapeHtml(markdown).split(/\r?\n/);
    const out = [];
    let inList = false;
    const closeList = () => {
        if (inList) { out.push('</ul>'); inList = false; }
    };
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) { closeList(); continue; }
        const heading = /^#{1,3}\s+(.*)$/.exec(line);
        if (heading) {
            closeList();
            out.push('<div class="fw-bold">' + heading[1] + '</div>');
            continue;
        }
        const bullet = /^[-*]\s+(.*)$/.exec(line);
        if (bullet) {
            if (!inList) { out.push('<ul class="mb-2">'); inList = true; }
            out.push('<li>' + bullet[1] + '</li>');
            continue;
        }
        closeList();
        out.push('<p class="mb-1">' + line + '</p>');
    }
    closeList();
    return out.join('');
}

/**
 * Badge Docker (« Docker : en marche » / « arrêté » / « inconnu »). Le
 * badge d'en-tête v6 est remplacé par la chip « conteneur : <statut brut> »
 * (docker-info) — fonction PUR conservée pour le contrat de test
 * test_app_detail_render.mjs.
 */
function appDetailDockerBadgeHtml(state) {
    const docker = state ? state.docker : null;
    if (!docker) return '<span class="badge text-bg-light border">Docker : inconnu</span>';
    if (docker === 'running') return '<span class="badge text-bg-success">Docker : en marche</span>';
    return '<span class="badge text-bg-warning">Docker : arrêté</span>';
}

/**
 * Badge Health v6 : « Health : en ligne · N ms » (success) / « hors ligne »
 * (danger) / « stoppée » (secondary neutre — app volontairement arrêtée).
 * Sonde indisponible → '' (pas de badge — la rangée s'allège,
 * maquette v6 ; l'ancien badge « Vérification » bruitait la fiche).
 */
function appDetailHealthBadgeHtml(state) {
    const health = state ? state.health : null;
    const latency = state ? state.latency_ms : null;
    if (health === 'healthy') {
        return '<span class="badge text-bg-success">Health : en ligne'
            + (latency ? ' · ' + escapeHtml(String(latency)) + ' ms' : '') + '</span>';
    }
    if (health === 'stopped') return '<span class="badge text-bg-secondary">Health : stoppée</span>';
    if (health === 'unhealthy') return '<span class="badge text-bg-danger">Health : hors ligne</span>';
    return '';
}

/**
 * Badge version : « v1.4.2 — à jour » (vert clair), « vX — nouvelle version
 * dispo (vY) » (warning via update-check), « version inconnue » (light) si
 * aucune version. `updateInfo` = réponse de /apps/<slug>/update-check ou
 * null (erreur / pas de dépôt) → badge neutre sur la version enregistrée.
 * update_available === null (état INCONNU — échec du passthrough moteur,
 * le backend n'invente pas de verdict) → badge neutre « version inconnue »,
 * JAMAIS le badge « à jour » (ruling 1) : d'où le === true strict (un
 * truthy check classait null comme non-mis-à-jour).
 */
function appDetailVersionBadgeHtml(version, updateInfo) {
    const current = (updateInfo && updateInfo.current_version) || version || null;
    if (!current) return '<span class="badge text-bg-light border">version inconnue</span>';
    const label = 'v' + String(current).replace(/^v/i, '');
    if (updateInfo && updateInfo.update_available === true && updateInfo.latest_version) {
        const latest = 'v' + String(updateInfo.latest_version).replace(/^v/i, '');
        return '<span class="badge text-bg-warning" title="Version installée : '
            + escapeAttr(label) + ' · disponible : ' + escapeAttr(latest) + '">'
            + label + ' — nouvelle version dispo (' + latest + ')</span>';
    }
    if (updateInfo && updateInfo.update_available === null) {
        return '<span class="badge text-bg-light border">version inconnue</span>';
    }
    return '<span class="badge bg-success-subtle text-success-emphasis border">' + escapeHtml(label) + ' — à jour</span>';
}

/** Badge « N utilisateurs » (longueur du tableau users de l'app). */
function appDetailUsersBadgeHtml(users) {
    const count = Array.isArray(users) ? users.length : 0;
    return '<span class="badge text-bg-light border">' + count
        + (count === 1 ? ' utilisateur' : ' utilisateurs') + '</span>';
}

/** Badge de statut d'un déploiement : Réussi / Échoué / En cours… / brut. */
function appDetailDeployBadgeHtml(state) {
    // Badge du moteur de mise à jour (12 états, updates-model) — fallback
    // brut pour un état inconnu, jamais un crash.
    const badge = jobBadge(state);
    return '<span class="badge ' + badge.cls + '">' + escapeHtml(badge.label) + '</span>';
}

// ===== Ouverture / fermeture / routage =====

/**
 * Ouvre la fiche d'une application (global — câblé sur le tableau par
 * data-action="openAppDetail" data-arg1="<slug>" et le clic-ligne).
 * Cache allApps en priorité, sinon fetch /apps/all ; masque la liste,
 * affiche la fiche et pose le hash #admin/apps/<slug>.
 */
async function openAppDetail(slugArg) {
    const slug = String(slugArg || '').trim();
    if (!slug) return;
    // Sentinelle de création (v6) : '__new__' (interne) et 'new' (hash
    // #admin/apps/new, toolbar « Ajouter ») → fiche en mode création.
    if (slug === 'new' || slug === '__new__') return openAppDetailCreate();
    const pane = document.getElementById('appDetailPane');
    if (!pane) { console.warn('[admin-app-detail] #appDetailPane introuvable'); return; }

    // Garde no-op : déjà ouverte sur ce slug (double évènement clic + hash).
    if (_appDetailSlug === slug && !pane.classList.contains('d-none')) return;

    let app = (typeof allApps !== 'undefined' && Array.isArray(allApps))
        ? allApps.find(a => a && a.slug === slug) : null;
    if (!app) {
        // App absente du cache (lien direct #admin/apps/<slug> alors que le
        // filtre Mode côté serveur l'exclut) : un fetch /apps/all la trouve.
        try {
            const fetched = await api.getAllApps('all');
            app = (Array.isArray(fetched) ? fetched : []).find(a => a && a.slug === slug);
        } catch (error) {
            console.error('[admin-app-detail] Rechargement des apps impossible :', error);
        }
    }
    if (!app) {
        showToast('Erreur', 'Application « ' + slug + ' » introuvable.', 'danger');
        // Fiche restée ouverte sur une app supprimée depuis une autre vue
        // (refreshAppDetail) : retour propre à la liste.
        if (!pane.classList.contains('d-none')) closeAppDetail();
        return;
    }

    // Rend l'app visible par les flux par id (allApps) quand elle ne vient
    // pas du tableau : ajout local, le tableau se re-rend de lui-même au
    // prochain loadAdminData (cache remplacé en bloc).
    if (typeof allApps !== 'undefined' && Array.isArray(allApps) && !allApps.some(a => a && a.id === app.id)) {
        allApps.push(app);
    }

    stopAppDetailPolling();
    resetAppDetailCockpit();
    _appDetailSlug = slug;
    _appDetailApp = app;
    _appDetailStatusFetchStarted = false;

    const list = document.getElementById('appsListWrap');
    if (list) list.classList.add('d-none');
    pane.classList.remove('d-none');
    if (typeof appsSplitSyncAfterDetailChange === 'function') appsSplitSyncAfterDetailChange();
    try { window.location.hash = 'admin/apps/' + slug; } catch (e) { /* hash refusé */ }

    // Dirty-check formulaire (admin-app-form.js) : ouvrir une AUTRE app que
    // celle en cours d'édition repart d'un état propre (sans ce reset, le
    // garde de prefillAppFormFromApp sauterait le refill). Un re-render de
    // la MÊME app (refreshAppDetail après sauvegarde) ne touche PAS au flag :
    // c'est le garde de prefill qui décide, et le handler de sauvegarde
    // l'a déjà remis à zéro.
    if (typeof resetAppFormDirtyFlag === 'function') {
        const formAppId = document.getElementById('appId')?.value || '';
        if (formAppId !== String(app.id)) resetAppFormDirtyFlag();
    }

    renderAppDetailPane();
    // Onglet par défaut (Aperçu) posé après le rendu — no-op si
    // setAppDetailMode l'a déjà appliqué, et no-op garanti en mode approval
    // (garde appDetailAllowedTabs : aucun onglet autorisé).
    switchAppDetailTab('overview');
}

/**
 * Ouvre la fiche en mode CRÉATION (v6 — « Ajouter », flux GitHub, hash
 * #admin/apps/new) : la même fiche avec Réglages vide (resetAppFormForCreate
 * — nom vide, slug auto-généré à la frappe, ports alloués automatiquement),
 * sections techniques masquées et badges remplacés par l'encart « Nouvelle
 * application ». L'enregistrement repasse par handleSaveApp (POST /apps/ +
 * auto-deploy si un dépôt Git est configuré), puis retour liste.
 */
function openAppDetailCreate() {
    const pane = document.getElementById('appDetailPane');
    if (!pane) { console.warn('[admin-app-detail] #appDetailPane introuvable'); return; }
    // Garde no-op : déjà en création (double évènement clic + hash).
    if (_appDetailSlug === '__new__' && !pane.classList.contains('d-none')) return;

    stopAppDetailPolling();
    resetAppDetailCockpit();
    _appDetailSlug = '__new__';
    _appDetailApp = null;
    _appDetailStatusFetchStarted = false;

    const list = document.getElementById('appsListWrap');
    if (list) list.classList.add('d-none');
    pane.classList.remove('d-none');
    if (typeof appsSplitSyncAfterDetailChange === 'function') appsSplitSyncAfterDetailChange();
    try { window.location.hash = 'admin/apps/new'; } catch (e) { /* hash refusé */ }

    renderAppDetailPane();
    // Reset du formulaire inline APRÈS le rendu des zones (sync — aucun
    // fetch intermédiaire, contrairement à l'ancienne modale).
    if (typeof resetAppFormForCreate === 'function') resetAppFormForCreate();
}

/** Retour à la liste (bouton « ← Applications ») : masque la fiche + hash liste. */
function closeAppDetail() {
    hideAppDetailPane();
    try { window.location.hash = 'admin/apps'; } catch (e) { /* hash refusé */ }
}

/** Masque la fiche si elle est ouverte (routage hash #admin/apps, back/forward). */
function hideAppDetailIfOpen() {
    const pane = document.getElementById('appDetailPane');
    if (!pane || pane.classList.contains('d-none')) return;
    hideAppDetailPane();
}

/**
 * Masque la fiche et restaure la liste (aucune écriture du hash). Le
 * SQUELETTE STATIQUE n'est PAS vidé : les listeners DOMContentLoaded
 * (génération du slug, preview icône/couleur) doivent survivre ; chaque
 * ouverture re-remplit les zones avant affichage.
 */
function hideAppDetailPane() {
    stopAppDetailPolling();
    resetAppDetailCockpit();
    _appDetailSlug = null;
    _appDetailApp = null;
    // Reset onglets : la prochaine ouverture repart sur Aperçu, les logs
    // seront re-chargés (lazy) au premier affichage des Journaux, et le
    // squelette est laissé cohérent. Aucun poll résiduel :
    // stopAppDetailPolling ci-dessus couvre le cockpit même quand on
    // ferme depuis l'onglet Configuration (déjà suspendu — idempotent).
    _appDetailMode = 'view';
    _appDetailActiveTab = 'overview';
    _appDetailLogsLoadedFor = null;
    applyAppDetailTabDom('overview');
    const pane = document.getElementById('appDetailPane');
    if (pane) pane.classList.add('d-none');
    const list = document.getElementById('appsListWrap');
    if (list) list.classList.remove('d-none');
    if (typeof appsSplitSyncAfterDetailChange === 'function') appsSplitSyncAfterDetailChange();
}

/**
 * Sortie de la vue outil Applications (appelé par leaveAdminHubView dans
 * admin-hub.js à chaque ouverture d'un autre outil ou du hub) : la fiche
 * est fermée sans toucher au hash (openHubTool/showAdminHub posent le leur).
 */
function leaveAppDetail() {
    hideAppDetailPane();
}

/**
 * Stoppe les polls de la fiche (mini-cockpit 10 s) — idempotent. Point
 * d'entrée unique des ouvertures/fermetures de fiche : le poll déploiements
 * 2 s ayant été supprimé, il ne reste que le cockpit.
 */
function stopAppDetailPolling() {
    stopAppDetailCockpitPoll();
}

/**
 * Re-rend la fiche courante avec des données fraîches (appelé après une
 * modification : sauvegarde des réglages inline, approbation, rejet,
 * suppression). Si l'app n'existe plus, retour propre à la liste.
 */
function refreshAppDetail() {
    const slug = _appDetailSlug;
    if (!slug || slug === '__new__') return;
    const pane = document.getElementById('appDetailPane');
    if (!pane || pane.classList.contains('d-none')) return;
    // Réinitialise la garde no-op d'openAppDetail pour forcer le re-render.
    _appDetailSlug = null;
    _appDetailApp = null;
    openAppDetail(slug);
}

// ===== Rendu de la fiche (squelette statique — zones identifiées) =====

function renderAppDetailPane() {
    const slug = _appDetailSlug;
    const app = _appDetailApp;
    const pane = document.getElementById('appDetailPane');
    if (!pane) return;

    // Mode création (slug sentinelle '__new__') : identité « Nouvelle
    // application », Réglages seul (reset effectué par openAppDetailCreate),
    // aucune section technique ni mini-cockpit.
    if (slug === '__new__') {
        fillAppDetailIdentity(null);
        setAppDetailMode('create');
        return;
    }
    if (!app || slug !== app.slug) return;

    const isPending = app.approval_status === 'pending';
    const isRejected = app.approval_status === 'rejected';
    const needsApproval = isPending || isRejected;

    fillAppDetailIdentity(app);

    if (needsApproval) {
        // Fiche réduite : pas de mini-cockpit, pas de Réglages, pas de
        // sections techniques — le workflow d'approbation uniquement.
        setAppDetailMode('approval');
        const reduced = document.getElementById('appDetailReducedPane');
        if (reduced) reduced.innerHTML = renderAppDetailApprovalBlock(app, isPending, isRejected);
        return;
    }

    setAppDetailMode('view');
    // Réglages inline : préfill du formulaire avec les données courantes à
    // chaque ouverture/re-render (fonction existante — admin-app-form.js).
    if (typeof prefillAppFormFromApp === 'function') prefillAppFormFromApp(app);
    loadAppDetailSections();
}

/**
 * Remplit la zone identité de l'en-tête (tuile icône/couleur, nom + badges
 * partagé/Atelier/Non gérée/workflow, slug + URL muted) et les actions
 * (« Ouvrir » — l'édition vit DANS la fiche v6, plus de bouton Éditer).
 */
function fillAppDetailIdentity(app) {
    const tile = document.getElementById('appDetailTile');
    const tileIcon = document.getElementById('appDetailTileIcon');
    const nameEl = document.getElementById('appDetailName');
    const badgesEl = document.getElementById('appDetailNameBadges');
    const subEl = document.getElementById('appDetailSub');
    const actionsEl = document.getElementById('appDetailHeaderActions');
    if (!tile || !tileIcon || !nameEl || !badgesEl || !subEl || !actionsEl) return;

    if (!app) {
        // Mode création : identité dédiée (pas encore d'app enregistrée).
        tile.style.backgroundColor = '#0d6efd';
        tileIcon.className = 'bi bi-app';
        nameEl.textContent = 'Nouvelle application';
        badgesEl.innerHTML = '';
        subEl.textContent = 'Renseignez les réglages puis enregistrez — le déploiement suit automatiquement si un dépôt Git est configuré.';
        actionsEl.innerHTML = '';
        return;
    }

    tile.style.backgroundColor = app.color || '#0d6efd';
    tileIcon.className = app.icon || 'bi-app';
    nameEl.textContent = app.name || app.slug;

    const badges = [];
    if (app.is_shared_service) badges.push('<span class="badge text-bg-info" title="API partagée accessible par tous les Service Accounts">partagé</span>');
    if (app.is_workshop) badges.push('<span class="badge text-bg-warning">Atelier</span>');
    if (app.is_unmanaged) badges.push('<span class="badge text-bg-secondary">Non gérée</span>');
    if (app.approval_status === 'pending') badges.push('<span class="badge text-bg-warning">En attente d\'approbation</span>');
    if (app.approval_status === 'rejected') badges.push('<span class="badge text-bg-danger">Rejetée</span>');
    badgesEl.innerHTML = badges.join('');

    subEl.innerHTML = '<code>' + escapeHtml(app.slug) + '</code>'
        + (app.frontend_url ? ' · <span class="text-break">' + escapeHtml(app.frontend_url) + '</span>' : '');

    // Actions : « Ouvrir » seul (v6 — plus de bouton Éditer dans l'en-tête).
    actionsEl.innerHTML = app.frontend_url
        ? '<a class="btn btn-sm btn-primary" href="' + escapeAttr(app.frontend_url) + '" target="_blank" rel="noopener"'
            + ' title="Ouvrir l\'application dans un nouvel onglet">'
            + hubIcon('external-link') + '<span class="ms-1">Ouvrir</span></a>'
        : '';
}

// ===== Onglets de la fiche (Aperçu / Configuration / Journaux) =====

/**
 * Onglets autorisés selon le mode de la fiche (fonction pure) :
 * 'view' → les 3 onglets ; 'create' → Configuration seul ; 'approval' →
 * aucun (fiche réduite, barre et panneaux masqués).
 */
function appDetailAllowedTabs(mode) {
    if (mode === 'view') return ['overview', 'config', 'logs'];
    if (mode === 'create') return ['config'];
    return [];
}

/**
 * Normalise un identifiant d'onglet (fonction pure) : vide/inconnu →
 * 'overview' (onglet par défaut), valeur reconnue → inchangée.
 */
function normalizeAppDetailTab(tab) {
    return ['overview', 'config', 'logs'].includes(tab) ? tab : 'overview';
}

/**
 * Applique l'état DOM d'un onglet : d-none des 3 panneaux + .active /
 * aria-selected des 3 boutons (idempotent — appelé par switchAppDetailTab
 * et setAppDetailMode ; le squelette n'est jamais détruit).
 */
function applyAppDetailTabDom(tab) {
    const panels = {
        overview: 'appDetailTabOverview',
        config: 'appDetailTabConfig',
        logs: 'appDetailTabLogs',
    };
    for (const name of Object.keys(panels)) {
        const panel = document.getElementById(panels[name]);
        if (panel) panel.classList.toggle('d-none', name !== tab);
        const button = document.querySelector('#appDetailTabs [data-arg1="' + name + '"]');
        if (button) {
            button.classList.toggle('active', name === tab);
            button.setAttribute('aria-selected', name === tab ? 'true' : 'false');
        }
    }
}

/**
 * Bascule l'onglet actif de la fiche (délégation
 * data-action="switchAppDetailTab" data-arg1="<tab>") :
 * - normalisation + garde appDetailAllowedTabs(_appDetailMode) : tab
 *   inconnue ou mode sans onglets (approval) → no-op silencieux ;
 * - toggle d-none des 3 panneaux + .active des boutons ;
 * - Configuration active → cockpit suspendu (stopAppDetailCockpitPoll :
 *   aucun fetch n'écrit près de la zone éditable pendant la saisie) ; en
 *   quittant Configuration → redémarré pour le slug courant ;
 * - premier affichage des Journaux d'une fiche → loadAppDetailLogs() (lazy,
 *   une fois par fiche ; rechargement ensuite manuel via le bouton).
 */
function switchAppDetailTab(tab) {
    const target = normalizeAppDetailTab(tab);
    if (!appDetailAllowedTabs(_appDetailMode).includes(target)) return;
    const previous = _appDetailActiveTab;
    _appDetailActiveTab = target;
    applyAppDetailTabDom(target);
    if (target === 'config') {
        // Filet de sécurité édition : plus aucun fetch cockpit pendant la
        // saisie (le tick du poll garde aussi une garde _appDetailActiveTab).
        stopAppDetailCockpitPoll();
    } else if (previous === 'config' && _appDetailSlug && _appDetailSlug !== '__new__') {
        // Quitter Configuration : le mini-cockpit reprend (10 s).
        startAppDetailCockpitPoll(_appDetailSlug);
    }
    if (target === 'logs' && _appDetailLogsLoadedFor !== _appDetailSlug) {
        _appDetailLogsLoadedFor = _appDetailSlug;
        loadAppDetailLogs();
    }
}

/**
 * Bascule les zones du squelette selon le mode :
 * - 'view'     : fiche complète (mini-cockpit, badges, barre d'onglets +
 *                panneaux Aperçu/Configuration/Journaux) ;
 * - 'create'   : création — barre d'onglets masquée, panneau Configuration
 *                seul visible, encart « Nouvelle application » à la place
 *                des badges ;
 * - 'approval' : fiche réduite pending/rejected (en-tête + bloc workflow,
 *                barre d'onglets et panneaux masqués).
 */
function setAppDetailMode(mode) {
    _appDetailMode = mode;
    const show = (id, visible) => {
        const el = document.getElementById(id);
        if (el) el.classList.toggle('d-none', !visible);
    };
    const isView = mode === 'view';
    const isCreate = mode === 'create';
    show('appDetailMiniMonitor', isView);
    show('appDetailHeaderActions', isView);
    show('appDetailStatusBadges', isView);
    show('appDetailCreateNote', isCreate);
    show('appDetailTabs', isView);
    show('appDetailSettingsCard', mode !== 'approval');
    show('appDetailReducedPane', mode === 'approval');
    if (isView) {
        // (Ré)affichage complet : reset à l'onglet par défaut (Aperçu) —
        // panneaux et boutons recalés ; le cockpit est (re)démarré par
        // loadAppDetailSections, appelé juste après.
        _appDetailActiveTab = 'overview';
        applyAppDetailTabDom('overview');
    } else if (isCreate) {
        // Création : barre masquée, panneau Configuration seul visible
        // (équivalent de l'ancienne fiche « Réglages seul »).
        _appDetailActiveTab = 'config';
        applyAppDetailTabDom('config');
    } else {
        // Approval : ni barre ni panneaux (fiche réduite uniquement).
        show('appDetailTabOverview', false);
        show('appDetailTabConfig', false);
        show('appDetailTabLogs', false);
    }
}

// ===== Tick cockpit (en-tête compact) =====

/**
 * Réinitialise le dernier relevé cockpit, la chip conteneur et le HTML de
 * badge version mémorisé, puis remet les chips CPU/RAM/uptime à « — ».
 * Appelé à chaque ouverture/fermeture de fiche : aucune valeur de l'app
 * précédente ne peut fuiter dans l'en-tête.
 */
function resetAppDetailCockpit() {
    _cockpitLast = null;
    _appDetailContainerStatus = null;
    _appDetailVersionBadgeHtml = null;
    renderAppDetailCockpitChips({ unavailable: true });
}

/**
 * Poll 10 s du cockpit TANT QUE la fiche est visible (garde à chaque
 * tick : fiche masquée, autre outil, slug changé, mode création → stop).
 * Démarré à l'ouverture d'une fiche active (loadAppDetailSections), stoppé
 * par stopAppDetailPolling à chaque fermeture/retour.
 */
function startAppDetailCockpitPoll(slug) {
    if (_appDetailCockpitTimer && _appDetailCockpitSlug === slug) return;
    stopAppDetailCockpitPoll();
    _appDetailCockpitSlug = slug;
    loadAppDetailCockpit(); // 1ᵉʳ relevé immédiat (les suivants : 1×/10 s)
    _appDetailCockpitTimer = setInterval(() => {
        const pane = document.getElementById('appDetailPane');
        const adminSection = document.getElementById('adminSection');
        if (!pane || pane.classList.contains('d-none')
            || (adminSection && adminSection.classList.contains('d-none'))
            || _appDetailSlug !== slug || _appDetailSlug === '__new__') {
            stopAppDetailCockpitPoll();
            return;
        }
        // Onglet Configuration actif : fetch skippé, TIMER CONSERVÉ — second
        // filet après stopAppDetailCockpitPoll (switchAppDetailTab) : aucun
        // appel réseau n'écrit près de la zone éditable pendant la saisie.
        if (_appDetailActiveTab === 'config') return;
        loadAppDetailCockpit();
    }, APP_DETAIL_COCKPIT_POLL_MS);
}

/** Stoppe le poll cockpit s'il tourne (idempotent). */
function stopAppDetailCockpitPoll() {
    if (_appDetailCockpitTimer) {
        clearInterval(_appDetailCockpitTimer);
        _appDetailCockpitTimer = null;
    }
    _appDetailCockpitSlug = null;
}

/**
 * Mémorise le statut conteneur du sujet et re-rend la rangée d'état (la
 * chip « conteneur : … »). Null = conteneur non trouvé / fetch en cours →
 * chip absente. Aucun re-rendu si inchangé (les SSE rappellent souvent
 * updateAppDetailStatusBadges — on évite les réécritures inutiles).
 */
function setAppDetailContainerStatus(status) {
    const next = (typeof status === 'string' && status) ? status : null;
    if (next === _appDetailContainerStatus) return;
    _appDetailContainerStatus = next;
    updateAppDetailStatusBadges();
}

/**
 * Un tick du cockpit : fetch docker-info, met à jour les chips CPU/RAM/
 * uptime (sans sparkline — chips texte, aucune animation) et la chip
 * « conteneur : … ». Erreur réseau / conteneur arrêté → chips « — » muted
 * (jamais de popup) ; la chip santé garde le dernier état connu
 * (runtimeStates, rendu par updateAppDetailStatusBadges).
 */
async function loadAppDetailCockpit() {
    const slug = _appDetailSlug;
    if (!slug || slug === '__new__') return;

    let info = null;
    try {
        info = await api.getAppDockerInfo(slug);
    } catch (error) {
        // Contrat erreur HTTP (api.js) : error.status = code HTTP numérique.
        // 403 = refus d'autorisation DÉFINITIF → stop immédiat du poll 10 s
        // (pas de retries voués à l'échec), chips rendues à l'état « — ».
        if (error && error.status === 403) {
            stopAppDetailCockpitPoll();
            info = null;
        } else {
            info = null; // injoignable : traité comme conteneur non trouvé
        }
    }
    if (_appDetailSlug !== slug) return; // fiche changée/fermée entre-temps

    const stats = info && info.container_found && info.container_stats ? info.container_stats : null;
    const running = Boolean(info
        && info.container_found
        && (info.container_status || 'running') === 'running'
        && stats);

    if (!running) {
        // Conteneur arrêté / scan désactivé / stats absentes : chips « — » ;
        // la chip conteneur affiche le statut Docker RÉEL s'il est connu
        // (« exited »…) — jamais « running » inventé.
        _cockpitLast = null;
        setAppDetailContainerStatus(info && info.container_found ? (info.container_status || null) : null);
        renderAppDetailCockpitChips({ unavailable: true });
        return;
    }

    const cpu = Number(stats.cpu_percent);
    const memUse = Number(stats.memory_usage_mb);
    const memLimit = Number(stats.memory_limit_mb);
    _cockpitLast = {
        cpu: Number.isFinite(cpu) ? Math.max(0, cpu) : null,
        memUse: Number.isFinite(memUse) ? Math.max(0, memUse) : null,
        memLimit: Number.isFinite(memLimit) ? Math.max(0, memLimit) : null,
        uptime: stats.uptime_seconds,
    };
    setAppDetailContainerStatus(info.container_status || 'running');
    renderAppDetailCockpitChips({});
}

/**
 * Re-rend les 3 chips ressources STATIQUES de l'en-tête (CPU / RAM / uptime,
 * squelette index.html — IDs inchangés). opts.unavailable : conteneur
 * arrêté/injoignable ou reset → « — » muted ; la valeur manque dans le
 * relevé → « — » (jamais de 0 inventé).
 */
function renderAppDetailCockpitChips(opts = {}) {
    const last = opts.unavailable ? null : _cockpitLast;

    const cpuEl = document.getElementById('appDetailCpuVal');
    if (cpuEl) cpuEl.textContent = (last && last.cpu !== null) ? formatAppDetailFrNumber(last.cpu, 1) + ' %' : '—';

    const ramEl = document.getElementById('appDetailRamVal');
    if (ramEl) ramEl.textContent = (last && last.memUse !== null) ? Math.round(last.memUse) + ' Mo' : '—';
    const ramSubEl = document.getElementById('appDetailRamSub');
    if (ramSubEl) {
        const pct = (last && last.memUse !== null && last.memLimit > 0)
            ? '(' + Math.round((last.memUse / last.memLimit) * 100) + ' %)' : '';
        ramSubEl.textContent = pct;
    }

    const uptimeEl = document.getElementById('appDetailUptimeVal');
    if (uptimeEl) {
        uptimeEl.textContent = (last && Number.isFinite(Number(last.uptime)))
            ? formatAppDetailUptime(last.uptime) : '—';
    }
}

// ===== Rangée de chips d'état =====

/**
 * Rangée de chips compactes v7 (en-tête, remplace les 4 grandes cartes
 * métriques) : ● santé·latence (runtimeStates — sonde + SSE), version
 * (update-check, mémoire _appDetailVersionBadgeHtml pour éviter le
 * clignotement « version… » au re-rendu SSE), conteneur (docker-info,
 * statut brut) et groupe (cache allApps). Le compteur d'utilisateurs vit
 * dans la carte État de l'Aperçu ; le badge « Docker : … » est remplacé par
 * la chip conteneur. Conteneur #appDetailStatusBadges — ré-appelé par les
 * SSE via renderAppRuntimeState (admin-apps.js).
 */
function updateAppDetailStatusBadges() {
    const container = document.getElementById('appDetailStatusBadges');
    if (!container || _appDetailSlug === null || _appDetailSlug === '__new__') return;
    const app = _appDetailApp;
    const state = (typeof runtimeStates !== 'undefined') ? runtimeStates[_appDetailSlug] : null;
    const parts = [];

    // Chip santé·latence (badge existant — en ligne · N ms / hors ligne / stoppée).
    const healthHtml = appDetailHealthBadgeHtml(state);
    if (healthHtml) parts.push(healthHtml);

    // Chip version (remplie par update-check ; placeholder tant que le
    // fetch n'a pas répondu, HTML mémorisé après — pas de clignotement SSE).
    parts.push(_appDetailVersionBadgeHtml
        || '<span id="appDetailVersionBadge"><span class="badge text-bg-light border">version…</span></span>');

    // Chip conteneur : statut Docker brut, seulement s'il est connu.
    if (_appDetailContainerStatus) {
        parts.push('<span class="badge text-bg-light border" title="Statut du conteneur (docker-info)">conteneur : '
            + escapeHtml(_appDetailContainerStatus) + '</span>');
    }

    // Chip groupe (cache allApps — group {id, name, icon, color}).
    const group = app && app.group;
    if (group && group.name) {
        parts.push('<span class="badge text-bg-light border" title="Groupe de l\'application">groupe : '
            + escapeHtml(group.name) + '</span>');
    }

    container.innerHTML = parts.join('');
}

/**
 * Badge Docker/Health absent des runtimeStates (fiche ouverte avant le test
 * initial) : un appel refreshAppsStatus() une seule fois par ouverture de
 * fiche, puis re-render des badges. Jamais de polling ici.
 */
function ensureAppDetailStatusFetched(slug) {
    if (_appDetailStatusFetchStarted) return;
    const state = (typeof runtimeStates !== 'undefined') ? runtimeStates[slug] : null;
    _appDetailStatusFetchStarted = true;
    if (state && state.health) return; // déjà renseigné : rien à faire
    if (typeof refreshAppsStatus === 'function') {
        Promise.resolve(refreshAppsStatus()).finally(() => updateAppDetailStatusBadges());
    }
}

// ===== Chargement des sections + badges =====

/**
 * Lance les chargements de la fiche active (chips d'état, update-check,
 * déploiements, changelog, docker, cockpit 10 s) ET les fetchs de domaines
 * de l'onglet Aperçu (dépendances, sauvegarde, intégrations — rendu
 * progressif, chaque carte a son état vide discret). Chaque consommateur
 * re-vérifie _appDetailSlug : changer de fiche/outil en cours de route ne
 * rend rien. (Les logs ne sont PAS ici : chargement lazy au premier
 * affichage de l'onglet Journaux — switchAppDetailTab.)
 */
function loadAppDetailSections() {
    const slug = _appDetailSlug;
    const app = _appDetailApp;
    if (!slug || slug === '__new__' || !app) return;

    ensureAppDetailStatusFetched(slug);
    updateAppDetailStatusBadges();
    refreshAppDetailDeployments();
    loadAppDetailChangelog(slug);
    renderAppDetailLastDeploy(app);
    renderAppDetailStateCard(app);
    startAppDetailCockpitPoll(slug);

    // Docker : état de chargement explicite puis fetch (le corps est rendu à
    // l'ouverture ; les ticks cockpit rafraîchissent ensuite la chip
    // conteneur et les chips ressources sans re-rendre ce corps).
    const dockerBody = document.getElementById('appDetailDockerBody');
    if (dockerBody) dockerBody.innerHTML = '<span class="text-muted">Chargement…</span>';
    loadAppDetailDocker(slug);

    // Aperçu : cartes de domaines en parallèle (rendu progressif — aucune
    // carte n'attend les autres).
    loadAppDetailDeps(slug);
    loadAppDetailBackup(slug);
    loadAppDetailIntegrations(slug);

    // Badge version + ligne « Version installée » via update-check
    // (comparaison semver enregistré vs live). Le wrapper
    // #appDetailVersionBadge reste en place (innerHTML) : un re-rendu SSE
    // (updateAppDetailStatusBadges) réécrit la chip via le HTML mémorisé —
    // jamais de clignotement « version… ».
    const renderVersion = updateInfo => {
        const badge = appDetailVersionBadgeHtml(app.version, updateInfo);
        _appDetailVersionBadgeHtml = '<span id="appDetailVersionBadge">' + badge + '</span>';
        const box = document.getElementById('appDetailVersionBadge');
        if (box) box.innerHTML = badge;
        const line = document.getElementById('appDetailVersionLine');
        if (line) line.innerHTML = '<span class="text-muted">Version installée :</span> ' + badge;
    };
    api.checkUpdate(slug).then(updateInfo => {
        if (_appDetailSlug !== slug) return;
        renderVersion(updateInfo);
    }).catch(() => {
        if (_appDetailSlug !== slug) return;
        renderVersion(null);
    });
}

// ===== Carte Versions & changelog : lignes d'en-tête =====

/**
 * Ligne « Dernier déploiement » de la carte Versions & changelog — source
 * allApps.last_deployment {status, finished_at} (cache déjà chargé, aucun
 * fetch). Absent → « — » (jamais d'invention).
 */
function renderAppDetailLastDeploy(app) {
    const line = document.getElementById('appDetailLastDeployLine');
    if (!line) return;
    const dep = app && app.last_deployment;
    if (!dep || (!dep.status && !dep.finished_at)) {
        line.innerHTML = '<span class="text-muted">Dernier déploiement : —</span>';
        return;
    }
    line.innerHTML = '<span class="text-muted">Dernier déploiement :</span> '
        + (dep.status ? appDetailDeployBadgeHtml(dep.status) : '—')
        + (dep.finished_at
            ? ' <span class="text-muted">· ' + escapeHtml(formatAppDetailDateTime(dep.finished_at)) + '</span>'
            : '');
}

// ===== Carte Dépendances (onglet Aperçu) =====

/**
 * Dépendances dont le SUJET est l'app courante : GET /apps/dependencies →
 * filtrer source === slug (helpers globaux du module admin-app-dependencies.js
 * — classic scripts partagent le scope global : depsEdgeFreshness,
 * DEPS_FRESH_LABELS, DEPS_FRESH_BADGE_CLS, depsFmtDate, avec gardes typeof
 * pour ne jamais crasher si le module n'est pas chargé). Erreur → état vide
 * discret. Le lien « voir la vue Dépendances » (data-action openHubTool,
 * squelette statique) bascule vers l'onglet admin existant.
 */
async function loadAppDetailDeps(slug) {
    const body = document.getElementById('appDetailDepsBody');
    if (!body) return;
    try {
        const data = await api.getAppDependencies();
        if (_appDetailSlug !== slug) return; // fiche changée entre-temps
        const deps = (data && Array.isArray(data.dependencies) ? data.dependencies : [])
            .filter(d => d && d.source === slug);
        if (deps.length === 0) {
            body.innerHTML = '<span class="text-muted">Aucune dépendance déclarée.</span>';
            return;
        }
        body.innerHTML = deps.map(dep => {
            const fresh = (typeof depsEdgeFreshness === 'function') ? depsEdgeFreshness(dep) : 'never';
            const label = (typeof DEPS_FRESH_LABELS !== 'undefined' && DEPS_FRESH_LABELS[fresh])
                ? DEPS_FRESH_LABELS[fresh] : fresh;
            const cls = (typeof DEPS_FRESH_BADGE_CLS !== 'undefined' && DEPS_FRESH_BADGE_CLS[fresh])
                ? DEPS_FRESH_BADGE_CLS[fresh] : 'bg-secondary';
            const note = (typeof dep.note === 'string' && dep.note.trim()) || '';
            const noteHtml = note
                ? '<span class="text-muted text-truncate" style="max-width:280px" title="'
                    + escapeAttr(note) + '">' + escapeHtml(note) + '</span>'
                : '';
            return '<div class="d-flex flex-wrap align-items-center gap-2 py-1 border-bottom">'
                + '<code>' + escapeHtml(dep.source || '—') + ' → ' + escapeHtml(dep.target || '—') + '</code>'
                + '<span class="badge ' + cls + '">' + escapeHtml(label) + '</span>'
                + '<span class="text-muted">' + escapeHtml(depsFmtDate(dep.last_sync_at)) + '</span>'
                + noteHtml
                + '</div>';
        }).join('');
    } catch (error) {
        if (_appDetailSlug !== slug) return;
        body.innerHTML = '<span class="text-muted">Dépendances indisponibles.</span>';
    }
}

// ===== Carte Sauvegarde (onglet Aperçu) =====

/**
 * Dernière sauvegarde de l'app : GET /apps/{slug}/backup/latest (api.request
 * — pas de méthode dédiée dans api.js). 200 → date + taille + statut ;
 * 404/vide/erreur → « jamais sauvegardée » (état vide discret, pas d'erreur).
 */
async function loadAppDetailBackup(slug) {
    const body = document.getElementById('appDetailBackupBody');
    if (!body) return;
    const BACKUP_STATUS_LABELS = {
        success: 'réussie',
        pending: 'en cours',
        running: 'en cours',
        failed: 'échouée',
        error: 'échouée',
    };
    try {
        const data = await api.request('/apps/' + encodeURIComponent(slug) + '/backup/latest');
        if (_appDetailSlug !== slug) return;
        if (!data || !data.created_at) {
            body.innerHTML = '<span class="text-muted">Jamais sauvegardée.</span>';
            return;
        }
        const statusLabel = data.status
            ? (BACKUP_STATUS_LABELS[String(data.status).toLowerCase()] || String(data.status))
            : '—';
        body.innerHTML = '<div>Dernière sauvegarde : <strong>'
            + escapeHtml(formatAppDetailDateTime(data.created_at)) + '</strong></div>'
            + '<div class="text-muted">Taille : ' + escapeHtml(data.total_size_human || '—')
            + ' · statut : ' + escapeHtml(statusLabel) + '</div>';
    } catch (error) {
        if (_appDetailSlug !== slug) return;
        body.innerHTML = '<span class="text-muted">Jamais sauvegardée.</span>';
    }
}

// ===== Carte Intégrations (onglet Aperçu) =====

/**
 * Intégrations de l'app : client OIDC associé (GET /oidc/clients, filtre
 * app_id === id numérique) + date de son dernier token (GET /audit/logs
 * action=oidc_token, première entrée — vide/erreur → « aucun ») ; atelier
 * (ws_slug + opération active — booléen côté backend) SEULEMENT si
 * is_workshop. Rendu progressif : chaque ligne se remplit quand sa réponse
 * arrive ; erreur → état vide discret.
 */
async function loadAppDetailIntegrations(slug) {
    const body = document.getElementById('appDetailIntegrationsBody');
    if (!body) return;
    const app = _appDetailApp;
    const appNumericId = app ? Number(app.id) : NaN;

    const oidcJob = (async () => {
        try {
            const clients = await api.getOidcClients();
            if (_appDetailSlug !== slug) return '';
            const client = (Array.isArray(clients) ? clients : [])
                .find(c => c && Number(c.app_id) === appNumericId);
            if (!client) {
                return '<div class="py-1 border-bottom"><span class="text-muted">OIDC : aucun client associé</span></div>';
            }
            let lastToken = 'aucun';
            try {
                const logs = await api.getAuditLogs({
                    action: 'oidc_token', target: client.client_id, pageSize: 10,
                });
                if (_appDetailSlug !== slug) return '';
                const entry = logs && Array.isArray(logs.logs) ? logs.logs[0] : null;
                if (entry && entry.created_at) lastToken = formatAppDetailDateTime(entry.created_at);
            } catch (e) { /* audit indisponible → « aucun » */ }
            return '<div class="py-1 border-bottom">OIDC : <code>' + escapeHtml(client.client_id || '—') + '</code>'
                + '<span class="text-muted"> · dernier token : ' + escapeHtml(lastToken) + '</span></div>';
        } catch (error) {
            if (_appDetailSlug !== slug) return '';
            return '<div class="py-1 border-bottom"><span class="text-muted">OIDC : indisponible</span></div>';
        }
    })();

    const workshopJob = (app && app.is_workshop) ? (async () => {
        try {
            const ws = await api.getWorkshopState(slug);
            if (_appDetailSlug !== slug) return '';
            const opActive = Boolean(ws && ws.active_operation);
            return '<div class="py-1">Atelier : <code>' + escapeHtml((ws && ws.ws_slug) || '—') + '</code>'
                + '<span class="text-muted"> · opération active : '
                + (opActive ? 'oui' : 'aucune') + '</span></div>';
        } catch (error) {
            if (_appDetailSlug !== slug) return '';
            return '<div class="py-1"><span class="text-muted">Atelier : indisponible</span></div>';
        }
    })() : Promise.resolve('');

    const parts = await Promise.all([oidcJob, workshopJob]);
    if (_appDetailSlug !== slug) return;
    body.innerHTML = parts.filter(Boolean).join('')
        || '<span class="text-muted">Aucune intégration.</span>';
}

// ===== Carte État (onglet Aperçu) =====

/**
 * Carte État — rendu STATIQUE depuis le cache allApps (aucun fetch) :
 * Active, Auth requise, nombre d'utilisateurs (badge existant — la puce
 * utilisateurs a quitté l'en-tête compact).
 */
function renderAppDetailStateCard(app) {
    const body = document.getElementById('appDetailStateBody');
    if (!body) return;
    if (!app) { body.innerHTML = ''; return; }
    body.innerHTML = '<div class="d-flex flex-wrap gap-1 align-items-center">'
        + '<span class="badge ' + (app.is_active ? 'bg-success' : 'bg-secondary') + '">'
        + (app.is_active ? 'Active' : 'Inactive') + '</span>'
        + '<span class="badge ' + (app.requires_auth ? 'text-bg-info' : 'text-bg-light border') + '">'
        + (app.requires_auth ? 'Auth requise' : 'Sans authentification') + '</span>'
        + appDetailUsersBadgeHtml(app.users)
        + '</div>';
}

// ===== Section Mises à jour =====

/**
 * Charge (ou recharge via le bouton Actualiser) les jobs du moteur du sujet
 * (miroir : actifs en tête, terminaux ensuite). Appelé à l'ouverture de la
 * fiche (loadAppDetailSections) et au clic « Actualiser » UNIQUEMENT —
 * AUCUN polling automatique : le poll 2 s qui réécrivait la carte (et
 * refermait les <details> ouverts en pleine lecture) a été supprimé.
 * En cas d'erreur (403 compris — contrat error.status/error.detail de
 * api.js) : message local dans la carte, aucune tentative automatique.
 */
async function refreshAppDetailDeployments() {
    const slug = _appDetailSlug;
    if (!slug || slug === '__new__') return;
    const container = document.getElementById('appDetailDeployments');
    if (container) container.innerHTML = '<span class="text-muted">Chargement…</span>';
    try {
        const data = await api.listUpdateJobs({ subject: slug, limit: 10 });
        renderAppDetailDeployments(slug, data);
    } catch (error) {
        if (_appDetailSlug !== slug) return;
        const box = document.getElementById('appDetailDeployments');
        if (box) {
            box.innerHTML = '<span class="text-muted">Historique des mises à jour indisponible : '
                + escapeHtml(error.detail || error.message || 'erreur réseau') + '</span>';
        }
        // Affichage local conservé, aucun retry : le fetch est ponctuel
        // (le poll 2 s est supprimé — il n'y a plus de timer à stopper ici,
        // et le poll cockpit 10 s, indépendant, doit continuer de vivre).
    }
}

/**
 * Rend les jobs du moteur du sujet (vues du miroir) : le job actif en tête
 * (badge d'état, étape courante, démarré à, déclencheur), puis l'historique
 * des jobs terminaux (≤ 10, dates fr). Rendu STATIQUE — pas de re-rendu
 * périodique : le poll 2 s qui réécrivait la carte toutes les 2 s tant
 * qu'un job était actif (refermant les <details> ouverts) a été supprimé.
 * Le contenu se rafraîchit à l'ouverture de la fiche et via le bouton
 * « Actualiser » (refreshAppDetailDeployments).
 */
function renderAppDetailDeployments(slug, data) {
    if (_appDetailSlug !== slug) return;
    const container = document.getElementById('appDetailDeployments');
    if (!container) return;

    const jobs = Array.isArray(data && data.jobs) ? data.jobs.map(mapJobView) : [];
    const current = jobs.find(j => j.isActive) || null;
    const history = jobs.filter(j => j.terminal).slice(0, 10);

    if (!current && history.length === 0) {
        container.innerHTML = '<span class="text-muted">Aucune mise à jour enregistrée pour cette application.</span>';
        return;
    }

    const parts = [];
    if (current) {
        const step = stepLabel(current.step);
        const duration = formatAppDetailDuration(current.created_at, current.updated_at);
        parts.push('<div class="mb-2"><strong>Mise à jour en cours :</strong> '
            + appDetailDeployBadgeHtml(current.state)
            + '<span class="text-muted">'
            + (step ? ' · ' + escapeHtml(step) : '')
            + (duration ? ' · ' + escapeHtml(duration) : '')
            + (current.triggered_by ? ' · par ' + escapeHtml(current.triggered_by) : '')
            + '</span></div>');
    }

    if (history.length > 0) {
        const items = history.map(job => {
            const duration = formatAppDetailDuration(job.created_at, job.finished_at);
            const kindLabel = job.mode === 'install' ? 'Installation' : 'Mise à jour';
            return '<details class="border-bottom pb-1 mb-1">'
                + '<summary style="cursor:pointer">' + appDetailDeployBadgeHtml(job.state)
                + ' <span class="text-muted">' + kindLabel
                + ' · ' + formatAppDetailDateTime(job.finished_at || job.updated_at)
                + (duration ? ' · ' + escapeHtml(duration) : '')
                + (job.triggered_by ? ' · par ' + escapeHtml(job.triggered_by) : '')
                + '</span></summary></details>';
        }).join('');
        parts.push('<div class="text-muted mb-1">Historique :</div><div class="appdetail-scroll">' + items + '</div>');
    }

    container.innerHTML = parts.join('');
}

// ===== Section Changelog =====

/** Changelog (markdown minimal) + 3 dernières releases (tag + date). */
async function loadAppDetailChangelog(slug) {
    const results = await Promise.allSettled([
        api.getChangelog(slug),
        api.getReleases(slug),
    ]);
    if (_appDetailSlug !== slug) return; // fiche changée entre-temps

    // Lien « CHANGELOG complet ↗ » dans l'en-tête de carte (squelette
    // statique) : UNIQUEMENT si un changelog existe réellement — pas juste
    // parce qu'un dépôt GitHub est configuré.
    const changelogOk = results[0].status === 'fulfilled'
        && results[0].value && results[0].value.ok && results[0].value.markdown;
    const linkBox = document.getElementById('appDetailChangelogLink');
    if (linkBox) {
        const repoUrl = changelogOk
            ? appDetailGithubUrl(_appDetailApp ? _appDetailApp.git_repo_url : null)
            : null;
        linkBox.innerHTML = repoUrl
            ? '<a class="small" href="' + escapeAttr(repoUrl + '/blob/HEAD/CHANGELOG.md') + '" target="_blank" rel="noopener"'
                + ' title="CHANGELOG.md sur GitHub">CHANGELOG complet ↗</a>'
            : '';
    }

    const body = document.getElementById('appDetailChangelogBody');
    if (body) {
        if (results[0].status === 'fulfilled') {
            const changelog = results[0].value;
            if (changelog && changelog.ok && changelog.markdown) {
                body.innerHTML = renderAppDetailMarkdown(changelog.markdown);
            } else if (changelog && changelog.repo_configured === false) {
                body.innerHTML = '<span class="text-muted">Aucun dépôt GitHub configuré pour cette application.</span>';
            } else {
                body.innerHTML = '<span class="text-muted">Changelog indisponible pour cette application.</span>';
            }
        } else {
            const reason = results[0].reason && results[0].reason.message ? results[0].reason.message : 'erreur réseau';
            body.innerHTML = '<span class="text-muted">Changelog indisponible : ' + escapeHtml(reason) + '</span>';
        }
    }

    const releasesBox = document.getElementById('appDetailReleasesBody');
    if (releasesBox) {
        const releases = (results[1].status === 'fulfilled' && results[1].value && Array.isArray(results[1].value.releases))
            ? results[1].value.releases.slice(0, 3)
            : [];
        if (releases.length > 0) {
            releasesBox.innerHTML = '<hr class="my-2"><div class="text-muted mb-1">Dernières releases :</div>'
                + releases.map(r => '<div class="d-flex align-items-center gap-2">'
                    + '<code>' + escapeHtml(r.tag || '—') + '</code>'
                    + '<span class="text-muted">' + formatAppDetailDateTime(r.published_at) + '</span>'
                    + '</div>').join('');
        } else {
            releasesBox.innerHTML = '';
        }
    }
}

// ===== Section Logs =====

/**
 * Charge les logs (service/tail lus dans les <select> statiques). Réponses
 * ordonnées par séquence : changer service/tail en rafale n'affiche que la
 * dernière demande. Erreur → ligne muted inline (textContent, jamais de
 * popup). AUCUN polling.
 */
async function loadAppDetailLogs() {
    const slug = _appDetailSlug;
    const pre = document.getElementById('appDetailLogsPre');
    if (!slug || slug === '__new__' || !pre) return;
    const service = document.getElementById('appDetailLogService')?.value || 'api';
    const tail = parseInt(document.getElementById('appDetailLogTail')?.value || '150', 10) || 150;
    const seq = ++_appDetailLogFetchSeq;
    pre.textContent = 'Chargement des logs (' + service + ', ' + tail + ' dernières lignes)…';
    try {
        const data = await api.getAppLogs(slug, tail, service);
        if (_appDetailSlug !== slug || seq !== _appDetailLogFetchSeq) return; // réponse périmée
        const lines = Array.isArray(data && data.lines) ? data.lines : [];
        pre.textContent = lines.length > 0 ? lines.join('\n') : '(aucune ligne de log)';
    } catch (error) {
        if (_appDetailSlug !== slug || seq !== _appDetailLogFetchSeq) return;
        pre.textContent = 'Erreur : ' + (error.message || 'récupération impossible') + ' — réessayez avec « Actualiser ».';
    }
}

// ===== Section Docker (carte Aperçu) =====

/**
 * Corps de la carte Docker (Task 3 — plus de collapse ni de résumé
 * dupliqué : la chip « conteneur : … » de l'en-tête porte l'état) : image
 * (tag principal), ports formatés host→container/proto, état + nombre de
 * redémarrages (« — » si null — jamais 0 inventé), uptime, et bouton
 * « Détails complets » (modale existante showDockerDetails,
 * admin-app-form.js — aucune duplication). Un seul fetch à l'ouverture ;
 * les ticks cockpit mettent à jour la chip conteneur, pas ce corps.
 */
async function loadAppDetailDocker(slug) {
    let info = null;
    let fetchError = null;
    try {
        info = await api.getAppDockerInfo(slug);
    } catch (error) {
        fetchError = error;
    }
    if (_appDetailSlug !== slug) return; // fiche changée entre-temps

    const body = document.getElementById('appDetailDockerBody');

    if (fetchError) {
        setAppDetailContainerStatus(null);
        if (body) {
            body.innerHTML = '<span class="text-muted">Informations Docker indisponibles : '
                + escapeHtml(fetchError.message || 'erreur réseau') + '</span>';
        }
        return;
    }

    const containerFound = Boolean(info && info.container_found);
    setAppDetailContainerStatus(containerFound ? (info.container_status || null) : null);

    if (!body) return;

    if (!containerFound) {
        body.innerHTML = '<span class="text-muted">'
            + (info && info.docker_available === false
                ? 'Scan Docker désactivé (socket non monté dans le Hub).'
                : 'Conteneur non trouvé pour cette application.')
            + '</span>';
        return;
    }

    const stats = info.container_stats || null;
    const ports = Array.isArray(info.ports) ? info.ports : [];
    // Format host→container/proto (host en gras — c'est l'entrée publique).
    const portsHtml = ports.length > 0
        ? ports.map(p => '<div><strong>' + escapeHtml(String(p.host_port ?? '—')) + '</strong> → '
            + escapeHtml(String(p.container_port ?? '—')) + '/'
            + escapeHtml(String(p.protocol || 'tcp'))
            + '</div>').join('')
        : '<span class="text-muted">Aucun port exposé</span>';

    // Redémarrages : null/absent → « — » (le backend ne renvoie le compte
    // que s'il est disponible — jamais de 0 inventé côté fiche).
    const restartCount = info.restart_count;
    const restartHtml = (restartCount === null || restartCount === undefined)
        ? '—'
        : escapeHtml(String(restartCount));
    const uptimeHtml = (stats && Number.isFinite(Number(stats.uptime_seconds)))
        ? escapeHtml(formatAppDetailUptime(stats.uptime_seconds))
        : '—';

    body.innerHTML = ''
        + '<div class="row g-2">'
        + '<div class="col-md-6">'
        + '<div class="text-muted">Image</div><div class="text-break"><code>' + escapeHtml(info.container_image || '—') + '</code></div>'
        + '<div class="text-muted mt-1">État</div><div><code>' + escapeHtml(info.container_status || '—') + '</code>'
        + ' <span class="text-muted">· redémarrages : ' + restartHtml + '</span></div>'
        + '<div class="text-muted mt-1">Uptime</div><div>' + uptimeHtml + '</div>'
        + '</div>'
        + '<div class="col-md-6"><div class="text-muted">Ports</div>' + portsHtml + '</div>'
        + '</div>'
        + '<div class="mt-2">'
        + '<button class="btn btn-sm btn-outline-secondary" data-action="showDockerDetails" data-arg1="' + escapeAttr(slug) + '"'
        + ' title="Variables APP_*, labels, réseaux, ressources (modale)">Détails complets</button>'
        + '</div>';
}

// ===== Cas pending / rejected : fiche réduite =====

/**
 * En-tête + badges workflow + boutons d'approbation uniquement — mêmes
 * fonctions que le tableau (admin-app-approval.js). PAS de sections
 * techniques, PAS de mini-cockpit, PAS d'Ouvrir. Rendu dans
 * #appDetailReducedPane (le squelette reste en place, masqué).
 */
function renderAppDetailApprovalBlock(app, isPending, isRejected) {
    const notes = [];
    if (isRejected && app.rejection_reason) {
        notes.push('<div class="alert alert-danger py-2 small mb-2"><strong>Motif du rejet :</strong> '
            + escapeHtml(app.rejection_reason) + '</div>');
    }
    notes.push('<div class="text-muted small mb-2">Application hors du parc actif : validez le workflow '
        + 'd\'approbation ou supprimez-la. Les sections techniques sont masquées tant que l\'application '
        + 'n\'est pas approuvée.</div>');

    const buttons = ['<button class="btn btn-sm btn-success me-1" data-action="approveApp"'
        + ' data-arg1="' + escapeAttr(app.slug) + '" title="Approuver l\'application">'
        + '<i class="bi bi-check-lg me-1"></i>Approuver</button>'];
    if (isPending) {
        buttons.push('<button class="btn btn-sm btn-outline-danger me-1" data-app-name="' + escapeAttr(app.name) + '"'
            + ' data-action="showRejectAppModal" data-arg1="' + escapeAttr(app.slug) + '" data-arg2="$el"'
            + ' title="Rejeter l\'application"><i class="bi bi-x-lg me-1"></i>Rejeter</button>');
    }
    buttons.push('<button class="btn btn-sm btn-outline-secondary" data-action="deletePendingApp"'
        + ' data-arg1="' + escapeAttr(app.slug) + '" title="Supprimer l\'application">'
        + '<i class="bi bi-trash me-1"></i>Supprimer</button>');

    return '<div class="card border-0 shadow-sm mb-3"><div class="card-body py-3">'
        + notes.join('')
        + '<div>' + buttons.join('') + '</div>'
        + '</div></div>';
}
