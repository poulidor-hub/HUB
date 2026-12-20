# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""docker-info — restart_count du conteneur (split 30/70, fiche app).

Le nombre de redémarrages (attrs Docker « RestartCount ») devient un champ
propre de DockerInfoResponse : int si le démon le rapporte, None (jamais 0)
si absent ou non numérique — null-safe, ADDITIF.
"""
from app.routes.apps import _restart_count_from_attrs
from app.schemas import DockerInfoResponse


def _minimal_payload(**overrides) -> dict:
    """Payload minimal pour construire DockerInfoResponse (app absente du
    démon : container_found=False, le reste par défaut)."""
    payload = {
        "app_slug": "svc-x",
        "app_name": "Svc X",
        "app_api_url": "http://svc-x-api:9001",
    }
    payload.update(overrides)
    return payload


# ─── Helper pur (extraction attrs) ─────────────────────────────────────

def test_extracts_restart_count_from_attrs():
    assert _restart_count_from_attrs({"RestartCount": 7}) == 7


def test_missing_attrs_returns_none():
    assert _restart_count_from_attrs({}) is None


def test_non_numeric_returns_none():
    """Null-safe : une valeur non numérique ne casse pas l'endpoint."""
    assert _restart_count_from_attrs({"RestartCount": None}) is None
    assert _restart_count_from_attrs({"RestartCount": "beaucoup"}) is None


# ─── Schéma DockerInfoResponse ─────────────────────────────────────────

def test_schema_defaults_to_none():
    dto = DockerInfoResponse(**_minimal_payload())
    assert dto.restart_count is None


def test_schema_accepts_restart_count():
    dto = DockerInfoResponse(**_minimal_payload(restart_count=3))
    assert dto.restart_count == 3
