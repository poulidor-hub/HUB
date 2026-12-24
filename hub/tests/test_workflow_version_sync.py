# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Le job CI ``version-sync`` (.github/workflows/test.yml) garde ce qu'il doit
garder (conception T3, task-12 §3.2 : C2/C3 inline bloquants, C4/C6
informationnels en cette vague, contrôle natif ``sync_version.py check``).

Un workflow YAML qui perd une étape (refonte, réindentation) rend ce test
rouge avant que la CI ne démarre sur un contrôle affaibli. Lecture de texte
brute : aucune dépendance YAML, le fichier reste exécutable partout — sauf
dans l'image Docker : `.github/` n'y est pas (contexte de build `./hub`,
non copié par `make test-docker`), le module s'y ignore (run hôte).
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

RACINE = Path(__file__).resolve().parents[2]
WORKFLOW = RACINE / ".github" / "workflows" / "test.yml"

# HOST_ONLY : le workflow vit à la racine du checkout, jamais dans l'image
# Docker — run hôte uniquement (même convention que test_compose_socket_proxy).
if not WORKFLOW.is_file():
    pytest.skip(".github/workflows/test.yml hors image — run hôte",
                allow_module_level=True)


def _job_version_sync() -> str:
    """Le bloc YAML du job ``version-sync`` (de sa clé au job suivant)."""
    texte = WORKFLOW.read_text(encoding="utf-8")
    m = re.search(r"(?ms)^  version-sync:\n.*?(?=^  \w|\Z)", texte)
    assert m, "le job « version-sync » a disparu de .github/workflows/test.yml"
    return m.group(0)


def test_le_job_version_sync_existe() -> None:
    assert WORKFLOW.is_file(), ".github/workflows/test.yml absent"
    assert "version-sync:" in WORKFLOW.read_text(encoding="utf-8")


def test_c2_tete_du_changelog_egale_version_bloquant() -> None:
    job = _job_version_sync()
    assert "Tête du CHANGELOG = VERSION (C2)" in job
    pas_c2 = job.split("Tête du CHANGELOG")[1].split("- name: Entrée")[0]
    # Le PREMIER en-tête seulement (la position compte, pas la présence)…
    assert "head -n1" in pas_c2
    # … et bloquant.
    assert "exit 1" in pas_c2


def test_c3_placeholder_bloquant() -> None:
    job = _job_version_sync()
    assert "Entrée de tête rédigée (C3)" in job
    assert "À compléter" in job and "créée automatiquement par" in job


def test_c4_ordre_informationnel() -> None:
    job = _job_version_sync()
    bloc = job.split("Ordre du CHANGELOG (C4, informationnel)")[1]
    assert "exit 1" not in bloc.split("Badge README")[0], \
        "C4 ne doit pas être bloquant tant que l'historique comporte des inversions"


def test_c6_badge_informationnel() -> None:
    job = _job_version_sync()
    assert "Badge README = VERSION (C6, informationnel)" in job


def test_controle_natif_sync_version_check() -> None:
    job = _job_version_sync()
    assert "python3 sync_version.py check" in job
