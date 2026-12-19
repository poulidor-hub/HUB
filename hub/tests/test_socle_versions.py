# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Tests du module socle_versions — lectures VERSION socle serveur +
APP_SOCLE_VERSION app (parseurs locaux, caches TTL, sans I/O Docker).

Review Focus 1 : .env sans APP_SOCLE_VERSION (apps legacy pré-socle) → None,
aucune erreur. Review Focus 2 : VERSION socle serveur absente → None.
"""
from pathlib import Path

from app import socle_versions


def test_server_socle_version_reads_version_file(tmp_path):
    (tmp_path / "VERSION").write_text("2.50.0\n")
    assert socle_versions.server_socle_version(tmp_path) == "2.50.0"


def test_server_socle_version_absent(tmp_path):
    """Review Focus 2 : install sans la copie socle → None (jamais d'exception)."""
    assert socle_versions.server_socle_version(tmp_path) is None


def test_server_socle_version_garbage(tmp_path):
    (tmp_path / "VERSION").write_text("pas-un-semver\n")
    assert socle_versions.server_socle_version(tmp_path) is None


def test_app_socle_version_reads_env(tmp_path):
    """Review Focus 1 : clé lue dans le .env ; commentaires et lignes sans
    « = » ignorés (mini-KV, clone découplé de _read_env_file)."""
    (tmp_path / ".env").write_text(
        'APP_VERSION=2.44.1\nAPP_SOCLE_VERSION=2.48.1\n# cmt\nSANS_EGAL\n')
    assert socle_versions.app_socle_version(tmp_path) == "2.48.1"


def test_app_socle_version_missing_key(tmp_path):
    """Review Focus 1 : app legacy pré-socle (clé absente) → None, sans erreur."""
    (tmp_path / ".env").write_text("APP_VERSION=2.44.1\n")
    assert socle_versions.app_socle_version(tmp_path) is None


def test_app_socle_version_no_env(tmp_path):
    assert socle_versions.app_socle_version(tmp_path) is None

def test_server_socle_version_rejects_quote_injection(tmp_path):
    """Review fix : un suffixe après [-+.] ne doit pas transporter de guillemets
    (la valeur voyage jusqu'au title HTML du chip — escapeAttr côté front)."""
    (tmp_path / "VERSION").write_text('2.50.0-" onmouseover=alert(1)\n')
    assert socle_versions.server_socle_version(tmp_path) is None
