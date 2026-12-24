# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Routes admin du proxy de mise à jour — /api/admin/updates (livraison 3).

Le Hub est le SEUL interlocuteur du moteur de mise à jour de l'hôte
(`hubctl update --serve`, :8778 — client app/update_engine.py) : l'UI
n'appelle que ces routes.

- GET /jobs, GET /jobs/{id} — lus du MIROIR (table update_jobs, tâche de
  fond update_jobs_mirror) : l'historique reste consultable même moteur
  arrêté, et l'UI ne fait jamais parler le Hub au moteur pour une relecture ;
- GET /jobs/{id}/events, GET /jobs/{id}/log — passthrough TEMPS RÉEL du
  moteur (suivi d'un bascule en cours : le miroir, cadencé à 2 s, serait
  en retard d'un cycle) ;
- POST /jobs/{id}/approve|recheck|resume|cancel — passthrough strict du
  (code, corps) du moteur + audit après coup (update_job_approved,
  update_job_recheck, update_job_resume, update_job_cancelled) ;
- GET/PUT /source — réglage Source du parc : le PAT ne voyage que dans le
  corps de la requête vers le moteur, ne réapparaît JAMAIS (le moteur
  répond {url, pat_set}) et l'audit ne cite que l'url ;
- POST /apps/{slug} — soumission de la mise à jour d'une app : identité
  résolue par le Hub (update_identity) et enregistrée sur la fiche, job
  soumis au moteur (mode update, sans auto-approbation — le plan attend
  l'approbation de l'admin), ligne miroir posée dès le 202 ;
- POST /apps/{slug}/rebuild — rebuild d'une app (réparer « tourne vX —
  rebuild requis ») : même parcours que la mise à jour, plus le drapeau
  ``rebuild: True`` de la demande (le moteur saute le court-circuit
  already_up_to_date). Un démon hôte trop ancien (hubctl < 0.37.0)
  l'ignore et répond un 202 sans le restituer : job annulé au mieux + 502
  verbalisé — jamais un 202 muet dont le verdict « déjà à jour » ferait
  croire à un rebuild ;
- POST /apps/{slug}/install — installation d'une app du catalogue en UNE
  transaction serveur : fiche approuvée avant l'appel, values du Hub
  (ports alloués, NON secrètes — HOST_UID et secrets sont faits par le
  moteur), identité déduite de la fiche (l'app n'est pas encore sur le
  disque), job mode install, ligne miroir posée dès le 202 ;
- GET /apps/{slug} — l'indice « retour manuel » du sujet {can_rollback,
  rollback_target}, lu du MIROIR (ruling mainteneur : le dernier job
  terminal du sujet, tous kinds confondus, décide) ;
- POST /apps/{slug}/rollback — retour manuel : {"confirm": true}
  OBLIGATOIRE, job kind=rollback soumis avec restore_of=le job d'origine
  (point conservé du miroir), audit manual_rollback_requested avec le
  point choisi ;
- POST /hub — soumission de la mise à jour du Hub (kind=hub,
  SANS auto-approbation : plan puis confirmation), même flux que les apps ;
- GET /status — passthrough du statut du parc (/update/status du moteur :
  version courante → cible, update_available, état git) — le badge
  navbar et la carte Hub du centre ; seule route de statut du parc
  depuis le retrait de l'interface legacy (livraison 4) ;
- GET /stats (sur le second router, préfixe /api/admin/system) —
  métriques serveur de l'hôte pour le cockpit admin, relogée ici avec
  son helper tolérant quand l'ancien module system_update.py a été
  supprimé : URL inchangée (seul consommateur : cockpit.js) et
  conduite inchangée — panne ⇒ 200 {"service": "unreachable", "hint"},
  les métriques sont une information, pas une erreur ;
- GET /daemon (second router) — sonde de vivacité du démon
  (get_engine().health(), SANS jeton) pour le badge cockpit :
  toujours 200 — {"daemon": "ok", …payload} / {"daemon": "unreachable",
  "hint"} / {"daemon": "error", "detail"} ;
- POST /adopt — adoption du parc existant (adoption_scan,
  update_identity) + audit des comptes (update_apps_adopted).

