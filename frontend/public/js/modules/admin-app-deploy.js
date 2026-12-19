// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Hub Application — suivi des jobs du moteur de mise à jour (livraison 3,
 * tâche 12).
 *
 * Le Hub est le seul interlocuteur : soumission (POST /api/admin/updates/
 * apps/{slug}[/install]) puis suivi par le MIROIR (listUpdateJobs), jamais
 * le démon hôte. Règle front : plan puis confirmation — un job en
 * `awaiting_approval` ouvre la modale de plan (planRows + champs pour les
 * clés `missing_required`, boutons Approuver / Annuler, bouton « Fermer »
 * pour une simple consultation — jamais de cul-de-sac) ;
 * `blocked_host_step` affiche le remède + « Recontrôler » ; `interrupted`
 * propose « Reprendre » ; verdict → toast. Journal `<pre>` alimenté par
 * updateJobLog.
 *
 * Un seul suivi à la fois (_jobWatch) : le temps réel vient de l'event
 * SSE `update_job_changed` (Task 5 — l'event déclenche la logique de tick,
 * toutes les gardes s'appliquent à l'identique), le `setInterval` n'est
 * plus qu'un SECOURS 15 s tant que le watch existe. SUSPENDU quand l'onglet
 * est caché (pollShouldRun — l'état courant du job est passé au modèle :
 * attente d'approbation et étape hôte lèvent le plafond de 2 h). Fermer
 * la modale n'interrompt rien — un toast annonce le verdict.
 * watchJob(view, {silent:true}) suit SANS afficher la modale (le centre
 * de mises à jour ré-ouvre à la demande, isWatchActive()). Un 403
 * (session refusée) arrête le suivi proprement, sans toast ici (celui
 * d'api.js suffit).
 */

// Secours du suivi : le temps réel arrive par l'event SSE
// update_job_changed (HubEvents.on ci-dessous) — le timer ne sert qu'en
// cas d'event manqué (reconnexion SSE) : 15 s, armé seulement tant que
// _jobWatch existe (watchJob le crée, _endWatch l'arrête — jamais de
// timer sans watch).
const JOB_POLL_MS = 15000;

let _jobWatch = null; // { jobId, slug, startedAt, timer, lastState, lastStep, logStep, planOpened, onChange, onFinish, resolve, lastJob, lastRenderKey }

function _badgeHtml(badge) {
    return '<span class="badge ' + badge.cls + '">' + escapeHtml(badge.label) + '</span>';
}

// ── Modale de suivi ─────────────────────────────────────────────────────────

function _ensureJobModal() {
    let modalEl = document.getElementById('updateJobModal');
    if (!modalEl) {
        modalEl = document.createElement('div');
        modalEl.className = 'modal fade';
        modalEl.id = 'updateJobModal';
        modalEl.tabIndex = -1;
        modalEl.innerHTML = `
            <div class="modal-dialog modal-lg modal-dialog-scrollable">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title" id="jobWatchTitle"></h5>
                        <button type="button" class="btn-close" data-bs-dismiss="modal"></button>
                    </div>
                    <div class="modal-body">
                        <div class="d-flex align-items-center mb-2" id="jobWatchStatus"></div>
                        <div id="jobWatchActions"></div>
                        <pre id="jobWatchLog" class="bg-light border rounded p-2 font-monospace mb-0"
                             style="max-height:220px;overflow:auto;font-size:.75rem"></pre>
                    </div>
                    <div class="modal-footer">
                        <span class="small text-muted me-auto">Le suivi continue si vous fermez — un toast vous préviendra.</span>
                        <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Fermer</button>
                    </div>
                </div>
            </div>`;
        document.body.appendChild(modalEl);
        // PAS de stop du polling à la fermeture : le suivi continue en fond.
        // Réouverture (shown.bs.modal) : rendu FORCÉ à la dernière vue
        // connue du job (w.lastJob — maintenue même quand la modale est
        // cachée), clé de rendu remise à null pour que la zone d'actions
        // suive aussi un état/étape changés pendant la fermeture
        // (Review Focus 5 : ré-ouverture à jour depuis le centre).
        modalEl.addEventListener('shown.bs.modal', () => {
            const w = _jobWatch;
            if (w && w.lastJob) {
                w.lastRenderKey = null;
                _renderJobModal(w.lastJob);
            }
        });
    }
    return modalEl;
}

function _renderJobModal(job) {
    const modalEl = _ensureJobModal();
    const w = _jobWatch;
    // Clé de rendu : état + étape. La zone d'actions n'est réécrite QUE
    // si la clé change (boutons et listeners survivent aux ticks
    // identiques — plus de perte de disabled/focus au tick (poll/event).
    const key = job.state + '|' + (job.step || '');
    // Modale CACHÉE : ZÉRO écriture DOM (Review Focus 4 — la saisie dans
    // les Réglages de la fiche n'est jamais perturbée par le suivi en fond).
    // La vue est seulement gardée : la réouverture (shown.bs.modal)
    // forcera un rendu à jour avec w.lastJob.
    if (!modalEl.classList.contains('show')) {
        w.lastJob = job;
        return;
    }
    w.lastJob = job;
    modalEl.querySelector('#jobWatchTitle').textContent =
        (job.mode === 'install' ? 'Installation de ' : 'Mise à jour de ') + (job.subject || '');
    const step = stepLabel(job.step);
    modalEl.querySelector('#jobWatchStatus').innerHTML =
        _badgeHtml({ label: job.stateLabel, cls: job.stateClass })
        + (step ? '<span class="text-muted small">' + escapeHtml(step) + '</span>' : '');

    // Actions contextuelles : remède d'étape hôte, reprise d'interruption.
    // Réécrites seulement si la clé de rendu a changé depuis le dernier
    // rendu VISIBLE (sinon on garde les boutons existants et leurs
    // listeners — disabled et focus intacts pendant le poll).
    if (key === w.lastRenderKey) return;
    let actions = '';
    if (job.state === 'blocked_host_step') {
        actions = '<div class="alert alert-warning mb-2">'
            + '<strong>Étape hôte à faire sur la machine :</strong> '
            + escapeHtml(job.remedy || 'sudo ./install.sh')
            + ' — puis recontrôlez.</div>'
            + '<button type="button" class="btn btn-warning mb-2" id="jobRecheckBtn">Recontrôler</button>';
    } else if (job.state === 'interrupted') {
        actions = '<div class="alert alert-warning mb-2">Job interrompu (redémarrage du Hub ?) — reprenez-le.</div>'
            + '<button type="button" class="btn btn-warning mb-2" id="jobResumeBtn">Reprendre</button>';
    }
    const box = modalEl.querySelector('#jobWatchActions');
    box.innerHTML = actions;
    w.lastRenderKey = key;
    const recheckBtn = box.querySelector('#jobRecheckBtn');
    if (recheckBtn) {
        recheckBtn.addEventListener('click', async () => {
            recheckBtn.disabled = true;
            try {
                await api.recheckUpdateJob(job.id);
                showToast('Mise à jour', 'Recontrôle lancé — le moteur poursuit.', 'info');
            } catch (e) {
                recheckBtn.disabled = false;
                showToast('Mise à jour', e.message, 'danger');
            }
        });
    }
    const resumeBtn = box.querySelector('#jobResumeBtn');
    if (resumeBtn) {
        resumeBtn.addEventListener('click', async () => {
            resumeBtn.disabled = true;
            try {
                await api.resumeUpdateJob(job.id);
                showToast('Mise à jour', 'Reprise lancée — le moteur poursuit.', 'info');
            } catch (e) {
                resumeBtn.disabled = false;
                showToast('Mise à jour', e.message, 'danger');
            }
        });
    }
}

// ── Modale de plan (awaiting_approval — plan puis confirmation) ─────────────

function _ensurePlanModal() {
    let modalEl = document.getElementById('updatePlanModal');
    if (!modalEl) {
        modalEl = document.createElement('div');
        modalEl.className = 'modal fade';
        modalEl.id = 'updatePlanModal';
        modalEl.tabIndex = -1;
        // Décision explicite OU consultation fermable : pas de croix, pas
        // d'Échap, pas de clic extérieur — la sortie passe par le bouton
        // « Fermer » en tête de footer (consultation seule : la modale est
        // ré-ouvrable tant que le job attend) ou par Approuver / Annuler
        // le job (décision — jamais de cul-de-sac sur un job décidé, cf.
        // _planActionFailure). La config est posée EN DUR à l'instanciation
        // (au-dessous) ET en attributs : elle ne dépend ni du DOM ni d'une
        // instanciation antérieure.
        modalEl.innerHTML = `
            <div class="modal-dialog modal-lg modal-dialog-scrollable">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title"><i class="bi bi-clipboard-check me-2"></i>Plan proposé par le moteur</h5>
                    </div>
                    <div class="modal-body">
                        <p class="mb-2">Aucune action n'est menée avant votre confirmation. Vérifiez le plan ci-dessous.</p>
                        <div id="updatePlanRows"></div>
                        <div id="updatePlanInputs"></div>
                    </div>
                    <div class="modal-footer">
                        <button type="button" class="btn btn-secondary" data-bs-dismiss="modal" id="updatePlanClose">Fermer</button>
                        <button type="button" class="btn btn-outline-danger" id="updatePlanCancel">Annuler le job</button>
                        <button type="button" class="btn btn-primary" id="updatePlanApprove">Approuver</button>
                    </div>
                </div>
            </div>`;
        document.body.appendChild(modalEl);
    }
    return modalEl;
}

function _showPlanModal(job) {
    const modalEl = _ensurePlanModal();
    const rows = planRows(job.plan);
    modalEl.querySelector('#updatePlanRows').innerHTML = rows.length
        ? '<table class="table table-sm mb-2"><tbody>' + rows.map(r =>
            '<tr><td class="text-muted" style="width:38%">' + escapeHtml(r.label)
            + '</td><td>' + escapeHtml(r.value) + '</td></tr>').join('')
            + '</tbody></table>'
        : '<p class="text-muted">Le moteur n\'expose pas de détail de plan pour ce job.</p>';

    // Un champ de saisie pour chaque clé .env à compléter (missing_required) :
    // les valeurs voyagent dans approve {values} — non secrètes (le moteur
    // refuse tout secret dans la demande). Les clés passent en contexte
    // d'ATTRIBUT (for=, id=, data-plan-key=) : escapeAttr (convention
    // utils.js — escapeHtml ne neutralise pas les guillemets).
    const missing = rows.filter(r => r.label === '.env à compléter').map(r => r.value);
    const inputsBox = modalEl.querySelector('#updatePlanInputs');
    inputsBox.innerHTML = missing.length
        ? '<div class="border rounded p-2 mb-2"><div class="fw-bold small mb-2">Clés .env à compléter :</div>'
            + missing.map(k => '<label class="form-label small mb-0" for="planInput_' + escapeAttr(k) + '">'
                + escapeHtml(k) + '</label>'
                + '<input class="form-control form-control-sm mb-2" type="text" id="planInput_'
                + escapeAttr(k) + '" data-plan-key="' + escapeAttr(k) + '">').join('')
            + '</div>'
        : '';

    const approveBtn = modalEl.querySelector('#updatePlanApprove');
    const cancelBtn = modalEl.querySelector('#updatePlanCancel');

    approveBtn.onclick = async () => {
        const values = {};
        inputsBox.querySelectorAll('input[data-plan-key]').forEach(inp => {
            if (inp.value.trim()) values[inp.getAttribute('data-plan-key')] = inp.value.trim();
        });
        approveBtn.disabled = true;
        try {
            await api.approveUpdateJob(job.id, values);
            bootstrap.Modal.getOrCreateInstance(modalEl).hide();
            showToast('Mise à jour', 'Plan approuvé — le moteur poursuit le job.', 'success');
            // Décision prise : la carte « Plan en attente » du centre sort
            // immédiatement (Review Focus 1), même centre fermé — no-op
            // sûr si le DOM du centre est absent.
            if (typeof refreshCenterPending === 'function') refreshCenterPending();
        } catch (e) {
            approveBtn.disabled = false;
            // 409 + job déjà décidé : _planActionFailure ferme la modale
            // elle-même (jamais de cul-de-sac) ; sinon erreur transitoire →
            // toast d'échec, modale ouverte (comportement historique).
            if (!(await _planActionFailure(job, e))) {
                showToast('Mise à jour', e.message, 'danger');
            }
        }
    };
    cancelBtn.onclick = async () => {
        cancelBtn.disabled = true;
        try {
            await api.cancelUpdateJob(job.id);
            bootstrap.Modal.getOrCreateInstance(modalEl).hide();
            showToast('Mise à jour', 'Annulation demandée — le moteur arrête le job.', 'info');
            // Même refresh que l'approbation : le plan refusé sort de la
            // carte du centre dès la décision (Review Focus 1).
            if (typeof refreshCenterPending === 'function') refreshCenterPending();
        } catch (e) {
            cancelBtn.disabled = false;
            // Même sortie de cul-de-sac que l'approbation (cf. ci-dessus).
            if (!(await _planActionFailure(job, e))) {
                showToast('Mise à jour', e.message, 'danger');
            }
        }
    };
    // Instanciation explicite : pas d'Échap, pas de clic extérieur — la
    // sortie de consultation passe par le bouton « Fermer » (tête de
    // footer, cf. commentaire de _ensurePlanModal).
    bootstrap.Modal.getOrCreateInstance(
        modalEl, { backdrop: 'static', keyboard: false }).show();
}

/**
 * Sortie de cul-de-sac après une erreur d'action sur un plan (Approuver /
 * Annuler) : un 409 signifie qu'un autre admin a déjà décidé — relecture
 * du miroir (getUpdateJob) et garde planActionError : job terminal ⇒ la
 * modale se ferme, le centre de mises à jour se rafraîchit et un toast
 * info l'annonce (rend true). Erreur transitoire (réseau, 5xx) ou job
 * encore actif ⇒ rend false : l'appelant garde la modale ouverte et
 * toast l'échec (comportement historique).
 */
async function _planActionFailure(job, error) {
    let fresh = null;
    try { fresh = mapJobView(await api.getUpdateJob(job.id)); }
    catch (e) { /* miroir injoignable : garde-fou planActionError au-dessous */ }
    if (planActionError(fresh, error).close) {
        const el = document.getElementById('updatePlanModal');
        if (el) bootstrap.Modal.getOrCreateInstance(el).hide();
        showToast('Mise à jour', 'Décision déjà prise par un autre admin — vue actualisée.', 'info');
        if (typeof loadUpdatesCenter === 'function') loadUpdatesCenter();
        return true;
    }
    return false;
}

// ── Suivi de job (tick miroir : event `update_job_changed` + secours 15 s) ──

function _toastVerdict(slug, job, isInstall) {
    const action = isInstall ? 'Installation' : 'Mise à jour';
    if (job.isSuccess) {
        showToast(action, slug + (isInstall ? ' est installée.' : ' est à jour.'), 'success');
    } else if (job.state === 'cancelled') {
        showToast(action, slug + ' : job annulé — rien n\'a été modifié.', 'info');
    } else if (job.state === 'rolled_back') {
        showToast(action, slug + ' : échec, retour arrière effectué — l\'app est restée en ' + (job.verdict && job.verdict.from_version ? job.verdict.from_version : 'version précédente') + '.', 'danger');
    } else if (job.isFailure) {
        showToast(action, slug + ' : échec' + (job.remedy ? ' — ' + job.remedy : '') + '.', 'danger');
    }
}

function _endWatch(w, job) {
    if (_jobWatch === w) _jobWatch = null;
    if (w.timer) clearInterval(w.timer);
    if (typeof w.onFinish === 'function') {
        try { w.onFinish(job); } catch (e) { /* callback d'affichage : jamais bloquant */ }
    }
    if (w.resolve) w.resolve(job || null);
}

async function _pollJobLog(w, job) {
    // Journal incrémental du <pre> : /log seul (fix mineurs 09/12a — /events
    // ne sert qu'aux changements d'état et redondait avec le journal), lu à
    // CHAQUE tick avec le curseur next_offset ; changement d'étape → retour
    // au début du journal de la nouvelle étape, préfixé une seule fois.
    try {
        const step = job.step || '';
        const stepChanged = step !== w.logStep;
        if (stepChanged) { w.logStep = step; w.logOffset = 0; }
        const data = await api.updateJobLog(w.jobId, step, w.logOffset || 0);
        const lines = (data && Array.isArray(data.lines)) ? data.lines : [];
        const next = Number(data && data.next_offset);
        w.logOffset = Number.isFinite(next) ? next : (w.logOffset || 0) + lines.length;
        if (!lines.length) return;
        const pre = document.getElementById('jobWatchLog');
        if (!pre || !_jobWatch || _jobWatch.jobId !== w.jobId) return;
        const text = lines.map(l => (typeof l === 'string')
            ? l : (((l && (l.message || l.msg)) != null) ? String(l.message || l.msg) : JSON.stringify(l))).join('\n');
        if (!text) return;
        pre.textContent += (pre.textContent ? '\n' : '')
            + (stepChanged && step ? '[' + step + '] ' : '') + text;
        pre.scrollTop = pre.scrollHeight;
    } catch (e) { /* journal pas encore écrit pour cette étape : au tick suivant */ }
}

async function _jobTick() {
    const w = _jobWatch;
    if (!w) return;
    if (!pollShouldRun(document.visibilityState, Date.now() - w.startedAt, w.lastState)) {
        // Onglet caché : polling suspendu — mais le plafond de 2 h compte le
        // temps RÉEL (startedAt fixe) : le temps passé caché le consomme.
        // L'ÉTAT courant du job est passé au modèle : attente d'approbation
        // ou étape hôte requise lèvent le plafond (action humaine attendue —
        // jamais d'abandon du suivi pendant l'attente). Visible et plafond
        // dépassé hors attente : abandon du SUIVI — le job, lui, continue.
        if (document.visibilityState === 'visible') {
            const slug = w.slug;
            _endWatch(w, null);
            showToast('Suivi arrêté', slug + ' : suivi dépassé (2 h) — le job continue côté moteur.', 'warning');
        }
        return;
    }
    let job;
    try {
        const data = await api.listUpdateJobs({ subject: w.slug, limit: 25 });
        const mine = ((data && data.jobs) || []).find(j => j && j.id === w.jobId);
        // Le job a quitté les actifs (verdict arrivé entre deux ticks :
        // event manqué ou secours) : vue complète.
        job = mapJobView(mine || await api.getUpdateJob(w.jobId));
    } catch (e) {
        // 403 (contrat d'erreur enrichi api.js) : session refusée — arrêt
        // PROPRE du suivi (_endWatch résout la promesse à null et appelle
        // onFinish), console.warn explicite, PAS de toast ici (le toast
        // générique 403 est affiché par api.js). Statut absent ou autre
        // erreur : transitoire, retentée au tick suivant.
        if (e && e.status === 403) {
            console.warn('[admin-app-deploy] suivi du job ' + w.jobId
                + ' (' + (w.slug || '?') + ') arrêté : 403 — session refusée.');
            _endWatch(w, null);
            return;
        }
        return; // erreur transitoire : retentée au tick suivant
    }
    if (!job || !job.id || _jobWatch !== w) return;

    // Journal en direct : le <pre> ne rend que /log (incrémental à chaque
    // changement d'étape) — JAMAIS /events : le journal de l'étape porte déjà
    // ces lignes, les redonder ici faisait deux fois le même texte
    // (fix mineurs 09/12a ; les événements ne servent qu'aux changements
    // d'état, portés par la vue du job ci-dessous).
    // Dernière vue connue, même si le rendu ci-dessous est écarté (modale
    // cachée) : la réouverture forcera un rendu à jour (shown.bs.modal).
    w.lastJob = job;
    _renderJobModal(job);
    await _pollJobLog(w, job);
    if (job.state !== w.lastState || job.step !== w.lastStep) {
        const step = stepLabel(job.step);
        if (step && !job.terminal) showToast(w.slug, step, 'info');
        // Sortie des états exemptés (attente/étape hôte) : la fenêtre de
        // suivi repart — le cap 2 h ne doit pas tuer le suivi du
        // soumetteur juste quand l'exécution démarre (scénario incident
        // 17/12). La condition compare l'ANCIEN état (w.lastState) au
        // nouveau : elle doit s'exécuter AVANT l'écrasement ci-dessous.
        if (['awaiting_approval', 'blocked_host_step'].indexOf(w.lastState) >= 0
                && ['awaiting_approval', 'blocked_host_step'].indexOf(job.state) < 0) {
            w.startedAt = Date.now();
        }
        w.lastState = job.state;
        w.lastStep = job.step;
        if (typeof w.onChange === 'function') {
            try { w.onChange(job); } catch (e) { /* callback d'affichage */ }
        }
    }
    if (job.isAwaitingApproval && !w.planOpened) {
        w.planOpened = true;
        _showPlanModal(job);
    }
    if (job.terminal) {
        const slug = w.slug;
        const onChange = w.onChange;
        // Modale de plan orpheline (fix mineurs 09/12b) : le job a passé le
        // verdict pendant l'attente d'approbation (annulé côté moteur, échec,
        // décision d'un autre admin) — la modale bloquante ne doit pas rester
        // ouverte sur un job terminé : fermée ici, le verdict part en toast
        // (ci-dessous). Hide() sur une modale déjà fermée : sans effet.
        if (w.planOpened) {
            const planEl = document.getElementById('updatePlanModal');
            if (planEl) bootstrap.Modal.getOrCreateInstance(planEl).hide();
        }
        _toastVerdict(slug, job, job.mode === 'install');
        _endWatch(w, job);
        if (typeof onChange === 'function') {
            try { onChange(job); } catch (e) { /* callback d'affichage */ }
        }
    }
}

/**
 * Pont verdict → centre de mises à jour : les lancements HORS centre
 * (triggerDeploy/triggerInstall — tableau admin, fiche) n'ont pas de
 * onFinish ; au verdict, le suivi doit recharger les caches du centre
 * (ucFinishWatch — carte « Plan en attente », checks, badge navbar) même
 * si le job n'a pas été lancé depuis le centre (Review Focus 2). Les opts
 * portant DÉJÀ un onFinish fonction (suivis DU centre — watchCenterJob,
 * ré-attachement) sont rendus TEL QUEL : jamais de double ucFinishWatch.
 */
function withCenterFinishBridge(opts) {
    const o = opts || {};
    if (typeof o.onFinish === 'function') return o;
    return Object.assign({}, o, {
        onFinish: function (job) {
            if (job && job.terminal && typeof ucFinishWatch === 'function') {
                ucFinishWatch(job); // rechargement du centre au verdict
            }
        },
    });
}

/**
 * Suit un job soumis (temps réel par l'event SSE update_job_changed,
 * secours 15 s tant que le watch existe, pause onglet caché, plafond 2 h
 * levé pendant l'attente d'approbation ou une étape hôte requise).
 * opts : {onChange(job), onFinish(job), silent} — onChange/onFinish :
 * callbacks d'affichage (bandeau d'activité, rechargements) : jamais
 * bloquants ; silent === true : le suivi démarre SANS afficher la modale
 * (le job est déjà montré ailleurs — le centre ré-ouvre à la demande) et
 * planOpened part de vrai pour ne pas ouvrir la modale de plan au tick.
 * Rend une Promise résolue avec la vue finale (ou null si le suivi est
 * abandonné : plafond 2 h dépassé hors attente d'action humaine, 403
 * session refusée).
 */
function watchJob(view, opts) {
    opts = withCenterFinishBridge(opts); // pont verdict→centre si aucun onFinish
    const silent = opts.silent === true;
    // Un seul suivi à la fois : le nouveau remplace l'ancien (qui continue
    // côté moteur — le verdict de l'ancien ne sera plus toasté).
    if (_jobWatch) _endWatch(_jobWatch, null);
    if (!view || !view.id) return Promise.resolve(null);
    _jobWatch = {
        jobId: view.id, slug: view.subject || '', startedAt: Date.now(),
        timer: null, lastState: view.state, lastStep: view.step,
        logStep: undefined, planOpened: silent,
        onChange: opts.onChange, onFinish: opts.onFinish, resolve: null,
    };
    // Le journal du job précédent ne doit jamais se mélanger au courant.
    const previousLog = document.getElementById('jobWatchLog');
    if (previousLog) previousLog.textContent = '';
    if (!silent) {
        _renderJobModal(view);
        bootstrap.Modal.getOrCreateInstance(_ensureJobModal()).show();
    }
    const p = new Promise(resolve => { if (_jobWatch) _jobWatch.resolve = resolve; });
    _jobWatch.timer = setInterval(_jobTick, JOB_POLL_MS);
    _jobTick();
    return p;
}

/** Soumet la mise à jour d'une app puis la suit. Rend la vue finale (ou null). */
async function triggerDeploy(slug, opts) {
    let view;
    try {
        view = await api.submitAppUpdate(slug); // 202 UpdateJobView ; 422/409/503 → throw
    } catch (e) {
        showToast('Mise à jour', e.message, 'warning');
        return null;
    }
    return watchJob(view, opts);
}

/** Soumet l'installation d'une app du catalogue puis la suit (idem). */
async function triggerInstall(slug, opts) {
    let view;
    try {
        view = await api.submitAppInstall(slug); // 202 UpdateJobView ; refus → throw
    } catch (e) {
        showToast('Installation', e.message, 'warning');
        return null;
    }
    return watchJob(view, opts);
}

/**
 * Un suivi de job est-il en cours ? (_jobWatch !== null) — global consommé
 * par le centre de mises à jour (tâche 7) : ne pas doubler un suivi déjà
 * lancé et ré-ouvrir la modale d'un job en attente (watchJob {silent}).
 */
function isWatchActive() {
    return _jobWatch !== null;
}

// ─── SSE : abonnement au bus HubEvents (update_job_changed — Task 5) ──
// Temps réel du suivi de job : l'event REMPLACE le coup de poll — la
// logique de tick existante tourne telle quelle (fetch miroir + rendu),
// donc TOUTES ses gardes s'appliquent à l'identique : pause onglet caché
// (pollShouldRun), plafond 2 h levé en awaiting_approval/blocked_host_step,
// modale jamais réécrite quand cachée (w.lastJob + re-render forcé au
// shown.bs.modal), 403 → arrêt propre. Un event pour un AUTRE job est
// ignoré : le watch n'en suit qu'un (le verdict des autres jobs est
// consommé par le centre de mises à jour, cf. updates-center.js). Le
// payload de l'event n'est utilisé que pour décider DU tick — la vue
// refetchée fait foi (jamais de patch DOM depuis le payload).
function onSSEUpdateJobChanged(payload) {
    const w = _jobWatch;
    if (!w || !payload || payload.job_id !== w.jobId) return;
    _jobTick();
}

// hub-events.js est chargé avant admin-app-deploy.js (cf. index.html) :
// l'abonnement top-level est garanti (pattern apps-health.js).
HubEvents.on('sse:update_job_changed', onSSEUpdateJobChanged);
