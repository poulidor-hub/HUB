# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""`scripts/build_index.py extract` — garde-fou de la commande qui découpe
un fichier à marqueurs en partials (régression du 24/12/2026 : avec DEUX
fragments encore en ligne ou plus, la boucle effaçait `lines[oi + 1:ci]`
avec des indices périmés — le marqueur de fin du second fragment et une
ligne de chrome disparaissaient, code de sortie 0).

Chaque test pilote le VRAI script en sous-processus (stdlib seule) sur un
bac à sable : `--index` et `--partials-dir` visent tmp_path, rien n'est
écrit dans le dépôt. Le cycle complet est prouvé à chaque fois : extract →
la page est collapsée EXACTEMENT aux deux lignes de marqueurs, chaque
partial porte son contenu verbatim, `build` reproduit la page d'avant
extraction à l'octet près (hors lignes de marqueurs — l'assemblage
remplace chaque paire de marqueurs par le contenu du fragment, même
invariant que frontend/tests/test_index_fragments.mjs) et `check` sort 0.
"""

import re
import subprocess
import sys
from pathlib import Path

import pytest

RACINE = Path(__file__).resolve().parents[2]
SCRIPT = RACINE / "scripts" / "build_index.py"

# HOST_ONLY : le script vit à la racine du checkout, jamais copié dans
# l'image Docker — run hôte uniquement.
if not SCRIPT.exists():
    pytest.skip("scripts/build_index.py hors image — run hôte",
                allow_module_level=True)

# Une ligne de marqueur (ouverture ou fermeture) : la seule chose que
# l'assemblage retire à la page d'avant extraction.
MARQUEUR_RE = re.compile(r"^\s*<!--\s*@hub:(?:end)?fragment\b.*-->\s*$\n?")


def sans_marqueurs(page: str) -> str:
    """La page assemblée attendue : la page d'avant extraction, moins ses
    lignes de marqueurs."""
    return "".join(l for l in page.splitlines(keepends=True)
                   if not MARQUEUR_RE.match(l))


def run(index: Path, partials: Path, *args: str) -> subprocess.CompletedProcess:
    """Le script réel, en sous-processus, sur un bac à sable."""
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--index", str(index),
         "--partials-dir", str(partials), *args],
        capture_output=True, text=True, timeout=60)


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="")


def extract_cycle(page: str, expected_skeleton: str,
                  expected_partials: dict[str, str], tmp_path: Path,
                  expected_assembled: str | None = None) -> None:
    """extract → squelette exact, partials verbatims, build ≡ page, check = 0.

    `expected_assembled` : la page que `build` doit recomposer (défaut : la
    page d'avant extraction, hors lignes de marqueurs)."""
    index = tmp_path / "index.html"
    partials = tmp_path / "partials"
    write(index, page)

    r = run(index, partials, "extract")
    assert r.returncode == 0, r.stderr
    # Le fichier est collapsé EXACTEMENT aux deux lignes de marqueurs :
    # ni marqueur de fin ni ligne de chrome ne manque.
    assert index.read_text(encoding="utf-8") == expected_skeleton, (
        "extract a corrompu le fichier source :\n"
        + index.read_text(encoding="utf-8"))
    for name, content in expected_partials.items():
        assert (partials / f"{name}.html").read_text(encoding="utf-8") \
            == content, name

    # L'assemblage du squelette + partials reproduit la page d'origine
    # (moins ses lignes de marqueurs).
    built = run(index, partials, "build")
    assert built.returncode == 0, built.stderr
    assert built.stdout == (sans_marqueurs(page) if expected_assembled is None
                            else expected_assembled)
    assert run(index, partials, "check").returncode == 0


def test_extract_trois_fragments_en_ligne_en_un_passe(tmp_path: Path):
    """Trois fragments encore en ligne, séparés par du chrome : chacun est
    extrait verbatim et le fichier ne garde que ses paires de marqueurs —
    le chrome (entre les fragments, après le dernier) est intact."""
    page = (
        "<!doctype html>\n"
        "<title>Démo</title>\n"
        "<body>\n"
        "<!-- @hub:fragment alpha -->\n"
        "<p>alpha 1</p>\n"
        "<p>alpha 2</p>\n"
        "<!-- @hub:endfragment alpha -->\n"
        "<div>chrome entre les deux</div>\n"
        "<!-- @hub:fragment beta -->\n"
        "<section>\n"
        "  <p>beta</p>\n"
        "</section>\n"
        "<!-- @hub:endfragment beta -->\n"
        "<footer>chrome final</footer>\n"
        "<!-- @hub:fragment gamma -->\n"
        "<span>gamma</span>\n"
        "<!-- @hub:endfragment -->\n"
        "<script>console.info(\"fin\")</script>\n"
        "</body>\n"
    )
    skeleton = (
        "<!doctype html>\n"
        "<title>Démo</title>\n"
        "<body>\n"
        "<!-- @hub:fragment alpha -->\n"
        "<!-- @hub:endfragment alpha -->\n"
        "<div>chrome entre les deux</div>\n"
        "<!-- @hub:fragment beta -->\n"
        "<!-- @hub:endfragment beta -->\n"
        "<footer>chrome final</footer>\n"
        "<!-- @hub:fragment gamma -->\n"
        "<!-- @hub:endfragment -->\n"
        "<script>console.info(\"fin\")</script>\n"
        "</body>\n"
    )
    extract_cycle(page, skeleton, {
        "alpha": "<p>alpha 1</p>\n<p>alpha 2</p>\n",
        "beta": "<section>\n  <p>beta</p>\n</section>\n",
        "gamma": "<span>gamma</span>\n",
    }, tmp_path)


@pytest.mark.parametrize("lignes_alpha", [1, 2, 3, 5],
                         ids=["1-ligne", "2-lignes", "3-lignes", "5-lignes"])
def test_extract_deux_fragments_tailles_variables(tmp_path: Path,
                                                   lignes_alpha: int):
    """Deux fragments en ligne de tailles quelconques : l'effacement du
    premier décale les indices du second — le résultat doit être le même
    quelle que soit la taille (la régression donnait, selon la taille, un
    marqueur de fin effacé, une ligne de chrome effacée, ou un second
    fragment non collapsé)."""
    alpha = "".join(f"<p>a{i}</p>\n" for i in range(lignes_alpha))
    page = (
        "<main>\n"
        "<!-- @hub:fragment alpha -->\n" + alpha +
        "<!-- @hub:endfragment alpha -->\n"
        "<p>chrome</p>\n"
        "<!-- @hub:fragment beta -->\n"
        "<p>b</p>\n"
        "<p>b2</p>\n"
        "<!-- @hub:endfragment beta -->\n"
        "<p>chrome final</p>\n"
        "</main>\n"
    )
    skeleton = (
        "<main>\n"
        "<!-- @hub:fragment alpha -->\n"
        "<!-- @hub:endfragment alpha -->\n"
        "<p>chrome</p>\n"
        "<!-- @hub:fragment beta -->\n"
        "<!-- @hub:endfragment beta -->\n"
        "<p>chrome final</p>\n"
        "</main>\n"
    )
    extract_cycle(page, skeleton, {"alpha": alpha, "beta": "<p>b</p>\n<p>b2</p>\n"},
                  tmp_path)


def _avec_ancien(tmp_path: Path) -> Path:
    """Le bac à sable avec le partial « ancien » déjà extrait."""
    write(tmp_path / "partials" / "ancien.html", "<p>ancien, conservé</p>\n")
    return tmp_path


def test_extract_melange_deja_collapset_et_en_ligne(tmp_path: Path):
    """Un fragment déjà collapsé (partial existant, conservé) suivi de deux
    fragments en ligne : les deux sont extraits, le partial existant n'est
    pas écrasé, le fichier reste exact."""
    page = (
        "<!-- @hub:fragment ancien -->\n"
        "<!-- @hub:endfragment ancien -->\n"
        "<!-- @hub:fragment neuf-un -->\n"
        "<p>un</p>\n"
        "<!-- @hub:endfragment neuf-un -->\n"
        "<hr>\n"
        "<!-- @hub:fragment neuf-deux -->\n"
        "<p>deux</p>\n"
        "<!-- @hub:endfragment neuf-deux -->\n"
    )
    skeleton = (
        "<!-- @hub:fragment ancien -->\n"
        "<!-- @hub:endfragment ancien -->\n"
        "<!-- @hub:fragment neuf-un -->\n"
        "<!-- @hub:endfragment neuf-un -->\n"
        "<hr>\n"
        "<!-- @hub:fragment neuf-deux -->\n"
        "<!-- @hub:endfragment neuf-deux -->\n"
    )
    extract_cycle(page, skeleton, {
        "ancien": "<p>ancien, conservé</p>\n",
        "neuf-un": "<p>un</p>\n",
        "neuf-deux": "<p>deux</p>\n",
    }, _avec_ancien(tmp_path), expected_assembled=(
        # La page recomposée : le contenu du partial conservé ouvre la page.
        "<p>ancien, conservé</p>\n<p>un</p>\n<hr>\n<p>deux</p>\n"))


def test_extract_imbrique_dans_un_partial(tmp_path: Path):
    """Profondeur 2 : `extract` sur un partial conteneur (le cas
    d'usage réel — `--index frontend/partials/admin.html`) avec DEUX
    panneaux encore en ligne ; puis `check` depuis la page racine."""
    partials = tmp_path / "partials"
    index = tmp_path / "index.html"
    conteneur = (
        "<section id=\"admin\">\n"
        "<!-- @hub:fragment admin-tab-un -->\n"
        "<div>panneau un</div>\n"
        "<!-- @hub:endfragment admin-tab-un -->\n"
        "<nav>chrome du conteneur</nav>\n"
        "<!-- @hub:fragment admin-tab-deux -->\n"
        "<div>panneau deux</div>\n"
        "<p>deuxième ligne</p>\n"
        "<!-- @hub:endfragment admin-tab-deux -->\n"
        "</section>\n"
    )
    write(index, "<!-- @hub:fragment admin -->\n"
                 "<!-- @hub:endfragment admin -->\n")
    write(partials / "admin.html", conteneur)

    r = run(partials / "admin.html", partials, "extract")
    assert r.returncode == 0, r.stderr
    assert (partials / "admin.html").read_text(encoding="utf-8") == (
        "<section id=\"admin\">\n"
        "<!-- @hub:fragment admin-tab-un -->\n"
        "<!-- @hub:endfragment admin-tab-un -->\n"
        "<nav>chrome du conteneur</nav>\n"
        "<!-- @hub:fragment admin-tab-deux -->\n"
        "<!-- @hub:endfragment admin-tab-deux -->\n"
        "</section>\n"), "extract a corrompu le partial conteneur"
    assert (partials / "admin-tab-un.html").read_text(encoding="utf-8") \
        == "<div>panneau un</div>\n"
    assert (partials / "admin-tab-deux.html").read_text(encoding="utf-8") \
        == "<div>panneau deux</div>\n<p>deuxième ligne</p>\n"
    built = run(index, partials, "build")
    assert built.returncode == 0, built.stderr
    assert built.stdout == sans_marqueurs(conteneur)
    assert run(index, partials, "check").returncode == 0
