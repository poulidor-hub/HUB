// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Hub Application — graphe des dépendances inter-apps (admin)
 *
 * Source : GET /api/apps/dependencies (admin) — déclarations depends.yaml
 * poussées au register par les apps (_push_deps_to_hub).
 * Rendu : SVG statique sans lib externe ni animation (perf/stabilité),
 * tooltip HTML, tableau compact en dessous. Mêmes conventions que
 * admin-apps.js : fonctions globales + data-action.
 *
 * Lisibilité (feat 3.89) :
 *  - ordre des nœuds par barycentre (minimise les croisements) au lieu du
 *    tri alphabétique ;
 *  - points d'ancrage des arêtes étalés le long de chaque nœud (les arcs
 *    ne partent plus tous du même point) ;
 *  - épaisseur/opacité des arêtes selon la fraîcheur (le frais ressort
 *    même quand l'essentiel est rouge) ;
 *  - bascule Graphe / Matrice (matrice d'adjacence : lignes sources ×
 *    colonnes cibles, cases colorées par fraîcheur, tooltip réutilisé).
 *
 * Fraîcheur honnête (spec 2026-12-19) : 4 états distincts traversant tous
 * les rendus (graphe, matrice, tableau, légende, tooltips) — « jamais
 * signalé » est un gris neutre, le rouge reste réservé au « périmé »
 * (> 30 j). Les timestamps naïfs (sans Z) sont parsés en UTC (biais ±2 h
 * corrigé) ; refetch systématique à l'ouverture de l'onglet.
 *
 * Recherche à badges « Trouvé dans » : filtre client de la liste du bas
 * (dataset complet en mémoire), badges cliquables d'exclusion par champ,
 * compteur X / Y, surlignage échappé AVANT marquage.
 */

// ===== État local =====

let depsData = null;        // [{source, target, note, declared_at, last_sync_at}]
let depsAppsIndex = {};     // slug -> application (registre)
let depsSelectedNode = null;
let depsListenersBound = false;
let depsViewMode = 'graph'; // 'graph' | 'matrix'
let depsSearchTerm = '';            // terme courant (trim) — survit à depsRefresh
let depsExcludedFields = new Set(); // champs « Trouvé dans » exclus par badge
let depsSearchTimer = null;         // debounce de la recherche (150 ms)
let depsPage = 1;                   // page courante du tableau (panneau droit)

const DEPS_TABLE_PAGE_SIZE = 10;    // lignes par page du tableau

const DEPS_FRESH_DAYS = 7;   // ≤ 7 j : fraîche (vert)
const DEPS_STALE_DAYS = 30;  // > 30 j : périmé (rouge)
const DEPS_NODE_W = 150;
const DEPS_NODE_H = 30;
const DEPS_ROW_H = 42;
const DEPS_COL_STEP = 250;
const DEPS_MARGIN = 28;
const DEPS_CORNER_R = 8;     // rayon des coudes des arêtes orthogonales

// ===== Chargement =====

async function loadDependenciesGraph(force = false) {
    const statusEl = document.getElementById('depsGraphStatus');
    if (!statusEl) return;
    if (depsData && !force) {
        renderDependenciesView();
        return;
    }
    statusEl.innerHTML = '<i class="bi bi-hourglass-split me-1"></i>Chargement des dépendances…';
    try {
        const [deps, apps] = await Promise.all([
            api.getAppDependencies(),
            api.getAllApps('false')
        ]);
        depsData = Array.isArray(deps?.dependencies) ? deps.dependencies : [];
        depsAppsIndex = {};
        (Array.isArray(apps) ? apps : (apps?.apps || [])).forEach(app => {
            depsAppsIndex[app.slug] = app;
        });
        depsSelectedNode = null;
        renderDependenciesView();
    } catch (error) {
        console.error('loadDependenciesGraph: Erreur:', error);
        statusEl.innerHTML = `<span class="text-danger"><i class="bi bi-exclamation-triangle me-1"></i>Erreur de chargement : ${escapeHtml(error.message || 'inconnue')}</span>`;
    }
}

function depsRefresh() {
    loadDependenciesGraph(true);
}

// ===== Temps réel : sse:deps_freshness_changed (Task 3 plan temps réel) =====
// Une arête vient d'être rafraîchie (sync-report ou push deps, broadcast) :
// si la vue est ouverte, refetch FORCÉ du graphe — last_sync_at a changé, le
// cache module ne suffit plus. Vue fermée : no-op, l'ouverture refetch déjà
// (loadAdminHubTool 'dependencies' → loadDependenciesGraph(true) — fallback
// Review Focus 1). Refetch ciblé du module, jamais de patch DOM manuel ; la
// donnée de l'event n'est pas lue.

function depsViewIsOpen() {
    const panel = document.getElementById('tabDependencies');
    return !!(panel && !panel.classList.contains('d-none'));
}

function onSSEDepsFreshnessChanged() {
    if (!depsViewIsOpen()) return;
    depsRefresh(); // = loadDependenciesGraph(true)
}

// hub-events.js est chargé avant admin-app-dependencies.js (cf. index.html).
// Garde d'existence : le module doit rester chargable seul (harnais Node).
if (typeof HubEvents !== 'undefined') {
    HubEvents.on('sse:deps_freshness_changed', onSSEDepsFreshnessChanged);
}

// ===== Helpers =====

function depsNodeStatus(slug) {
    const app = depsAppsIndex[slug];
    if (!app) return 'unknown';     // pas dans le registre
    if (!app.is_active) return 'inactive';
    return 'active';
}

function depsEdgeFreshness(dep) {
    if (!dep.last_sync_at) return 'never';
    const days = (Date.now() - depsParseUtc(dep.last_sync_at).getTime()) / 86400000;
    if (days <= DEPS_FRESH_DAYS) return 'fresh';
    if (days <= DEPS_STALE_DAYS) return 'stale';
    return 'expired';
}

const DEPS_EDGE_COLORS = {
    fresh: '#198754',
    stale: '#fd7e14',
    expired: '#dc3545',
    never: '#9aa0ab'
};

const DEPS_FRESH_LABELS = {
    fresh: 'Récent',
    stale: 'À resynchroniser',
    expired: 'Périmé',
    never: 'Jamais signalé'
};

const DEPS_FRESH_BADGE_CLS = {
    fresh: 'bg-success',
    stale: 'bg-warning text-dark',
    expired: 'bg-danger',
    never: 'bg-secondary'
};

const DEPS_STATUS_LABELS = {
    active: '<span class="badge bg-success">Active</span>',
    inactive: '<span class="badge bg-secondary">Inactive</span>',
    unknown: '<span class="badge bg-danger">Hors registre</span>'
};

/**
 * Parse un timestamp backend en Date : les timestamps naïfs (ni Z ni offset,
 * sérialisés tels quels par le backend UTC) sont interprétés en UTC — sans
 * cela le navigateur les lisait en heure locale (biais ±2 h sur la fraîcheur).
 */
function depsParseUtc(isoString) {
    if (typeof isoString !== 'string') return new Date(isoString);
    if (!/[zZ]$/.test(isoString) && !/[+-]\d{2}:\d{2}$/.test(isoString)) {
        return new Date(isoString + 'Z');
    }
    return new Date(isoString);
}

function depsFmtDate(iso) {
    if (!iso) return '—';
    const d = depsParseUtc(iso);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' })
        + ' ' + d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
}

function depsTruncate(text, max) {
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

// ===== Recherche à badges « Trouvé dans » (liste du bas) =====

// Ordre stable des champs fouillés (affichage des badges) + leurs libellés
// (mêmes intitulés que les colonnes du tableau).
const DEPS_SEARCH_FIELDS = ['app_source', 'depend_de', 'note', 'fraicheur', 'derniere_sync'];
const DEPS_FIELD_LABELS = {
    app_source: 'App source',
    depend_de: 'Dépend de',
    note: 'Note',
    fraicheur: 'Fraîcheur',
    derniere_sync: 'Dernière synchro'
};

/**
 * Champs dans lesquels le terme est trouvé pour cette dépendance :
 * app_source = slug + nom registre de la source ; depend_de = slug + nom +
 * catégorie registre du target ; note ; label de fraîcheur ; date humaine.
 * Matching lowercase simple (les accents sont cherchés tels quels, le parc
 * est en français) ; terme vide → aucun champ.
 */
function depsMatchFields(dep, term, appsIndex) {
    const q = String(term || '').trim().toLowerCase();
    if (!q) return [];
    const fields = [];
    const src = appsIndex[dep.source];
    if (`${dep.source} ${src?.name || ''}`.toLowerCase().includes(q)) fields.push('app_source');
    const tgt = appsIndex[dep.target];
    if (`${dep.target} ${tgt?.name || ''} ${tgt?.category || ''}`.toLowerCase().includes(q)) fields.push('depend_de');
    if (String(dep.note || '').toLowerCase().includes(q)) fields.push('note');
    if (DEPS_FRESH_LABELS[depsEdgeFreshness(dep)].toLowerCase().includes(q)) fields.push('fraicheur');
    if (depsFmtDate(dep.last_sync_at).toLowerCase().includes(q)) fields.push('derniere_sync');
    return fields;
}

/**
 * Lignes visibles pour le terme : toutes si terme vide ; sinon une ligne ne
 * reste que si AU MOINS UN champ non exclu la trouve (invariant multi-champs :
 * un champ exclu sur deux → la ligne reste ; tous exclus → elle part).
 */
function depsFilterRows(rows, term, excluded, appsIndex) {
    if (!String(term || '').trim()) return rows.slice();
    return rows.filter(dep => {
        const fields = depsMatchFields(dep, term, appsIndex);
        return fields.length > 0 && fields.some(f => !excluded.has(f));
    });
}

/**
 * Texte échappé avec <mark> sur les occurrences du terme (insensible casse).
 * Le texte ET le terme passent par escapeHtml AVANT le marquage : aucune
 * injection possible via la recherche. Terme vide → texte simplement échappé.
 */
/**
 * Découpage paginé pur : borne la page demandée à [1, pages] et rend la
 * tranche correspondante. pages = max(1, ceil(n/size)) — une liste vide
 * reste « page 1 / 1 ».
 */
function depsPaginate(rows, page, size) {
    const pages = Math.max(1, Math.ceil(rows.length / size));
    const p = Math.min(Math.max(1, page), pages);
    return { page: p, pages, slice: rows.slice((p - 1) * size, p * size) };
}

/**
 * Numéros de pages affichés : tout si ≤ 7 pages, sinon fenêtre centrée sur
 * la page courante avec ellipses (ex. 20 pages, page 10 → 1, …, 9, 10, 11, …, 20).
 */
function depsPageItems(page, pages) {
    if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
    const items = [1];
    const lo = Math.max(2, page - 1);
    const hi = Math.min(pages - 1, page + 1);
    if (lo > 2) items.push('…');
    for (let i = lo; i <= hi; i++) items.push(i);
    if (hi < pages - 1) items.push('…');
    items.push(pages);
    return items;
}

function depsHighlight(text, term) {    const safe = escapeHtml(text ?? '');
    const q = String(term || '').trim();
    if (!q) return safe;
    const needle = escapeHtml(q).toLowerCase();
    const lower = safe.toLowerCase();
    let out = '';
    let from = 0;
    while (true) {
        const at = lower.indexOf(needle, from);
        if (at === -1) {
            out += safe.slice(from);
            break;
        }
        out += safe.slice(from, at) + '<mark>' + safe.slice(at, at + needle.length) + '</mark>';
        from = at + needle.length;
    }
    return out;
}

// ===== Lisibilité : ordre barycentre + ancrages étalés =====

/**
 * Ordre des slugs par colonne minimisant les croisements d'arêtes :
 * heuristique du barycentre, balayages alternés bas→haut / haut→bas,
 * tiebreak alphabétique → déterministe (même donnée ⇒ même rendu).
 * Remplace le tri alphabétique, qui maximisait les croisements.
 */
function depsComputeOrderedColumns(columns) {
    const inMap = {}, outMap = {};
    depsData.forEach(dep => {
        if (dep.source === dep.target) return;
        (outMap[dep.source] ??= []).push(dep.target);
        (inMap[dep.target] ??= []).push(dep.source);
    });
    const order = columns.map(col => col.slugs.slice());
    const posOf = {};
    const reindex = () => order.forEach((arr, ci) => arr.forEach((slug, ri) => { posOf[slug] = { col: ci, row: ri }; }));
    reindex();
    const mean = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : Infinity;
    for (let sweep = 0; sweep < 8; sweep++) {
        for (let ci = 1; ci < order.length; ci++) {
            order[ci] = order[ci]
                .map(slug => [slug, mean((inMap[slug] || []).map(t => posOf[t].row))])
                .sort((a, b) => (a[1] - b[1]) || a[0].localeCompare(b[0]))
                .map(x => x[0]);
            reindex();
        }
        for (let ci = order.length - 2; ci >= 0; ci--) {
            order[ci] = order[ci]
                .map(slug => [slug, mean((outMap[slug] || []).map(t => posOf[t].row))])
                .sort((a, b) => (a[1] - b[1]) || a[0].localeCompare(b[0]))
                .map(x => x[0]);
            reindex();
        }
    }
    return order;
}

/**
 * Points d'ancrage des arêtes le long d'un côté d'un nœud : les k arêtes
 * sont réparties uniformément (triées par position de leur extrémité
 * opposée) au lieu de partir toutes du point médian — les faisceaux se
 * séparent dès la sortie du nœud.
 */
function depsSpreadAnchors(edgeIndexes, p) {
    const anchors = new Map();
    const k = edgeIndexes.length;
    if (!k) return anchors;
    if (k === 1) {
        anchors.set(edgeIndexes[0], p.y + DEPS_NODE_H / 2);
        return anchors;
    }
    const y0 = p.y + 4, y1 = p.y + DEPS_NODE_H - 4;
    const step = (y1 - y0) / (k - 1);
    edgeIndexes.forEach((idx, i) => anchors.set(idx, y0 + i * step));
    return anchors;
}

function depsComputeAnchors(pos) {
    const bySource = {}, byTarget = {};
    depsData.forEach((dep, i) => {
        if (dep.source === dep.target) return;
        (bySource[dep.source] ??= []).push(i);
        (byTarget[dep.target] ??= []).push(i);
    });
    const anchorOut = {}, anchorIn = {};
    Object.keys(pos).forEach(slug => {
        const outs = (bySource[slug] || []).slice()
            .sort((a, b) => pos[depsData[a].target].row - pos[depsData[b].target].row);
        const ins = (byTarget[slug] || []).slice()
            .sort((a, b) => pos[depsData[a].source].row - pos[depsData[b].source].row);
        anchorOut[slug] = depsSpreadAnchors(outs, pos[slug]);
        anchorIn[slug] = depsSpreadAnchors(ins, pos[slug]);
    });
    return { anchorOut, anchorIn };
}

// Épaisseur/opacité par fraîcheur : hiérarchie visuelle même quand tout
// était rouge. Le « jamais signalé » (gris neutre) s'estompe un peu, les
// états datés restent pleinement visibles.
const DEPS_EDGE_WEIGHTS = { fresh: 2.4, stale: 1.7, expired: 1.4, never: 1.1 };
const DEPS_EDGE_OPACITIES = { fresh: 0.9, stale: 0.9, expired: 0.9, never: 0.72 };

function depsEdgeWeight(fresh) {
    return DEPS_EDGE_WEIGHTS[fresh] ?? 1.1;
}

function depsEdgeOpacity(fresh, dimmed) {
    if (dimmed) return 0.15;
    return DEPS_EDGE_OPACITIES[fresh] ?? 0.9;
}

// Géométrie du graphe selon la largeur disponible (vue 70/30) : quand la
// colonne graphe offre plus de place que la géométrie naturelle, l'écart
// inter-couloirs absorbe l'excédent — pills à taille constante et viewBox
// rendu 1:1 (au lieu d'un zoom viewBox qui grossirait textes et pills).
// Fallback : availW <= 0 (panneau non mesurable, DOM captif des tests) ou
// place insuffisante, ou une seule colonne → géométrie historique.
function depsGraphGeometry(nCols, availW) {
    const gap = DEPS_COL_STEP - DEPS_NODE_W;
    const extraCols = Math.max(nCols - 1, 0);
    const natural = DEPS_MARGIN * 2 + nCols * DEPS_NODE_W + extraCols * gap;
    let colStep = DEPS_COL_STEP;
    if (availW > natural && nCols > 1) {
        colStep = DEPS_NODE_W + gap + (availW - natural) / extraCols;
    }
    const graphW = DEPS_MARGIN * 2 + nCols * DEPS_NODE_W + extraCols * (colStep - DEPS_NODE_W);
    return { colStep, graphW };
}

function depsEmptyAlertHtml() {
    return `
        <div class="alert alert-info mb-0">
            <i class="bi bi-info-circle me-2"></i>Aucune dépendance déclarée pour le moment.
            Les apps poussent leur <code>depends.yaml</code> au Hub à chaque register
            (le fichier doit être embarqué dans l'image — <code>COPY depends.yaml</code>).
        </div>`;
}

// ===== Bascule Graphe / Matrice =====

function depsSetViewMode(mode) {
    depsViewMode = mode === 'matrix' ? 'matrix' : 'graph';
    depsSyncViewToggle();
    depsRenderMainView();
}

function depsSyncViewToggle() {
    const graphBtn = document.getElementById('depsViewGraphBtn');
    const matrixBtn = document.getElementById('depsViewMatrixBtn');
    if (!graphBtn || !matrixBtn) return;
    const isGraph = depsViewMode === 'graph';
    graphBtn.classList.toggle('active', isGraph);
    matrixBtn.classList.toggle('active', !isGraph);
    graphBtn.setAttribute('aria-pressed', String(isGraph));
    matrixBtn.setAttribute('aria-pressed', String(!isGraph));
}

function depsBindViewToggle() {
    const graphBtn = document.getElementById('depsViewGraphBtn');
    const matrixBtn = document.getElementById('depsViewMatrixBtn');
    if (!graphBtn || !matrixBtn || graphBtn.dataset.depsBound) return;
    graphBtn.dataset.depsBound = '1';
    graphBtn.addEventListener('click', () => depsSetViewMode('graph'));
    matrixBtn.addEventListener('click', () => depsSetViewMode('matrix'));
}

function depsRenderMainView() {
    if (depsViewMode === 'matrix') renderDependenciesMatrix();
    else renderDependenciesGraph();
}

// ===== Rendu =====

function renderDependenciesView() {
    depsBindViewToggle();
    depsSyncViewToggle();
    depsRenderMainView();
    renderDependenciesTable();
    const statusEl = document.getElementById('depsGraphStatus');
    if (statusEl) {
        statusEl.innerHTML = `${depsData.length} dépendance${depsData.length > 1 ? 's' : ''} déclarée${depsData.length > 1 ? 's' : ''} — `
            + `<span style="color:${DEPS_EDGE_COLORS.fresh}">■</span> ${DEPS_FRESH_LABELS.fresh} ≤ ${DEPS_FRESH_DAYS} j`
            + ` · <span style="color:${DEPS_EDGE_COLORS.stale}">■</span> ${DEPS_FRESH_LABELS.stale} ${DEPS_FRESH_DAYS}–${DEPS_STALE_DAYS} j`
            + ` · <span style="color:${DEPS_EDGE_COLORS.expired}">■</span> ${DEPS_FRESH_LABELS.expired} > ${DEPS_STALE_DAYS} j`
            + ` · <span style="color:${DEPS_EDGE_COLORS.never}">■</span> ${DEPS_FRESH_LABELS.never}`;
    }
}

function renderDependenciesGraph() {
    const container = document.getElementById('depsGraphContainer');
    if (!container) return;

    if (!depsData.length) {
        container.innerHTML = depsEmptyAlertHtml();
        return;
    }

    // Nœuds et rôles
    const roles = {};   // slug -> {in:0, out:0}
    depsData.forEach(dep => {
        if (dep.source === dep.target) return;
        roles[dep.source] = roles[dep.source] || { in: 0, out: 0 };
        roles[dep.target] = roles[dep.target] || { in: 0, out: 0 };
        roles[dep.source].out++;
        roles[dep.target].in++;
    });

    const consumers = [], mixed = [], providers = [];
    Object.keys(roles).sort().forEach(slug => {
        const r = roles[slug];
        if (r.in > 0 && r.out > 0) mixed.push(slug);
        else if (r.out > 0) consumers.push(slug);
        else providers.push(slug);
    });

    const columns = [
        { title: 'Apps appelantes', slugs: consumers },
        { title: 'Apps mixtes', slugs: mixed },
        { title: 'Services appelés', slugs: providers }
    ].filter(col => col.slugs.length);

    // Réordonne chaque colonne (barycentre) pour minimiser les croisements
    depsComputeOrderedColumns(columns).forEach((slugs, ci) => { columns[ci].slugs = slugs; });

    const maxRows = Math.max(...columns.map(c => c.slugs.length), 1);
    const { colStep, graphW } = depsGraphGeometry(columns.length, container.clientWidth || 0);
    const graphH = DEPS_MARGIN * 2 + maxRows * DEPS_ROW_H;

    // Position des nœuds
    const pos = {};
    columns.forEach((col, ci) => {
        col.slugs.forEach((slug, ri) => {
            pos[slug] = {
                x: DEPS_MARGIN + ci * colStep,
                y: DEPS_MARGIN + DEPS_ROW_H * ri,
                col: ci
            };
        });
    });

    // Position de départ des colonnes pour les flèches (entrée/sortie de nœud)
    const colLeft = ci => DEPS_MARGIN + ci * colStep;

    // Ancrages étalés : chaque arête a son propre point d'entrée/sortie
    const { anchorOut, anchorIn } = depsComputeAnchors(pos);

    // (a) Couloirs de colonnes : une bande verticale par colonne, fills
    // alternés — structure « schéma d'archi » sans lib externe.
    let lanesSvg = '';
    columns.forEach((col, ci) => {
        lanesSvg += `
            <rect class="deps-lane" x="${colLeft(ci) - 10}" y="8" width="${DEPS_NODE_W + 20}" height="${graphH}"
                  rx="10" fill="${ci % 2 === 0 ? '#f6f8fa' : '#fbfcfe'}"/>`;
    });

    // (c) Arêtes orthogonales : M…H → quart de coude (Q) → V → quart (Q) →
    // H — remplace la Bézier (lisibilité schéma d'archi). Couleurs,
    // épaisseurs, opacités, dasharray hors registre et tooltips inchangés.
    let edgesSvg = '';
    depsData.forEach((dep, i) => {
        if (dep.source === dep.target) return;
        const from = pos[dep.source], to = pos[dep.target];
        if (!from || !to) return;
        const fresh = depsEdgeFreshness(dep);
        const color = DEPS_EDGE_COLORS[fresh];
        const unknown = depsNodeStatus(dep.target) === 'unknown';
        const dimmed = depsSelectedNode && dep.source !== depsSelectedNode && dep.target !== depsSelectedNode;
        const sx = colLeft(from.col) + DEPS_NODE_W, sy = anchorOut[dep.source].get(i);
        const tx = colLeft(to.col), ty = anchorIn[dep.target].get(i);
        const mx = (sx + tx) / 2;
        // Rayon borné à la moitié de chaque segment pour ne jamais dépasser
        // le coude (arêtes quasi alignées) ; dirX/dirY selon la position
        // relative des extrémités.
        const r = Math.min(DEPS_CORNER_R, Math.abs(tx - mx), Math.abs(ty - sy) / 2);
        const dirX = tx >= sx ? 1 : -1;
        const dirY = ty >= sy ? 1 : -1;
        const d = `M ${sx} ${sy} H ${mx - dirX * r}`
            + ` Q ${mx} ${sy} ${mx} ${sy + dirY * r}`
            + ` V ${ty - dirY * r}`
            + ` Q ${mx} ${ty} ${mx + dirX * r} ${ty}`
            + ` H ${tx}`;
        edgesSvg += `
            <path d="${d}"
                  fill="none" stroke="${color}" stroke-width="${dimmed ? 1 : depsEdgeWeight(fresh)}"
                  opacity="${depsEdgeOpacity(fresh, dimmed)}" ${unknown ? 'stroke-dasharray="6 4"' : ''}
                  marker-end="url(#depsArrow)" data-deps-edge="${i}" style="cursor:help"/>`;
    });

    // (e) Nœuds pills : halo + pastille de statut, plus de barre latérale.
    let nodesSvg = '';
    Object.keys(pos).forEach(slug => {
        const p = pos[slug];
        const status = depsNodeStatus(slug);
        const app = depsAppsIndex[slug];
        const statusColor = status === 'active' ? '#198754' : status === 'inactive' ? '#6c757d' : '#dc3545';
        const selected = depsSelectedNode === slug;
        const dimmed = depsSelectedNode && !selected &&
            !depsData.some(d => (d.source === depsSelectedNode && d.target === slug) || (d.target === depsSelectedNode && d.source === slug));
        const title = app?.name ? escapeHtml(app.name) : 'Hors registre';
        const cy = p.y + DEPS_NODE_H / 2;
        nodesSvg += `
            <g data-deps-node="${escapeHtml(slug)}" style="cursor:pointer" opacity="${dimmed ? 0.3 : 1}">
                <rect x="${p.x}" y="${p.y}" width="${DEPS_NODE_W}" height="${DEPS_NODE_H}" rx="11"
                      fill="#ffffff" stroke="${selected ? '#0d6efd' : '#d5d9df'}" stroke-width="${selected ? 2 : 1}"/>
                <circle cx="${p.x + 16}" cy="${cy}" r="7.5" fill="${statusColor}" opacity="0.22"/>
                <circle cx="${p.x + 16}" cy="${cy}" r="4" fill="${statusColor}"/>
                <text x="${p.x + 26}" y="${cy + 4}"
                      font-size="12" font-family="system-ui, sans-serif" fill="#212529">${escapeHtml(depsTruncate(slug, 18))}<title>${escapeHtml(slug)} — ${title}</title></text>
            </g>`;
    });

    // (b) En-têtes : uppercase + compteur de nœuds, centrés sur le couloir,
    // en tête de bande.
    let headersSvg = '';
    columns.forEach((col, ci) => {
        headersSvg += `
            <text x="${colLeft(ci) + DEPS_NODE_W / 2}" y="${DEPS_MARGIN - 8}" text-anchor="middle"
                  letter-spacing="1.5" font-size="9" font-weight="600" fill="#8b949e"
                  font-family="system-ui, sans-serif">${escapeHtml(col.title.toUpperCase())} ·${col.slugs.length}</text>`;
    });

    container.innerHTML = `
        <svg viewBox="0 0 ${graphW} ${graphH}" style="width:100%;height:auto;min-height:${Math.min(graphH, 420)}px;display:block">
            <defs>
                <marker id="depsArrow" viewBox="0 0 10 10" refX="8" refY="5"
                        markerWidth="6" markerHeight="5" orient="auto-start-reverse">
                    <path d="M 0 0 L 10 5 L 0 10 z" fill="#6c757d"/>
                </marker>
            </defs>
            ${lanesSvg}
            ${headersSvg}
            ${edgesSvg}
            ${nodesSvg}
        </svg>`;

    depsBindGraphEvents(container);
}

/**
 * Vue matrice d'adjacence : lignes = apps sources, colonnes = cibles,
 * case colorée selon la fraîcheur. Réutilise depsTooltip via
 * data-deps-edge (le listener du wrapper fait le reste) — zéro croissement
 * par construction, lecture « santé globale ».
 */
function renderDependenciesMatrix() {
    const container = document.getElementById('depsGraphContainer');
    if (!container) return;

    if (!depsData.length) {
        container.innerHTML = depsEmptyAlertHtml();
        return;
    }

    const indexOfDep = new Map(depsData.map((dep, i) => [dep, i]));
    const map = new Map(depsData.map(dep => [dep.source + '|' + dep.target, dep]));
    const sources = [...new Set(depsData.filter(d => d.source !== d.target).map(d => d.source))].sort();
    const targets = [...new Set(depsData.filter(d => d.source !== d.target).map(d => d.target))].sort();

    const headCells = targets.map(t => `
        <th class="px-0" title="${escapeHtml(t)}">
            <div style="writing-mode:vertical-rl;transform:rotate(180deg);font-size:.6rem;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#495057;height:96px;white-space:nowrap;margin:0 auto">${escapeHtml(t)}</div>
        </th>`).join('');

    const bodyRows = sources.map(src => {
        const cells = targets.map(tgt => {
            const dep = map.get(src + '|' + tgt);
            if (!dep) {
                return `<td class="px-1 py-1"><div style="width:15px;height:15px;border-radius:3px;background:#e9ecef"></div></td>`;
            }
            const fresh = depsEdgeFreshness(dep);
            const unknown = depsNodeStatus(dep.target) === 'unknown';
            const label = DEPS_FRESH_LABELS[fresh];
            const tip = `${escapeHtml(src)} → ${escapeHtml(tgt)} — ${label}`
                + (unknown ? ' · cible hors registre' : '')
                + (dep.note ? ' · ' + escapeHtml(dep.note) : '');
            return `<td class="px-1 py-1"><div data-deps-edge="${indexOfDep.get(dep)}" title="${tip}" style="width:15px;height:15px;border-radius:3px;background:${DEPS_EDGE_COLORS[fresh]};${unknown ? 'outline:1.5px dashed #dc3545;outline-offset:1px;' : ''}cursor:help"></div></td>`;
        }).join('');
        return `<tr><td class="pe-2 text-end" style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.7rem;white-space:nowrap">${escapeHtml(src)}</td>${cells}</tr>`;
    }).join('');

    container.innerHTML = `
        <div style="overflow-x:auto">
            <table class="table table-sm mb-0" style="border-collapse:collapse">
                <thead>
                    <tr><th class="pe-2 text-end" style="font-size:.6rem;color:#6c757d;vertical-align:bottom">src ↓ · cible →</th>${headCells}</tr>
                </thead>
                <tbody>${bodyRows}</tbody>
            </table>
        </div>`;
}

function renderDependenciesTable() {
    const el = document.getElementById('depsTable');
    if (!el) return;
    depsBindTableEvents();
    if (!depsData.length) {
        el.innerHTML = '';
        depsRenderBadgesBar(0, 0);
        return;
    }
    const rows = [...depsData].sort((a, b) => (a.source + a.target).localeCompare(b.source + b.target));
    const visibleRows = depsFilterRows(rows, depsSearchTerm, depsExcludedFields, depsAppsIndex);
    depsRenderBadgesBar(visibleRows.length, rows.length);
    if (!visibleRows.length) {
        el.innerHTML = `
            <div class="alert alert-info mb-0">
                <i class="bi bi-search me-2"></i>Aucune dépendance ne correspond à « ${escapeHtml(depsSearchTerm)} ».
            </div>`;
        return;
    }
    // Pagination : borne depsPage au nombre de pages (le terme/exclusions
    // changent AVANT le render → reset géré par les handlers de filtres).
    const { page, pages, slice } = depsPaginate(visibleRows, depsPage, DEPS_TABLE_PAGE_SIZE);
    depsPage = page;
    const rowsHtml = slice.map(dep => {
        const fresh = depsEdgeFreshness(dep);
        const badge = DEPS_FRESH_BADGE_CLS[fresh];
        const label = DEPS_FRESH_LABELS[fresh];
        const targetStatus = DEPS_STATUS_LABELS[depsNodeStatus(dep.target)];
        // Champs actifs de CETTE ligne : on ne surligne que si le champ a
        // contribué au match et n'est pas exclu (sinon marquage trompeur).
        const active = new Set(depsMatchFields(dep, depsSearchTerm, depsAppsIndex).filter(f => !depsExcludedFields.has(f)));
        const srcHtml = active.has('app_source') ? depsHighlight(dep.source, depsSearchTerm) : escapeHtml(dep.source);
        const tgtHtml = active.has('depend_de') ? depsHighlight(dep.target, depsSearchTerm) : escapeHtml(dep.target);
        const note = dep.note
            ? (active.has('note') ? depsHighlight(dep.note, depsSearchTerm) : escapeHtml(dep.note))
            : '<span class="text-muted">—</span>';
        return `
            <tr data-deps-row="${escapeHtml(dep.source)}|${escapeHtml(dep.target)}" style="cursor:pointer">
                <td><code>${srcHtml}</code></td>
                <td><i class="bi bi-arrow-right text-muted mx-1"></i><code>${tgtHtml}</code> ${targetStatus}</td>
                <td><span class="badge ${badge}">${label}</span></td>
                <td class="small text-muted">${depsFmtDate(dep.last_sync_at)}</td>
                <td class="small">${note}</td>
            </tr>`;
    }).join('');

    // Footer pagination (seulement si plus d'une page) : label + ‹ fenêtre ›.
    let pagerHtml = '';
    if (pages > 1) {
        const items = depsPageItems(page, pages).map(it => it === '…'
            ? '<li class="page-item disabled"><span class="page-link">…</span></li>'
            : `<li class="page-item ${it === page ? 'active' : ''}"><a class="page-link" href="#" data-deps-page="${it}">${it}</a></li>`).join('');
        pagerHtml = `
        <nav class="d-flex justify-content-between align-items-center mt-2" aria-label="Pagination des dépendances">
            <span class="small text-muted">page ${page} / ${pages}</span>
            <ul class="pagination pagination-sm mb-0">
                <li class="page-item ${page <= 1 ? 'disabled' : ''}"><a class="page-link" href="#" data-deps-page="${page - 1}" aria-label="Page précédente">‹</a></li>
                ${items}
                <li class="page-item ${page >= pages ? 'disabled' : ''}"><a class="page-link" href="#" data-deps-page="${page + 1}" aria-label="Page suivante">›</a></li>
            </ul>
        </nav>`;
    }

    el.innerHTML = `
        <div class="table-responsive">
            <table class="table table-hover align-middle mb-0">
                <thead>
                    <tr><th>App source</th><th>Dépend de</th><th>Fraîcheur</th><th>Dernière synchro</th><th>Note</th></tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
            </table>
        </div>${pagerHtml}`;
}

/** Navigation paginée (délégation data-deps-page) : borne puis re-render. */
function depsGoToPage(p) {
    depsPage = parseInt(p, 10) || 1;
    renderDependenciesTable();
}

/**
 * Barre « Trouvé dans » : union des champs de match sur TOUTES les lignes
 * trouvées par le terme (avant exclusion — un champ reste proposé tant
 * qu'il trouve quelque chose), badge barré si exclu, « Tout réactiver »,
 * compteur X / Y (X = lignes affichées, Y = total). Masquée sans terme.
 */
function depsRenderBadgesBar(visibleCount, totalCount) {
    const bar = document.getElementById('depsBadgesBar');
    if (!bar) return;
    if (!depsSearchTerm) {
        bar.innerHTML = '';
        bar.classList.add('d-none');
        return;
    }
    const matchedFields = new Set();
    depsData.forEach(dep => depsMatchFields(dep, depsSearchTerm, depsAppsIndex).forEach(f => matchedFields.add(f)));
    const badgesHtml = DEPS_SEARCH_FIELDS.filter(f => matchedFields.has(f)).map(f => {
        const off = depsExcludedFields.has(f);
        return `<button type="button" class="badge rounded-pill text-bg-light border"
                    style="cursor:pointer;${off ? 'text-decoration:line-through;opacity:.6' : ''}"
                    data-action="depsToggleBadge" data-args="${f}"
                    title="${off ? 'Réactiver' : 'Exclure'} les résultats trouvés dans ce champ">${DEPS_FIELD_LABELS[f]} ✕</button>`;
    }).join(' ');
    const clearHtml = depsExcludedFields.size
        ? `<button type="button" class="btn btn-link btn-sm p-0 text-decoration-underline" data-action="depsClearBadges">Tout réactiver</button>`
        : '';
    const excludedNote = depsExcludedFields.size
        ? ` · ${[...depsExcludedFields].map(f => DEPS_FIELD_LABELS[f]).join(', ')} exclu${depsExcludedFields.size > 1 ? 's' : ''}`
        : '';
    bar.innerHTML = `
        <div class="d-flex align-items-center flex-wrap gap-2 border rounded-2 p-2 mb-2 bg-light">
            <span class="text-muted text-uppercase" style="font-size:.65rem;letter-spacing:.4px">Trouvé dans :</span>
            ${badgesHtml}
            ${clearHtml}
            <span class="ms-auto small text-muted">${visibleCount} / ${totalCount} dépendances${excludedNote}</span>
        </div>`;
    bar.classList.remove('d-none');
}

// ===== Interactions (délégation, pas de timer) =====

function depsBindGraphEvents(container) {
    const wrapper = document.getElementById('depsGraphWrapper');
    if (!wrapper) return;

    if (!depsListenersBound) {
        depsListenersBound = true;

        // Tooltip sur les arêtes et nœuds
        wrapper.addEventListener('mousemove', (e) => {
            const tip = document.getElementById('depsTooltip');
            if (!tip) return;
            const edgeEl = e.target.closest('[data-deps-edge]');
            const nodeEl = e.target.closest('[data-deps-node]');
            let html = '';
            if (edgeEl) {
                const dep = depsData[parseInt(edgeEl.getAttribute('data-deps-edge'), 10)];
                if (dep) {
                    const fresh = depsEdgeFreshness(dep);
                    const srcApp = depsAppsIndex[dep.source];
                    const tgtApp = depsAppsIndex[dep.target];
                    html = `<strong>${escapeHtml(dep.source)}</strong> → <strong>${escapeHtml(dep.target)}</strong><br>
                            ${srcApp?.name ? escapeHtml(srcApp.name) + '<br>' : ''}${tgtApp?.name ? escapeHtml(tgtApp.name) + '<br>' : ''}
                            <span style="color:${DEPS_EDGE_COLORS[fresh]}">●</span> ${DEPS_FRESH_LABELS[fresh]}<br>
                            <span class="opacity-75">Dernière synchro : ${depsFmtDate(dep.last_sync_at)}</span><br>
                            <span class="opacity-75">Déclarée : ${depsFmtDate(dep.declared_at)}</span>
                            ${dep.note ? '<hr class="my-1"><span>' + escapeHtml(dep.note) + '</span>' : ''}`;
                }
            } else if (nodeEl) {
                const slug = nodeEl.getAttribute('data-deps-node');
                const app = depsAppsIndex[slug];
                const usedBy = depsData.filter(d => d.target === slug).length;
                const uses = depsData.filter(d => d.source === slug).length;
                html = `<strong>${escapeHtml(slug)}</strong>${app?.name ? ' — ' + escapeHtml(app.name) : ''}<br>
                        ${DEPS_STATUS_LABELS[depsNodeStatus(slug)]}<br>
                        <span class="opacity-75">Appelée par ${usedBy} app${usedBy > 1 ? 's' : ''} · appelle ${uses} service${uses > 1 ? 's' : ''}</span>`;
            }
            if (html) {
                tip.innerHTML = html;
                tip.classList.remove('d-none');
                const rect = wrapper.getBoundingClientRect();
                let x = e.clientX - rect.left + 14;
                let y = e.clientY - rect.top + 14;
                const tw = tip.offsetWidth, th = tip.offsetHeight;
                if (x + tw > rect.width) x = e.clientX - rect.left - tw - 10;
                if (y + th > rect.height) y = e.clientY - rect.top - th - 10;
                tip.style.left = x + 'px';
                tip.style.top = y + 'px';
            } else {
                tip.classList.add('d-none');
            }
        });
        wrapper.addEventListener('mouseleave', () => {
            document.getElementById('depsTooltip')?.classList.add('d-none');
        });

        // Sélection d'un nœud → mise en avant de ses liens
        container.addEventListener('click', (e) => {
            const nodeEl = e.target.closest('[data-deps-node]');
            if (!nodeEl) return;
            const slug = nodeEl.getAttribute('data-deps-node');
            depsSelectedNode = depsSelectedNode === slug ? null : slug;
            depsRenderMainView();
        });
    }
}

// Sélection depuis le tableau → même mise en avant dans le graphe
function depsBindTableEvents() {
    const el = document.getElementById('depsTable');
    if (!el || el.dataset.depsBound) return;
    el.dataset.depsBound = '1';
    el.addEventListener('click', (e) => {
        const pgLink = e.target.closest('[data-deps-page]');
        if (pgLink) {
            e.preventDefault();
            depsGoToPage(pgLink.getAttribute('data-deps-page'));
            return;
        }
        const row = e.target.closest('[data-deps-row]');
        if (!row) return;
        const [sourceSlug] = row.getAttribute('data-deps-row').split('|');
        depsSelectedNode = depsSelectedNode === sourceSlug ? null : sourceSlug;
        depsRenderMainView();
    });
}

// ===== Interactions recherche (délégation data-action) =====

/**
 * Input de recherche : debounce 150 ms puis re-render de la liste. Un terme
 * NOUVEAU remet à zéro les exclusions (les badges d'un terme ne disent rien
 * du suivant) ; le terme et les exclusions survivent à depsRefresh (état
 * module, l'input #depsSearchInput n'est jamais re-rendu par le JS).
 */
function depsSearchInput(event) {
    const value = String(event?.target?.value ?? '').trim();
    clearTimeout(depsSearchTimer);
    depsSearchTimer = setTimeout(() => {
        if (value !== depsSearchTerm) {
            depsSearchTerm = value;
            depsExcludedFields = new Set();
            depsPage = 1; // nouveau terme → nouvelle liste → page 1
        }
        renderDependenciesTable();
    }, 150);
}

/** Clic sur un badge « Trouvé dans » : exclusion / ré-inclusion du champ. */
function depsToggleBadge(field) {
    if (!DEPS_FIELD_LABELS[field]) return;
    if (depsExcludedFields.has(field)) depsExcludedFields.delete(field);
    else depsExcludedFields.add(field);
    depsPage = 1; // la liste filtrée change → page 1
    renderDependenciesTable();
}

/** « Tout réactiver » : plus aucune exclusion. */
function depsClearBadges() {
    if (!depsExcludedFields.size) return;
    depsExcludedFields = new Set();
    depsPage = 1; // la liste filtrée change → page 1
    renderDependenciesTable();
}

// Expose pour data-action / init.js
window.depsRefresh = depsRefresh;
window.loadDependenciesGraph = loadDependenciesGraph;
window.depsSearchInput = depsSearchInput;
window.depsToggleBadge = depsToggleBadge;
window.depsClearBadges = depsClearBadges;
