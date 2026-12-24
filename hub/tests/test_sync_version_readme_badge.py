# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""`sync_version.py` — le badge de version du README est un dérivé
synchronisé comme les autres (régression du 24/12/2026 : badge à 3.149.5
pour VERSION 3.159.0, aucun outil ne le contrôlant).

Le badge (shields.io, en tête du README) est lu par
`get_version_from_readme_badge`, réécrit par `sync_readme_badge` (appelée
par `sync_all` : `sync` comme `bump`) et contrôlé par `check_versions`
(exit 1 s'il diffère de VERSION).
"""
import sys
from pathlib import Path

import pytest

RACINE = Path(__file__).resolve().parents[2]

# HOST_ONLY : sync_version.py vit à la racine du checkout, jamais copiée
# dans l'image Docker — run hôte uniquement.
if not (RACINE / "sync_version.py").exists():
    pytest.skip("sync_version.py hors image — run hôte", allow_module_level=True)

sys.path.insert(0, str(RACINE))
import sync_version as sv  # noqa: E402


BADGE = "![version](https://img.shields.io/badge/version-{}-blue)"
# Un README minimal : le badge de version, un AUTRE badge shields (qui ne
# doit jamais bouger), du texte où le numéro ne doit pas être réécrit.
README = (
    "# HUB — Hub central\n"
    "\n"
    + BADGE.format("3.9.9") + "\n"
    "\n"
    "![Statut](https://img.shields.io/badge/statut-3.9.9-blue)\n"
    "\n"
    "Portail central. Voir la section 3.9.9 de la doc.\n"
)


@pytest.fixture
def readme(monkeypatch, tmp_path):
    """README.md redirigé vers tmp_path (jamais le fichier du dépôt)."""
    path = tmp_path / "README.md"
    path.write_text(README, encoding="utf-8")
    monkeypatch.setattr(sv, "README_FILE", path)
    return path


def test_get_version_du_badge_du_readme(readme):
    assert sv.get_version_from_readme_badge() == "3.9.9"


def test_badge_absent_du_readme(monkeypatch, tmp_path, capsys):
    path = tmp_path / "README.md"
    path.write_text("# HUB\n\nPas de badge ici.\n", encoding="utf-8")
    monkeypatch.setattr(sv, "README_FILE", path)
    assert sv.get_version_from_readme_badge() is None
    # Sans badge : rien à réécrire, pas d'échec (convention INTEGRATION et
    # CHANGELOG : un dérivé absent n'est pas une incohérence) — mais la
    # sortie le dit, et le fichier n'est pas touché.
    assert sv.sync_readme_badge("3.10.0") is False
    assert "introuvable" in capsys.readouterr().out
    assert path.read_text(encoding="utf-8") == "# HUB\n\nPas de badge ici.\n"


def test_sync_readme_badge_ne_reecrit_que_le_badge(readme, capsys):
    assert sv.sync_readme_badge("3.10.0") is True
    content = readme.read_text(encoding="utf-8")
    assert BADGE.format("3.10.0") in content
    # L'autre badge shields et le texte sont intacts (seul le badge de
    # version porte la version).
    assert "https://img.shields.io/badge/statut-3.9.9-blue" in content
    assert "section 3.9.9" in content
    assert content == README.replace(BADGE.format("3.9.9"),
                                     BADGE.format("3.10.0"))
    # Idempotent.
    assert sv.sync_readme_badge("3.10.0") is False
    assert readme.read_text(encoding="utf-8") == content


def _derivats(monkeypatch, tmp_path, version, readme_badge):
    """VERSION + tous les dérivés au même numéro, sauf le badge README."""
    (tmp_path / "VERSION").write_text(version + "\n")
    (tmp_path / "INTEGRATION.md").write_text(
        f"**Version** : {version}\n**Dernière mise à jour** : 1er janvier 2026\n")
    (tmp_path / "CHANGELOG.md").write_text(f"## [{version}] - 1er janvier 2026\n")
    (tmp_path / "index.html").write_text(
        f'<link href="css/style.css?v={version}">\n'
        f'<small class="navbar-version text-muted" id="navbarVersionBadge">'
        f'v{version}</small>\n')
    (tmp_path / "README.md").write_text(README.replace(
        BADGE.format("3.9.9"), BADGE.format(readme_badge)))
    for attr, name in (("VERSION_FILE", "VERSION"),
                       ("INTEGRATION_FILE", "INTEGRATION.md"),
                       ("CHANGELOG_FILE", "CHANGELOG.md"),
                       ("INDEX_HTML_FILE", "index.html"),
                       ("README_FILE", "README.md")):
        monkeypatch.setattr(sv, attr, tmp_path / name)


def test_check_signale_un_badge_readme_en_retard(monkeypatch, tmp_path,
                                                 capsys):
    """Badge README ≠ VERSION → check échoue (exit 1) et le nomme."""
    _derivats(monkeypatch, tmp_path, "3.10.0", readme_badge="3.9.9")
    assert sv.check_versions() is False
    out = capsys.readouterr().out
    assert "README.md (3.9.9) != VERSION (3.10.0)" in out


def test_check_passe_badge_readme_synchronise(monkeypatch, tmp_path):
    _derivats(monkeypatch, tmp_path, "3.10.0", readme_badge="3.10.0")
    assert sv.check_versions() is True


def test_sync_all_synchronise_le_badge_readme(monkeypatch, tmp_path, capsys):
    """`sync` (comme `bump`, qui appelle sync_all) réécrit le badge."""
    _derivats(monkeypatch, tmp_path, "3.10.0", readme_badge="3.9.9")
    sv.sync_all("3.10.0")
    assert BADGE.format("3.10.0") in (tmp_path / "README.md").read_text(
        encoding="utf-8")
    assert sv.check_versions() is True


def test_badge_du_readme_du_depot_egale_version():
    """Le dépôt lui-même : le badge du README vaut VERSION (le contrôle
    que `python3 sync_version.py check` oppose désormais à chaque release)."""
    assert sv.get_version_from_readme_badge() == sv.read_version()