Communs : un client NEUF par appel
(construit ici d'UNE SEULE lecture du jeton atelier,
_read_atelier_token) — absent ⇒ 503 TOKEN_MISSING_DETAIL (« jeton
d'atelier absent »), à distinguer du 503 moteur injoignable
(EngineUnreachable, hint systemctl status hubctl-update). EngineError 400/404 — refus nominal du moteur, « journal
absent » : ruling de revue du client — est restitué tel quel (code +
corps) ; tout autre code hors contrat ⇒ 502 verbalisable. log_action ne
commite pas : chaque route mutante audite PUIS commite, sans jamais
masquer la réponse du moteur derrière une panne d'audit.
"""
import httpx
import json
import logging
from typing import Awaitable, Callable

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import get_current_admin
from app.config import get_settings
from app.database import get_db
from app.github_client import normalize_github_url
from app.host_commands import build_env_values, get_apps_dir
from app.models import ACTIVE_STATES, Application, ApprovalStatus, \
    TERMINAL_STATES, UpdateJob, User, utcnow
from app.port_allocator import allocate_ports_for_app
from app.routes.atelier import _read_atelier_token
from app.routes.audit import log_action
from app.schemas import RollbackStatusView, UpdateJobView
from app.update_cache import TTLCache
from app.update_engine import EngineClient, EngineError, EngineUnreachable, \
    UPDATE_JOB_CHANGED_EVENT, _header_safe, emit_update_job_changed, \
    get_engine, update_job_changed_payload, update_job_changed_payload_from_row
from app.update_identity import IdentityError, adoption_scan, identity_request, \
    record_identity, resolve_app_identity
from app.update_jobs_mirror import job_from_view, submitter_user_id

logger = logging.getLogger("hub.updates")

router = APIRouter(prefix="/api/admin/updates", tags=["updates"])

# Codes d'EngineError restitués tels quels (ruling de revue du client) :
# refus NOMINAUX du moteur portés par les lectures et les actions (400
# demande invalide, 404 job inconnu ou journal absent). Tout autre code
# est hors contrat → 502.
RESTITUTED_ERROR_STATUSES = frozenset({400, 404})

# Messages verbatim (contrat front, cf. spec §8) — toute divergence ici
# est une régression. Hint des 503 : journalctl -u hubctl-update.
# (Relocated verbatim : hébergés par l'ancien module system_update.py,
# supprimé en livraison 4 quand le centre est devenu la seule interface.)
UNREACHABLE_HINT = ("vérifier hubctl-update.service "
                    "(systemctl status hubctl-update)")
TOKEN_MISSING_DETAIL = (
    "Token atelier absent/illisible côté Hub (secrets/atelier_token) — "
    "resynchronisez-le depuis ~/.config/hubctl/atelier_token "
    "(journaux : journalctl -u hubctl-update)")


class JobApprovalRequest(BaseModel):
    """Corps de POST /jobs/{id}/approve — {"values": {…}} OBLIGATOIRE :
    les valeurs non secrètes de la demande d'app (le moteur refuse une
    approbation sans elles)."""

    values: dict[str, str]


class SourceUpdateRequest(BaseModel):
    """Corps de PUT /source : url et/ou pat ; absent = inchangé. Le PAT
    ne réapparaît jamais (ni réponse, ni audit, ni journal)."""

    url: str | None = None
    pat: str | None = None


class RollbackRequest(BaseModel):
    """Corps de POST /apps/{slug}/rollback — {"confirm": true}
    OBLIGATOIRE : le retour manuel restaure base, .env et images — il ne
    se déclenche pas d'un corps amputé. Toute autre forme (corps absent,
    vide, confirm à false) vaut le refus 409 « sans confirmation » : un
    seul code, jamais un 422 de validation déguisé en autre chose."""

    confirm: bool = False


# ── Communs ─────────────────────────────────────────────────────────────────


def _engine_for_request() -> EngineClient:
    """Le client du moteur après lecture du jeton PAR LA ROUTE — une
    SEULE lecture, réutilisée pour construire le client (get_engine
    relirait le fichier pour rien).

    Fichier absent/illisible ou vide ⇒ 503 TOKEN_MISSING_DETAIL (« jeton
    d'atelier absent »), à distinguer du 503 moteur injoignable — le
    front verbalise les deux différemment. Présent mais inutilisable
    comme en-tête (non ASCII, contrôle) ⇒ même conduite que get_engine
    (ruling du client) : l'état du moteur est inconnu, 503 verbalisé sur
    le jeton, avant tout échange.
    """
    settings = get_settings()
    token = _read_atelier_token(settings.atelier_service_token_file)
    if not token:
        raise HTTPException(status_code=503, detail=TOKEN_MISSING_DETAIL)
    if not _header_safe(token):
        raise HTTPException(
            status_code=503,
            detail=f"Jeton atelier inutilisable comme en-tête HTTP côté "
                   f"Hub ({settings.atelier_service_token_file}) — "
                   f"resynchronisez-le")
    return EngineClient(settings.update_service_url, token,
                        timeout=settings.update_engine_timeout)


def _unreachable_503(e: EngineUnreachable) -> HTTPException:
    """Moteur injoignable (ou jeton inutilisable en en-tête) : 503 avec
    le hint verbatim (contrat front, cf. spec §8)."""
    return HTTPException(status_code=503,
                         detail=f"{e} — {UNREACHABLE_HINT}")


def _off_contract_502(e: EngineError) -> HTTPException:
    """Code hors contrat du moteur (401/403 jeton désynchronisé, 5xx) :
    502 verbalisable — on ne présente JAMAIS le corps d'une réponse hors
    contrat comme un état exploitable (le message ne le cite pas)."""
    logger.warning(f"réponse hors contrat du moteur de mise à jour "
                   f"(HTTP {e.status})")
    return HTTPException(
        status_code=502,
        detail=f"Le moteur de mise à jour a répondu un code hors contrat "
               f"(HTTP {e.status}).")


def _passthrough(status: int, body: dict) -> Response:
    """Le (code, corps) du moteur rendu tels quels : la shape est décidée
    par le moteur, le Hub ne la déduit pas."""
    return Response(content=json.dumps(body), status_code=status,
                    media_type="application/json")


def _engine_fault(e: EngineError) -> Response:
    """EngineError : 400/404 restitués tels quels (états nominaux), tout
    autre code ⇒ 502 (cf. RESTITUTED_ERROR_STATUSES)."""
    if e.status in RESTITUTED_ERROR_STATUSES:
        return _passthrough(e.status, e.body)
    raise _off_contract_502(e)


# ── Lectures du miroir ──────────────────────────────────────────────────────


@router.get("/jobs")
async def list_update_jobs(
    active: bool = False,
    subject: str | None = None,
    limit: int = Query(20, ge=1, le=100),
    _: User = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """Les derniers jobs — lus du MIROIR (jamais du moteur), le plus
    récent d'abord.

    ?active=true : seuls les états non terminaux (suivi d'une bascule) ;
    ?subject : un seul sujet (onglet d'une app) ; ?limit : taille de page
    (défaut 20). Chaque ligne rend une UpdateJobView (remedy par la règle
    du moteur, terminal par TERMINAL_STATES).
    """
    query = (select(UpdateJob)
             .order_by(UpdateJob.created_at.desc().nulls_last(),
                       UpdateJob.id.desc())
             .limit(limit))
    if active:
        query = query.where(UpdateJob.state.in_(ACTIVE_STATES))
    if subject:
        query = query.where(UpdateJob.subject == subject)
    rows = (await db.execute(query)).scalars().all()
    return {"jobs": [UpdateJobView.from_row(row) for row in rows]}


@router.get("/jobs/{job_id}")
async def get_update_job(
    job_id: str,
    _: User = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> UpdateJobView:
    """Un job — lu du MIROIR ; 404 si absent (job inconnu du Hub : jamais
    le moteur n'est interrogé pour une relecture)."""
    row = await db.get(UpdateJob, job_id)
    if row is None:
        raise HTTPException(status_code=404,
                            detail="Job de mise à jour inconnu du miroir.")
    return UpdateJobView.from_row(row)


# ── Passthrough temps réel ──────────────────────────────────────────────────


@router.get("/jobs/{job_id}/events")
async def update_job_events(
    job_id: str,
    after: int = 0,
    _: User = Depends(get_current_admin),
) -> Response:
    """Les événements d'un job (suivi incrémental, seq > after) —
    passthrough du moteur : le front sonde pendant une bascule, le miroir
    serait en retard d'un cycle."""
    engine = _engine_for_request()
    try:
        events = await engine.events(job_id, after=after)
    except EngineUnreachable as e:
        raise _unreachable_503(e)
    except EngineError as e:
        return _engine_fault(e)
    # Le client déballe l'enveloppe {events: […]} : reconstituée ici, la
    # shape rendue à l'UI est celle du moteur.
    return _passthrough(200, {"events": events})


@router.get("/jobs/{job_id}/log")
async def update_job_log(
    job_id: str,
    step: str | None = None,
    offset: int = 0,
    _: User = Depends(get_current_admin),
) -> Response:
    """Le journal d'une étape ({step, offset, next_offset, lines}) —
    passthrough du moteur ; « journal absent » (404 nominal, étape pas
    encore écrite) restitué tel quel."""
    engine = _engine_for_request()
    try:
        payload = await engine.log_tail(job_id, step=step, offset=offset)
    except EngineUnreachable as e:
        raise _unreachable_503(e)
    except EngineError as e:
        return _engine_fault(e)
    return _passthrough(200, payload)


# ── Actions : passthrough + audit ───────────────────────────────────────────


async def _run_job_action(request: Request, admin: User, db: AsyncSession,
                          job_id: str, audit_action: str, call) -> Response:
    """Le sort commun des quatre actions de job : un appel moteur, son
    (code, corps) restitué tel quel, l'audit du résultat PUIS le commit —
    la réponse du moteur n'est jamais masquée par une panne d'audit.

    L'audit porte le résultat du POST (response_status), y compris un
    refus restitué (400/404/409) : cible = sujet connu du miroir (slug
    d'app, « hub » pour le Hub — l'identifiant du job reste dans les
    détails), l'identifiant brut sinon ; quand le sujet est une app, le
    slug est AUSSI posé sur `source_app_slug` (pattern du parc :
    log_action retourne l'entrée, apps.py m2m_heal pose le slug avant le
    commit — colonne 50, même troncature que pour l'en-tête X-Slug).
    """
    engine = _engine_for_request()
    try:
        status, payload = await call(engine)
    except EngineUnreachable as e:
        raise _unreachable_503(e)
    except EngineError as e:
        if e.status not in RESTITUTED_ERROR_STATUSES:
            raise _off_contract_502(e)
        status, payload = e.status, e.body
    try:
        row = await db.get(UpdateJob, job_id)
        target = row.subject if row is not None else job_id
        details = f"{row.kind} {job_id}" if row is not None else job_id
        entry = await log_action(db, admin.id, audit_action,
                                 target=str(target)[:100], details=details,
                                 request=request, response_status=status)
        if row is not None and row.kind == "app":
            entry.source_app_slug = str(row.subject)[:50]
        await db.commit()
    except Exception as e:  # noqa: BLE001 — l'audit ne masque pas la réponse
        logger.warning(f"audit « {audit_action} » impossible : {e}")
    if status in (200, 202):
        # Temps réel (Task 5) : action réussie = transition Hub-initiée
        # (approve/recheck/resume/cancel). L'état FRAIS est celui de la
        # vue moteur rendue par le POST — lu sans jamais asserter sa forme
        # (la shape est celle du moteur, un corps illisible dégrade sur la
        # ligne du miroir). Le soumetteur D'ORIGINE (triggered_by du
        # miroir, distinct de l'admin qui agit) est visé en plus des
        # admins. Best-effort : jamais une panne d'émission ne masque la
        # réponse du moteur ; un refus (400/409) n'émet rien — rien n'a
        # transitionné.
        try:
            fresh = payload.get("job") if isinstance(payload, dict) else None
            if not isinstance(fresh, dict):
                fresh = payload if isinstance(payload, dict) else {}
            row = await db.get(UpdateJob, job_id)
            if row is not None:
                event = update_job_changed_payload(
                    job_id=str(row.id), subject=row.subject,
                    state=fresh.get("state") or row.state,
                    step=fresh.get("step")
                    if fresh.get("step") is not None else row.step,
                    verdict=fresh.get("verdict")
                    if fresh.get("verdict") is not None else row.verdict,
                    submitted_by=row.triggered_by)
                submitter_id = await submitter_user_id(db, row.triggered_by)
            else:
                event = update_job_changed_payload(
                    job_id=str(job_id),
                    subject=fresh.get("subject") or "?",
                    state=fresh.get("state") or "",
                    step=fresh.get("step"), verdict=fresh.get("verdict"))
                submitter_id = None
            await emit_update_job_changed(event, submitter_user_id=submitter_id)
        except Exception as e:  # noqa: BLE001 — best-effort
            logger.warning(f"émission {UPDATE_JOB_CHANGED_EVENT} "
                           f"({audit_action}) impossible : {e}")
    return _passthrough(status, payload)


@router.post("/jobs/{job_id}/approve")
async def approve_update_job(
    job_id: str,
    body: JobApprovalRequest,
    request: Request,
    current_admin: User = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Approuve le plan d'un job awaiting_approval (valeurs non secrètes
    de la demande d'app) — passthrough (202 job relancé, 400 valeurs
    refusées, 409 état entre-temps changé) + audit update_job_approved."""
    return await _run_job_action(
        request, current_admin, db, job_id, "update_job_approved",
        lambda engine: engine.approve(job_id, body.values))


@router.post("/jobs/{job_id}/recheck")
async def recheck_update_job(
    job_id: str,
    request: Request,
    current_admin: User = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Recontrôle un job blocked_host_step (l'étape hôte vient d'être
    faite) — passthrough (409 si le job n'est pas dans cet état) + audit
    update_job_recheck."""
    return await _run_job_action(
        request, current_admin, db, job_id, "update_job_recheck",
        lambda engine: engine.recheck(job_id))


@router.post("/jobs/{job_id}/resume")
async def resume_update_job(
    job_id: str,
    request: Request,
    current_admin: User = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Reprend un job interrompu (redémarrage du Hub ou de l'hôte) —
    passthrough (409 sinon) + audit update_job_resume."""
    return await _run_job_action(
        request, current_admin, db, job_id, "update_job_resume",
        lambda engine: engine.resume(job_id))


@router.post("/jobs/{job_id}/cancel")
async def cancel_update_job(
    job_id: str,
    request: Request,
    current_admin: User = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Annule un job (refusé par le moteur s'il est en cours : 409 rendu
    tel quel, jamais masqué) + audit update_job_cancelled."""
    return await _run_job_action(
        request, current_admin, db, job_id, "update_job_cancelled",
        lambda engine: engine.cancel(job_id))


# ── Réglage Source ──────────────────────────────────────────────────────────


@router.get("/source")
async def get_update_source(
    _: User = Depends(get_current_admin),
) -> Response:
    """L'état du réglage Source ({url, pat_set}) — passthrough du moteur :
    le PAT n'y figure JAMAIS (décidé par le moteur, cf. tâche 2)."""
    engine = _engine_for_request()
    try:
        view = await engine.get_source()
    except EngineUnreachable as e:
        raise _unreachable_503(e)
    except EngineError as e:
        return _engine_fault(e)
    return _passthrough(200, view)


@router.put("/source")
async def set_update_source(
    body: SourceUpdateRequest,
    request: Request,
    current_admin: User = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Change le réglage Source (url et/ou pat ; absent = inchangé) —
    passthrough de la vue {url, pat_set} du moteur, audit
    update_source_changed : les détails citent l'URL SEULEMENT, JAMAIS le
    PAT (ni la réponse, ni le journal, ni l'audit ne l'échoïtent)."""
    engine = _engine_for_request()
    try:
        view = await engine.set_source(url=body.url, pat=body.pat)
        status, payload = 200, view
    except EngineUnreachable as e:
        raise _unreachable_503(e)
    except EngineError as e:
        if e.status not in RESTITUTED_ERROR_STATUSES:
            raise _off_contract_502(e)
        status, payload = e.status, e.body  # 400 : URL invalide, PAT mal formé
    if body.url is not None or body.pat is not None:
        # Corps vide = lecture déguisée du réglage : rien n'a changé, rien
        # à auditer.
        try:
            details = f"url={body.url}" if body.url is not None \
                else "url inchangée"
            await log_action(db, current_admin.id, "update_source_changed",
                             target="update-source", details=details,
                             request=request, response_status=status)
            await db.commit()
        except Exception as e:  # noqa: BLE001 — l'audit ne masque pas la réponse
            logger.warning(f"audit update_source_changed impossible : {e}")
    return _passthrough(status, payload)


# ── Soumission d'une mise à jour d'app ──────────────────────────────────────


def _refuse(reason_key: str, message: str) -> JSONResponse:
    """Refus 422 : {"message", "reason_key"} — clé close pour le front
    (reason_key), conduite à tenir verbalisée (message)."""
    return JSONResponse(status_code=422,
                        content={"message": message,
                                 "reason_key": reason_key})


@router.post("/apps/{slug}", status_code=202)
async def submit_app_update(
    slug: str,
    request: Request,
    current_admin: User = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
):
    """Soumet la mise à jour d'une app au moteur — identité résolue par le
    Hub au moment de la soumission, JAMAIS devinée par le moteur.

    (1) 404 app inconnue du Hub ; (2) refus de FICHE avant toute
    résolution : atelier → 422 ``workshop_app``, distante →
    ``remote_app``, non gérée → ``unmanaged`` ; identité non résoluble →
    422 (``reason_key`` = IdentityError.reason, ``message`` = le remède)
    — aucun effet de bord ; (3) l'identité est enregistrée sur la fiche
    PUIS commitée avant l'appel (le travail disque/git n'est jamais refait
    à cause d'un refus du moteur) ; (4) POST /jobs (mode ``update``,
    SANS auto-approbation — décision « plan puis confirmation » : le job
    s'arrête en ``awaiting_approval``) ; (5) sur 202 : ligne miroir
    immédiate (``origin="ui"``, ``triggered_by`` = l'admin) + audit
    ``update_job_triggered``, et la vue rendue est celle du miroir — la
    même que GET /jobs/{id}. 409 du moteur (un job est déjà en cours)
    rendu tel quel, sans miroir ni audit.
    """
    return await _submit_app_job(request, current_admin, db, slug)


# Détail du 502 quand le démon hôte est trop ancien pour le rebuild (spec du
# 23/12/2026) : aucun hubctl antérieur à 0.37.0 ne connaît le drapeau — il
# l'ignore en silence et répond un 202 SANS le restituer (le job partirait
# comme une update banale et le verdict « déjà à jour » masquerait la dérive
# conteneurs/dépôt que l'admin voulait réparer). Le Hub n'accueille jamais ce
# 202 muet : job moteur annulé au mieux, 502 verbalisant le remède.
STALE_DAEMON_REBUILD_DETAIL = ("démon hôte trop ancien pour le rebuild — "
                               "mettez à jour hubctl puis redémarrez "
                               "hubctl-update")

# Clé du drapeau de rebuild dans la demande du job : envoyée au moteur ET
# attendue en écho dans la vue du 202 (la preuve que le drapeau a été compris).
REBUILD_FLAG = "rebuild"

# Refus de VALIDATION du moteur sur une soumission dont la garde du démon
# trop ancien est armée : 400 demande invalide (le code réel de hubctl sur
# POST /jobs), 422 par symétrie de validation. La demande est une update
# banale plus un drapeau : un moteur qui la refuse en validation est
# PRÉSUMÉ ne pas connaître le drapeau — la garde ne distingue pas ce refus
# d'un refus nominal du même code, pour lequel le remède (« mettez à jour
# hubctl ») est sans effet. Tout autre code (401/403 jeton désynchronisé,
# 404, 5xx) n'est PAS une panne de version — il suit la conduite commune
# (restitué, ou 502 « hors contrat » citant le code).
STALE_DAEMON_REFUSAL_STATUSES = frozenset({400, 422})


@router.post("/apps/{slug}/rebuild", status_code=202)
async def rebuild_app(
    slug: str,
    request: Request,
    current_admin: User = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
):
    """Soumet le rebuild d'une app — MIROIR de la soumission de mise à
    jour (spec du 23/12/2026 : réparer une app dont les conteneurs tournent
    sur un build antérieur au dépôt, verdict git « à jour ») : mêmes refus
    de fiche, même résolution/enregistrement d'identité commitée avant
    l'appel, même POST /jobs en mode ``update`` SANS auto-approbation —
    plus le drapeau ``rebuild: True`` (le moteur saute le court-circuit
    already_up_to_date). Sur un 202 dont la vue RESTITUE le drapeau
    (hubctl ≥ 0.37.0) : miroir + audit identiques — la vue rendue est
    celle du miroir, le suivi/plan/approbation/rollback réutilisés tels
    quels.

    Démon hôte trop ancien (hubctl < 0.37.0) : il ignore le drapeau et
    répond un 202 SANS le restituer — le job est annulé au mieux et le Hub
    répond 502 (``STALE_DAEMON_REBUILD_DETAIL``) : jamais un 202 muet dont
    le verdict « déjà à jour » ferait croire à un rebuild. Même 502 sur un
    refus de validation du moteur (400/422). Le 409 « un job est déjà en
    cours » reste rendu tel quel (un moteur occupé n'est pas un démon
    ancien) ; tout autre code suit la conduite commune (404 restitué, hors
    contrat → 502 citant le code).
    """
    return await _submit_app_job(request, current_admin, db, slug,
                                 rebuild=True)


async def _submit_app_job(request: Request, admin: User,
                          db: AsyncSession, slug: str, *,
                          rebuild: bool = False):
    """Le parcours commun de la mise à jour et du rebuild d'une app
    (``rebuild`` : la demande porte en plus le drapeau ``REBUILD_FLAG`` et
    la garde du démon trop ancien est armée).

    (1) 404 app inconnue du Hub ; (2) refus de FICHE avant toute
    résolution : atelier → 422 ``workshop_app``, distante →
    ``remote_app``, non gérée → ``unmanaged`` ; identité non résoluble →
    422 (``reason_key`` = IdentityError.reason, ``message`` = le remède)
    — aucun effet de bord ; (3) l'identité est enregistrée sur la fiche
    PUIS commitée avant l'appel (le travail disque/git n'est jamais refait
    à cause d'un refus du moteur) ; (4) POST /jobs (mode ``update``,
    SANS auto-approbation — décision « plan puis confirmation » : le job
    s'arrête en ``awaiting_approval``), suivi par ``_submit_and_track``.
    """
    found = await db.execute(
        select(Application).where(Application.slug == slug))
    app = found.scalars().first()
    if app is None:
        raise HTTPException(
            status_code=404,
            detail=f"Application « {slug} » inconnue du Hub.")
    # Refus de FICHE d'abord : aucune résolution (disque, git, Docker)
    # pour une app qui n'en relève pas.
    if app.is_workshop:
        return _refuse("workshop_app",
                       "cette app est un atelier : terminez ou publiez "
                       "l'atelier avant de lancer une mise à jour")
    if app.is_remote:
        return _refuse("remote_app",
                       "app hébergée sur un serveur distant : mettez-la à "
                       "jour depuis ce serveur, pas depuis le Hub")
    if app.is_unmanaged:
        return _refuse("unmanaged",
                       "app non gérée (launcher-only) : sa mise à jour "
                       "passe par son déploiement d'origine, pas par le "
                       "moteur")
    try:
        ident = await resolve_app_identity(slug)
    except IdentityError as e:
        return _refuse(e.reason, e.remedy)
    # L'identité est un fait du parc : enregistrée et commitée AVANT la
    # soumission — un refus du moteur (409, 503) ne la fera pas résoudre
    # deux fois.
    await record_identity(db, app, ident)
    await db.commit()
    job_request = {"mode": "update", "identity": identity_request(ident)}
    details_fmt = "app {slug} dry_run=False job {job_id}"
    stale_daemon_detail = None
    if rebuild:
        # Même enveloppe qu'une update, plus un booléen au premier niveau
        # (pas un mode à part) — la garde du démon ancien est armée.
        job_request[REBUILD_FLAG] = True
        details_fmt = ("app {slug} dry_run=False "
                       f"{REBUILD_FLAG}=True job {{job_id}}")
        stale_daemon_detail = STALE_DAEMON_REBUILD_DETAIL
    return await _submit_and_track(
        request, admin, db, slug, job_request, details_fmt,
        stale_daemon_detail=stale_daemon_detail)


def _stale_daemon_502(detail: str) -> HTTPException:
    """Le 502 verbalisé d'un démon hôte trop ancien (rebuild) : le remède
    de l'appelant, jamais le corps du moteur."""
    return HTTPException(status_code=502, detail=detail)


def _stale_daemon_refusal(stale_daemon_detail: str | None,
                          status: int) -> bool:
    """Vrai quand le moteur REFUSE EN VALIDATION une soumission dont la
    garde du démon trop ancien est armée
    (``STALE_DAEMON_REFUSAL_STATUSES``)."""
    return (stale_daemon_detail is not None
            and status in STALE_DAEMON_REFUSAL_STATUSES)


def _echoes_flag(view: dict, flag: str) -> bool:
    """Vrai si la vue du job restitue le drapeau de la demande (booléen
    exact ``is True``) : la preuve que le moteur l'a compris. Un démon qui
    ignore la clé ne la range pas dans la demande du job."""
    job_request = view.get("request")
    return isinstance(job_request, dict) and job_request.get(flag) is True


async def _cancel_unconfirmed_job(engine: EngineClient, job_id: str,
                                  flag: str) -> bool:
    """Annule AU MIEUX le job qu'un démon trop ancien a créé sans tenir
    compte du drapeau. Best-effort : un moteur qui a déjà lancé le job
    répond 409, un moteur coupé lève — le job suit alors son cours comme
    une mise à jour banale (le miroir le découvrira) et le 502 de la route
    n'est jamais masqué. Rend True si l'annulation a été acceptée."""
    try:
        status, _payload = await engine.cancel(job_id)
    except (EngineUnreachable, EngineError) as e:
        logger.warning(f"annulation du job {job_id} (démon hôte sans le "
                       f"drapeau {flag}) impossible : {e}")
        return False
    if status != 200:
        logger.warning(f"annulation du job {job_id} (démon hôte sans le "
                       f"drapeau {flag}) refusée : HTTP {status}")
        return False
    logger.warning(f"job {job_id} annulé : le démon hôte n'a pas tenu "
                   f"compte du drapeau {flag} (version trop ancienne)")
    return True


async def _submit_and_track(request: Request, admin: User,
                            db: AsyncSession, subject: str,
                            job_request: dict, details_fmt: str, *,
                            kind: str = "app",
                            audit_action: str = "update_job_triggered",
                            stale_daemon_detail: str | None = None,
                            **fmt) -> UpdateJobView:
    """Le sort commun des soumissions du centre (mise à jour d'app,
    installation, retour manuel, mise à jour du Hub, rebuild) : un POST
    /jobs au moteur — `kind` et `subject` portés par l'appelant (app et
    rollback → le slug, hub → « hub ») —, son (code, corps) restitué —
    409 « un job est déjà en cours », 400 demande refusée : la shape est
    décidée par le moteur, jamais déduite ni masquée ; hors contrat →
    502 ; 503 hint verbatim — et, sur 202, la ligne miroir immédiate
    (``origin="ui"``, ``triggered_by`` = l'admin) + l'audit
    (`update_job_triggered`, ou l'action portée par l'appelant —
    ``manual_rollback_requested`` pour le retour manuel), sous couvert
    d'échec d'audit. Rend la vue du miroir — la même que GET
    /jobs/{id}. Le slug est posé sur ``source_app_slug`` pour tout sujet
    qui n'est pas « hub » (pattern du parc : les sujets d'app, y compris
    un rollback d'app).

    ``stale_daemon_detail`` (rebuild seul) : la garde du démon hôte trop
    ancien, qui l'ignore en silence. Elle ne se manifeste JAMAIS par un
    202 muet :
    - refus de VALIDATION du moteur (``STALE_DAEMON_REFUSAL_STATUSES``) →
      502 ``stale_daemon_detail`` ;
    - un 202 dont la vue ne restitue PAS ``request[REBUILD_FLAG] is True``
      → le démon a créé le job sans le drapeau : il est ANNULÉ AU MIEUX
      (``_cancel_unconfirmed_job``) et le 502 ``stale_daemon_detail`` est
      levé — ni ligne miroir ni audit.
    Le 409 de la file série reste rendu tel quel (un moteur occupé n'est
    pas un démon ancien) ; tout autre code suit la conduite commune
    (404 restitué, hors contrat → 502 citant le code).
    """
    engine = _engine_for_request()
    try:
        status, payload = await engine.create_job(kind, subject,
                                                  request=job_request)
    except EngineUnreachable as e:
        raise _unreachable_503(e)
    except EngineError as e:
        if _stale_daemon_refusal(stale_daemon_detail, e.status):
            raise _stale_daemon_502(stale_daemon_detail)
        return _engine_fault(e)
    if status != 202:
        # 409 « un job est déjà en cours », 400 demande refusée : la shape
        # est décidée par le moteur, jamais déduite ni masquée ; rien
        # n'est miroiré ni audité (l'audit de déclenchement porte les
        # 202, le refus reste dans la réponse).
        if _stale_daemon_refusal(stale_daemon_detail, status):
            raise _stale_daemon_502(stale_daemon_detail)
        return _passthrough(status, payload)
    view = payload.get("job")
    if not isinstance(view, dict) or not view.get("id"):
        # Le client garantit un corps objet, pas la clé « job » : sans job
        # identifié, ni ligne miroir ni suivi possible — hors contrat.
        raise HTTPException(
            status_code=502,
            detail="Réponse inattendue du moteur de mise à jour "
                   "(202 sans job identifié).")
    job_id = str(view["id"])
    if stale_daemon_detail is not None \
            and not _echoes_flag(view, REBUILD_FLAG):
        # Démon trop ancien : 202 SANS le drapeau restitué — le job est
        # parti comme une update banale et son verdict « déjà à jour »
        # ferait croire à un rebuild. Annulé au mieux ; jamais miroiré ni
        # audité.
        await _cancel_unconfirmed_job(engine, job_id, REBUILD_FLAG)
        raise _stale_daemon_502(stale_daemon_detail)
    # Ligne miroir immédiate : le suivi commence à la première vue du
    # miroir sans attendre son propre cycle de découverte, et l'origine
    # réelle est posée (le miroir, à son tour suivant, ne l'écrase pas).
    row = await db.get(UpdateJob, job_id)
    if row is None:
        row = UpdateJob(**job_from_view(view), origin="ui",
                        triggered_by=admin.username)
        db.add(row)
    else:
        # Le miroir a gagné la course entre le 202 et ce commit : il avait
        # posé origin="cli" (job inconnu de lui au poll précédent) — la
        # soumission UI est l'origine réelle, on la rétablit.
        row.origin = "ui"
        row.triggered_by = admin.username
    try:
        entry = await log_action(
            db, admin.id, audit_action,
            target=str(subject)[:100],
            details=details_fmt.format(slug=subject, job_id=job_id, **fmt),
            request=request, response_status=202)
        if subject != "hub":
            entry.source_app_slug = str(subject)[:50]
        await db.commit()
    except Exception as e:  # noqa: BLE001 — l'audit ne masque pas le 202
        logger.warning(f"audit {audit_action} impossible : {e}")
    # Temps réel (Task 5) : la soumission 202 est une transition — le
    # soumetteur (l'admin qui soumet) et les admins l'apprennent
    # IMMÉDIATEMENT, sans attendre le tour du miroir. Best-effort :
    # jamais une panne d'émission ne masque le 202.
    try:
        await emit_update_job_changed(
            update_job_changed_payload_from_row(row),
            submitter_user_id=admin.id)
    except Exception as e:  # noqa: BLE001 — best-effort
        logger.warning(f"émission {UPDATE_JOB_CHANGED_EVENT} (soumission) "
                       f"impossible : {e}")
    return UpdateJobView.from_row(row)


# ── Centre : indice de retour manuel, retour manuel, Hub, statut (L4) ───────


# Kinds dont un job réussi, dernier du sujet, ouvre le retour manuel : un
# rollback réussi en dernier ne rouvre PAS (ruling mainteneur — un
# rollback n'est pas re-annulable), un échec non plus.
ROLLBACK_CAPABLE_KINDS = frozenset({"app", "hub"})


async def _last_terminal_job(db: AsyncSession, subject: str) -> UpdateJob | None:
    """Le DERNIER job terminal du sujet, tous kinds confondus — la seule
    source de l'indice de retour manuel est le MIROIR (jamais le moteur,
    jamais une vue éphémère) ; même ordre que GET /jobs (created_at puis
    id décroissants — le moteur refuse les jobs simultanés d'un sujet,
    la file est série)."""
    return (await db.execute(
        select(UpdateJob)
        .where(UpdateJob.subject == subject,
               UpdateJob.state.in_(TERMINAL_STATES))
        .order_by(UpdateJob.created_at.desc().nulls_last(),
                  UpdateJob.id.desc())
        .limit(1))).scalars().first()


def _rollback_open(row: UpdateJob | None) -> bool:
    """Le ruling du retour manuel sur le dernier job terminal du sujet :
    ``succeeded`` ∧ kind ∈ {app, hub} ∧ ``restore_point`` conservé. Le
    moteur, LUI, garde la foi au moment de la soumission : il refuse en
    400/409 si le point a disparu du disque (garde disque, purged par la
    prochaine mise à jour réussie)."""
    return bool(
        row is not None
        and row.state == "succeeded"
        and row.kind in ROLLBACK_CAPABLE_KINDS
        and (row.restore_point or "").strip())


def _rollback_target(row: UpdateJob) -> str | None:
    """La version d'origine du sujet — celle que le retour manuel
    restaurera : le « from » du champ ``versions`` du job réussi, sinon
    le ``from_version`` de son verdict ; absente (installation : l'app
    n'existait pas avant) → None, l'UI n'invente pas."""
    versions = row.versions if isinstance(row.versions, dict) else {}
    verdict = row.verdict if isinstance(row.verdict, dict) else {}
    for candidate in (versions.get("from"), verdict.get("from_version")):
        if isinstance(candidate, str) and candidate.strip():
            return candidate
    return None


@router.get("/apps/{slug}")
async def app_rollback_status(
    slug: str,
    _: User = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> RollbackStatusView:
    """L'indice « retour manuel » d'un sujet du centre — {"can_rollback",
    "rollback_target"} — lu du MIROIR (le moteur n'est JAMAIS parlé pour
    une relecture, même règle que GET /jobs) : le DERNIER job terminal du
    sujet, tous kinds confondus, décide (ruling mainteneur, cf.
    ``_rollback_open``).

    404 app inconnue du Hub (même refus que les autres routes
    /apps/{slug}) — « hub » excepté : sujet du miroir sans fiche, la
    carte Hub du centre lit la même route. Le moteur fait foi à la
    soumission : un job actif n'occulte pas le dernier terminal (l'indice
    reste vrai, la file série refusera le 409), un point disparu du
    disque refusera le rollback.
    """
    if slug != "hub":
        found = await db.execute(
            select(Application).where(Application.slug == slug))
        if found.scalars().first() is None:
            raise HTTPException(
                status_code=404,
                detail=f"Application « {slug} » inconnue du Hub.")
    row = await _last_terminal_job(db, slug)
    if not _rollback_open(row):
        return RollbackStatusView(can_rollback=False, rollback_target=None)
    return RollbackStatusView(can_rollback=True,
                              rollback_target=_rollback_target(row))


@router.post("/apps/{slug}/rollback", status_code=202)
async def rollback_app_update(
    slug: str,
    request: Request,
    body: RollbackRequest = RollbackRequest(),
    current_admin: User = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
):
    """Retour manuel de la dernière mise à jour réussie du sujet — le
    moteur rejoue sa restauration éprouvée (base, .env, images) depuis le
    point conservé du job d'origine.

    (1) 404 app inconnue du Hub — « hub » excepté : sujet du miroir sans
    fiche, la carte Hub du centre soumet sur la MÊME route que le GET lit
    (l'exemption manquante rendait le bouton mort : 404 garanti) ; (2) 409
    sans confirmation explicite ({"confirm": true} — cf.
    ``RollbackRequest``) ; (3) 409 sans point conservé, détecté VIA LE
    MIROIR (``_rollback_open`` sur le dernier job terminal : le Hub ne
    soumet pas un retour qu'il sait impossible) ; (4) job
    ``kind=rollback`` soumis au moteur avec
    ``restore_of=<job-id d'origine>`` — le moteur refuse en 400/409 si ce
    job est inconnu de lui ou sans point sur le disque : restitué tel
    quel, jamais un 502 ; (5) sur 202 : ligne miroir immédiate
    (``origin="ui"``, ``triggered_by`` = l'admin) + audit
    ``manual_rollback_requested`` citant le point choisi et le job
    d'origine, et la vue rendue est celle du miroir.
    """
    if slug != "hub":
        found = await db.execute(
            select(Application).where(Application.slug == slug))
        if found.scalars().first() is None:
            raise HTTPException(
                status_code=404,
                detail=f"Application « {slug} » inconnue du Hub.")
    if not body.confirm:
        raise HTTPException(
            status_code=409,
            detail="Confirmation absente : le retour manuel exige "
                   '{"confirm": true}.')
    row = await _last_terminal_job(db, slug)
    if not _rollback_open(row):
        raise HTTPException(
            status_code=409,
            detail="Aucun point de restauration conservé pour ce sujet : "
                   "le retour manuel n'est pas possible (le dernier job "
                   "terminal n'est pas une mise à jour réussie avec point "
                   "conservé).")
    origin_id = str(row.id)
    restore_point = str(row.restore_point)
    return await _submit_and_track(
        request, current_admin, db, slug,
        {"restore_of": origin_id},
        "app {slug} job {job_id} restore_of={restore_of} "
        "point={point}",
        kind="rollback", audit_action="manual_rollback_requested",
        restore_of=origin_id, point=restore_point)


@router.post("/hub", status_code=202)
async def submit_hub_update(
    request: Request,
    current_admin: User = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
):
    """Soumet la mise à jour du Hub au moteur — même flux que les apps
    (``awaiting_approval`` → plan → approbation → suivi), SANS résolution
    d'identité (le sujet « hub » est mis à jour par le méta du parc, le
    moteur le sait) : job ``kind=hub``, ``subject="hub"``, SANS
    auto-approbation (décision 7 : plan puis confirmation — l'ancien
    bouton auto-approuvait). 202 → vue du miroir + audit
    ``update_job_triggered`` cible « hub » (SANS source_app_slug) ;
    409/400/404 restitués tels quels, hors contrat → 502, les trois 503
    comme partout.
    """
    return await _submit_and_track(
        request, current_admin, db, "hub", {},
        "hub dry_run=False job {job_id}", kind="hub")


# Cache mémoire du statut du parc (TTL 300 s, patron tags.py) : ouvrir
# le centre paie le cycle fetch du moteur UNE fois par TTL au lieu d'à
# chaque page (spec 2026-12-10). La fraîcheur voyage par le header
# ``X-Updates-Cache: hit|miss|refresh`` — le corps reste le passthrough
# strict du moteur. ``?refresh=1`` purge puis refetch (forwardé au
# démon) ; les erreurs moteur ne sont JAMAIS stockées (une factory qui
# lève ne remplit pas le TTLCache) : 503/502 restent verbalisés en
# direct.
_STATUS_CACHE = TTLCache(300)


def _status_factory(refresh: bool) -> Callable[[], Awaitable[dict]]:
    """Le flux moteur actuel, inchangé, encapsulé pour le TTLCache :
    client construit par appel (jeton lu ici), ``?refresh=1`` forwardé
    au démon tel quel — le cache Hub n'altère JAMAIS les params moteur.
    Lève EngineUnreachable/EngineError : rien n'est stocké, la route
    verbalise comme avant."""
    async def _fetch() -> dict:
        engine = _engine_for_request()
        return await engine._view(
            "/update/status", params={"refresh": "1"} if refresh else None)

    return _fetch


@router.get("/status")
async def update_park_status(
    refresh: bool = False,
    _: User = Depends(get_current_admin),
) -> Response:
    """Le statut du parc — passthrough du moteur (``/update/status`` :
    version courante → cible du méta et de chaque composant,
    ``update_available``, état git) : la carte Hub du centre et le badge
    navbar « mise à jour disponible ». Seule route de statut du parc
    depuis le retrait de l'interface legacy (livraison 4).

    Cache Hub TTL 300 s (spec 2026-12-10) : hit → réponse cachée (header
    ``hit``, corps identique) ; miss/expiration → fetch moteur puis
    stockage (header ``miss``) ; ``?refresh=1`` → purge du cache Hub ET
    fetch — le param reste forwardé tel quel au moteur, qui ignore son
    propre cache TTL (header ``refresh``). STRICT — pas de repli
    ``{"service": "unreachable"}`` de l'ancienne route : les 503 (jeton
    absent, jeton inutilisable, moteur injoignable) sont verbalisés EN
    DIRECT et jamais servis du cache, le centre dégrade l'affichage mais
    ne présente jamais un état inventé comme un état du parc ; un code
    hors contrat reste un 502 verbalisable (restitué sans header, hors
    cache).
    """
    if refresh:
        _STATUS_CACHE.invalidate("park")
        header = "refresh"
    else:
        found, cached = _STATUS_CACHE.get("park")
        if found:
            return JSONResponse(content=cached,
                                headers={"X-Updates-Cache": "hit"})
        header = "miss"
    try:
        payload = await _STATUS_CACHE.get_or_set(
            "park", _status_factory(refresh))
    except EngineUnreachable as e:
        raise _unreachable_503(e)
    except EngineError as e:
        return _engine_fault(e)
    return JSONResponse(content=payload,
                        headers={"X-Updates-Cache": header})


# ── Installation d'une app du catalogue ─────────────────────────────────────


def _install_values(app: Application, allocation,
                    settings) -> dict[str, str]:
    """Les valeurs de la transaction d'installation — NON secrètes, toute
    décision reste celle du Hub (« le HUB décide, l'app suit »).

    Logique de ``host_commands.build_env_values`` (ports de la fiche,
    frontend HTTPS = frontend + 1) et de l'allocation de ports liée au
    slug ; le nom vient de la fiche. Le moteur complète le reste (HOST_UID,
    secrets générés à la création, variantes de clés .env — tâche 1) :
    le Hub n'en fournit JAMAIS. ``APP_SUBNET`` n'y entre que si alloué.
    """
    hub_host = settings.get_hub_host()
    base = build_env_values(app.slug, allocation.api_port,
                            allocation.frontend_port, hub_host)
    values = {
        "APP_SLUG": base["APP_SLUG"],
        "APP_NAME": app.name,
        "API_PORT": base["API_PORT"],
        "FRONTEND_PORT": base["FRONTEND_PORT"],
        "FRONTEND_HTTPS_PORT": base["FRONTEND_HTTPS_PORT"],
        "HUB_HOST": base["HUB_HOST"],
        "HUB_URL": f"http://{hub_host}:{settings.hub_api_port}",
        "HOST_IP": hub_host,
        "HUB_API_PORT": str(settings.hub_api_port),
    }
    if allocation.subnet:
        values["APP_SUBNET"] = allocation.subnet
    return values


@router.post("/apps/{slug}/install", status_code=202)
async def install_app_from_catalog(
    slug: str,
    request: Request,
    current_admin: User = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
):
    """Installe une app du catalogue en UNE transaction serveur.

    (1) 404 app inconnue du Hub ; refus 422 ``{"message", "reason_key"}`` :
    dépôt absent de la fiche (``no_repo_url``), atelier (``workshop_app``),
    distante (``remote_app``), non gérée (``unmanaged``) ou dossier
    ``APPS/<slug>`` déjà présent (``folder_exists`` — une installation ne
    reprend jamais un dossier existant : passez par la mise à jour) — tous
    AVANT tout effet de bord ; (2) la fiche qui attendait l'approbation est
    approuvée PUIS commitée AVANT l'appel au moteur (l'installation vaut
    approbation, audit ``app_approved_install``) ; (3) ``values`` non
    secrètes (ports alloués de la fiche, nom, adresses du Hub — cf.
    ``_install_values``) et identité déduite de la fiche — l'app n'est pas
    encore sur le disque, rien à résoudre ; (4) POST /jobs mode ``install``
    : 202 → ligne miroir immédiate (origin="ui") + audit
    ``update_job_triggered``, 409/400/404 restitués tels quels (ni miroir
    ni audit), hors contrat → 502, les deux 503 (jeton absent / moteur
    injoignable) distincts.
    """
    found = await db.execute(
        select(Application).where(Application.slug == slug))
    app = found.scalars().first()
    if app is None:
        raise HTTPException(
            status_code=404,
            detail=f"Application « {slug} » inconnue du Hub.")
    if not (app.git_repo_url or "").strip():
        return _refuse(
            "no_repo_url",
            "cette app n'a pas de dépôt Git sur sa fiche : ajoutez l'URL du "
            "dépôt avant de lancer l'installation")
    if app.is_workshop:
        return _refuse("workshop_app",
                       "cette app est un atelier : terminez ou publiez "
                       "l'atelier avant de la réinstaller")
    if app.is_remote:
        return _refuse("remote_app",
                       "app hébergée sur un serveur distant : installez-la "
                       "depuis ce serveur, pas depuis le Hub")
    if app.is_unmanaged:
        return _refuse("unmanaged",
                       "app non gérée (launcher-only) : elle ne s'installe "
                       "pas depuis le catalogue")
    app_dir = get_apps_dir() / slug
    if app_dir.exists():
        return _refuse(
            "folder_exists",
            f"le dossier APPS/{slug} existe déjà sur l'hôte : l'installation "
            "ne reprend jamais un dossier existant (utilisez la mise à jour)")
    # L'installation VAUT approbation : posée et commitée AVANT l'appel au
    # moteur — une transaction serveur ne laisse jamais la fiche à moitié
    # approuvée, et l'audit ne retarde pas l'approbation.
    if app.approval_status != ApprovalStatus.approved:
        app.approval_status = ApprovalStatus.approved
        app.approved_at = utcnow()
        await db.commit()
        try:
            entry = await log_action(
                db, current_admin.id, "app_approved_install",
                target=str(slug)[:100],
                details=f"app {slug} approuvée à l'installation",
                request=request)
            entry.source_app_slug = str(slug)[:50]
            await db.commit()
        except Exception as e:  # noqa: BLE001 — l'audit ne bloque pas l'appel
            logger.warning(f"audit app_approved_install impossible : {e}")
    # Ports de la fiche : l'allocation (slug, host) du Hub, idempotente —
    # lue si elle existe (catalogue), créée sinon (fiche ancienne).
    settings = get_settings()
    allocation, _reused = await allocate_ports_for_app(
        db, slug, settings.get_hub_host(), settings)
    values = _install_values(app, allocation, settings)
    # Identité déduite de la fiche : l'app n'est PAS encore sur le disque,
    # il n'y a rien à résoudre (contrairement à la mise à jour) — le dossier
    # sera créé par le moteur à ce chemin exact.
    identity = {
        "folder": slug,
        "compose_project": slug.lower(),
        "remote_url": normalize_github_url(app.git_repo_url),
        "app_slug": slug,
        "path": str(app_dir),
    }
    return await _submit_and_track(
        request, current_admin, db, slug,
        {"mode": "install", "identity": identity, "values": values},
        details_fmt=f"app {{slug}} dry_run=False install job {{job_id}}")


# ── Adoption du parc ────────────────────────────────────────────────────────


@router.post("/adopt")
async def adopt_update_apps(
    request: Request,
    current_admin: User = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> dict:
    """Adopte le parc existant : résout et enregistre l'identité de chaque
    fiche approuvée, locale, gérée et munie d'un dépôt (adoption_scan,
    update_identity) — rend {"adopted": […], "unresolved": […]} et audite
    update_apps_adopted avec les comptes.

    adoption_scan n'écrit pas seul : log_action puis commit font de
    l'adoption une unité de travail complète (fiches d'identité + audit) ;
    si cette écriture échoue, la route répond 500 (rien n'est persisté) —
    jamais un 200 qui prétendrait le succès.
    """
    result = await adoption_scan(db)
    try:
        await log_action(
            db, current_admin.id, "update_apps_adopted", target="update-adopt",
            details=f"adopted={len(result.get('adopted', []))} "
                    f"unresolved={len(result.get('unresolved', []))}",
            request=request, response_status=200)
        await db.commit()
    except Exception as e:  # noqa: BLE001 — erreur de persistance explicite
        # Le commit a échoué : les identités résolues NE sont PAS
        # persistées. Rendre 200 ferait croire à une adoption enregistrée —
        # rollback puis 500 verbalisé, le rapport d'adoption reste dans la
        # réponse (informative, pas un accusé de succès).
        logger.warning(f"persistance de l'adoption impossible : {e}")
        await db.rollback()
        raise HTTPException(
            status_code=500,
            detail={
                "message": "adoption appliquée mais non persistée — "
                           "relancez (erreur d'écriture côté Hub)",
                "report": result,
            }) from e
    return result


# ── Cockpit : métriques serveur de l'hôte (relocat de system_update.py) ─────


system_router = APIRouter(prefix="/api/admin/system", tags=["updates"])


async def _proxy_get_status_or_job(path: str) -> dict:
    """Proxy GET tolérant vers le service hôte (recette vault /status).

    Read-only. Service injoignable (ConnectError/timeout) ⇒ 200
    {"service": "unreachable", "hint": …}. Autre HTTPError / réponse non
    JSON / non-objet / code ≠ 200 ⇒ 502 verbalisable. Timeout
    settings.update_timeout (30 s) : la collecte de statut à froid côté
    hôte (cache TTL 60 s expiré ⇒ git fetch des dépôts) prend ~10 s sur
    le parc réel — un timeout plus court faisait répondre le premier
    appel « unreachable » puis le suivant « ok » (badge instable à
    chaque cycle TTL).

    Aujourd'hui le seul appelant est GET /stats (cockpit) : l'ancien
    trio legacy du même module a disparu avec lui (livraison 4) — le
    helper est conservé tel quel car sa recette (panne ⇒ 200 verbalisé,
    jamais un 503 que le cockpit rejetterait) reste le contrat de la
    route qu'il sert.
    """
    settings = get_settings()
    base_url = settings.update_service_url.rstrip("/")
    token = _read_atelier_token(settings.atelier_service_token_file)
    if not token:
        raise HTTPException(status_code=503, detail=TOKEN_MISSING_DETAIL)
    headers = {"X-Atelier-Token": token}
    try:
        async with httpx.AsyncClient(
                timeout=settings.update_timeout) as http:
            resp = await http.get(f"{base_url}{path}", headers=headers)
    except (httpx.ConnectError, httpx.TimeoutException) as e:
        logger.warning(f"service update hôte injoignable ({path}) : {e}")
        return {"service": "unreachable", "hint": UNREACHABLE_HINT}
    except httpx.HTTPError as e:
        logger.warning(f"erreur HTTP vers le service update hôte : {e}")
        raise HTTPException(
            status_code=502,
            detail="Erreur de communication avec le service update hôte.")
    try:
        payload = resp.json()
    except ValueError:
        logger.warning(f"réponse non JSON du service update hôte "
                       f"(HTTP {resp.status_code})")
        raise HTTPException(
            status_code=502,
            detail="Réponse invalide du service update hôte.")
    if not isinstance(payload, dict):
        logger.warning(f"réponse non-objet du service update hôte "
                       f"(HTTP {resp.status_code})")
        raise HTTPException(
            status_code=502,
            detail="Réponse invalide du service update hôte.")
    # 401/403/409/500 JSON du service : ne JAMAIS présenter un code
    # d'erreur comme un état exploitable — 502 verbalisable.
    if resp.status_code != 200:
        logger.warning(f"code HTTP inattendu du service update hôte "
                       f"({path} : HTTP {resp.status_code})")
        raise HTTPException(
            status_code=502,
            detail="Réponse invalide du service update hôte.")
    return dict(payload)


async def proxy_host_tolerant(path: str) -> dict:
    """Lecture tolérante du service hôte pour les vues admin (Connexions,
    Firewall) — NE LÈVE JAMAIS.

    Enveloppe _proxy_get_status_or_job et traduit tout échec en verdict :
    succès ⇒ {"available": True, "reason": None, "data": <objet du
    service>} ; échec ⇒ {"available": False, "reason": <str>,
    "data": None} avec reason :

    - "unreachable" : le proxy répond « unreachable » (service
      injoignable — ConnectError/timeout) ;
    - "token-missing" : jeton atelier absent côté Hub (503) ;
    - "host-error" : tout autre échec — 502 verbalisé du proxy (réponse
      invalide, code ≠ 200 — 404 d'un service hôte ancien sans la route
      demandée compris).

    L'état hôte est une information de cockpit, jamais une erreur : la
    tuile appelante doit dégrader proprement sur {"available": False}.
    """
    try:
        data = await _proxy_get_status_or_job(path)
    except HTTPException as e:
        if e.status_code == 503:
            return {"available": False, "reason": "token-missing",
                    "data": None}
        return {"available": False, "reason": "host-error", "data": None}
    if data.get("service") == "unreachable":
        return {"available": False, "reason": "unreachable", "data": None}
    return {"available": True, "reason": None, "data": data}


@system_router.get("/stats")
async def system_stats(_: User = Depends(get_current_admin)):
    """Métriques serveur de l'hôte (cockpit admin) — proxy GET
    {base}/stats, tolérant à la panne (cf. _proxy_get_status_or_job).

    URL inchangée malgré la relocation (l'ancien module du même préfixe
    a été supprimé, le cockpit n'a pas bougé). Payload upstream transmis
    tel quel (contrat hubctl : {service, timestamp, uptime_seconds,
    cpu:{percent, cores, load1}, memory:{total_mb, used_mb,
    available_mb, percent, swap_percent}, disk:{path, total_gb, used_gb,
    free_gb, percent}}). Agent injoignable ⇒ 200 {"service":
    "unreachable", "hint"} : les métriques sont une information de
    cockpit, pas une erreur — la tuile correspondante doit dégrader
    proprement.
    """
    return await _proxy_get_status_or_job("/stats")


@system_router.get("/daemon")
async def system_daemon(_: User = Depends(get_current_admin)):
    """Sonde de vivacité du démon hubctl-update (badge cockpit) —
    get_engine().health(), GET /health du moteur SANS jeton.

    Même conduite tolérante que /stats (cf. _proxy_get_status_or_job) :
    la panne est une information de cockpit, jamais une erreur — toujours
    200. Vivace ⇒ {"daemon": "ok", …payload /health} — payload transmis
    tel quel (la shape est celle du moteur, le Hub n'invente aucun champ).
    Injoignable (connexion, timeout, ou jeton atelier absent côté Hub :
    get_engine renonce avant tout échange) ⇒ {"daemon": "unreachable",
    "hint"} — l'état du démon est INCONNU, le hint verbatim dit où
    regarder. Réponse hors contrat (EngineError) ⇒ {"daemon": "error",
    "detail"} verbalisé court, style _off_contract_502 : le corps du
    moteur n'est jamais présenté comme un état exploitable.
    """
    try:
        engine = get_engine()
    except EngineUnreachable:
        return {"daemon": "unreachable", "hint": UNREACHABLE_HINT}
    try:
        payload = await engine.health()
    except EngineUnreachable as e:
        logger.warning(f"sonde daemon : moteur injoignable : {e}")
        return {"daemon": "unreachable", "hint": UNREACHABLE_HINT}
    except EngineError as e:
        logger.warning(f"sonde daemon : réponse hors contrat du moteur "
                       f"(HTTP {e.status})")
        return {"daemon": "error",
                "detail": f"Le moteur de mise à jour a répondu un code "
                          f"hors contrat (HTTP {e.status})."}
    return {"daemon": "ok", **payload}
