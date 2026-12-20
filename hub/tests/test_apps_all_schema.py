"""Schéma AppWithUsersAndDocker — champs consommés par le tableau admin (fiche app).

Le tableau de la page Administration ▸ Applications affiche la version et les
badges Atelier / Non gérée : /apps/all doit donc transmettre `version`,
`is_workshop` et `is_unmanaged` (bug historique : présents sur le modèle ORM,
mais abandonnés par from_orm_model_with_docker → toujours false/None côté front).

Enrichissement « split 30/70 » (additif, nullable) : /apps/all embarque aussi
`group` (brief id/name/icon/color) et `approved_at` (horodatage d'approbation).
"""
from datetime import datetime, timezone

from app.models import AppGroup, Application
from app.schemas import AppGroupBrief, AppWithUsersAndDocker


def _make_app(**overrides) -> Application:
    app = Application(
        id=1,
        name="Demo",
        slug="demo",
        description=None,
        icon="bi-box",
        color="#0d6efd",
        api_url="http://demo-api:9001",
        frontend_url="http://demo:4201",
        callback_url=None,
        is_active=True,
        requires_auth=True,
        is_shared_service=False,
        created_at=datetime.now(timezone.utc),
    )
    app.user_roles = []
    for key, value in overrides.items():
        setattr(app, key, value)
    return app


def test_exposes_version_and_workshop_flags():
    app = _make_app(version="1.2.3", is_workshop=True, is_unmanaged=True)
    dto = AppWithUsersAndDocker.from_orm_model_with_docker(app)
    assert dto.version == "1.2.3"
    assert dto.is_workshop is True
    assert dto.is_unmanaged is True


def test_defaults_are_none_false_when_absent():
    app = _make_app()
    dto = AppWithUsersAndDocker.from_orm_model_with_docker(app)
    assert dto.version is None
    assert dto.is_workshop is False
    assert dto.is_unmanaged is False


# ─── Enrichissement « split 30/70 » : group + approved_at ──────────────

def test_group_brief_and_approved_at_exposed():
    """Brief groupe (id/name/icon/color) et approved_at passent dans le DTO."""
    approved = datetime(2026, 12, 20, 10, 0, 0, tzinfo=timezone.utc)
    app = _make_app(approved_at=approved)
    brief = AppGroupBrief(id=12, name="group-x", icon="bi-collection", color="#198754")
    dto = AppWithUsersAndDocker.from_orm_model_with_docker(app, group=brief)
    assert dto.group is not None
    assert (dto.group.id, dto.group.name, dto.group.icon, dto.group.color) == \
        (12, "group-x", "bi-collection", "#198754")
    assert dto.approved_at == approved


def test_group_and_approved_at_default_none():
    """Additif/nullable : absents → None, l'ORM sans approved_at ne casse rien."""
    app = _make_app()
    assert getattr(app, "approved_at", None) is None
    dto = AppWithUsersAndDocker.from_orm_model_with_docker(app)
    assert dto.group is None
    assert dto.approved_at is None


async def test_apps_all_embeds_group_and_approved_at(
    client, admin_token, async_session,
):
    """Bout-en-bout /api/apps/all : l'app groupée porte le brief, l'app hors
    groupe reste null (fixtures 100 % neutres : app-alpha / app-beta / group-x)."""
    group = AppGroup(name="group-x", icon="bi-collection", color="#198754")
    async_session.add(group)
    await async_session.flush()
    approved = datetime(2026, 12, 20, 9, 30, 0, tzinfo=timezone.utc)
    async_session.add_all([
        Application(
            name="App Alpha", slug="app-alpha", icon="bi-box", color="#0d6efd",
            api_url="http://app-alpha-api:9001", frontend_url="http://app-alpha:4201",
            callback_url=None, is_active=True, requires_auth=True,
            group_id=group.id, approved_at=approved,
        ),
        Application(
            name="App Beta", slug="app-beta", icon="bi-box", color="#6c757d",
            api_url="http://app-beta-api:9002", frontend_url="http://app-beta:4202",
            callback_url=None, is_active=True, requires_auth=True,
        ),
    ])
    await async_session.commit()

    resp = await client.get(
        "/api/apps/all",
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert resp.status_code == 200
    by_slug = {a["slug"]: a for a in resp.json()}

    alpha = by_slug["app-alpha"]
    assert alpha["group"] == {
        "id": group.id, "name": "group-x",
        "icon": "bi-collection", "color": "#198754",
    }
    assert alpha["approved_at"] is not None
    assert alpha["approved_at"].startswith("2026-12-20T09:30:00")

    beta = by_slug["app-beta"]
    assert beta["group"] is None
    assert beta["approved_at"] is None
