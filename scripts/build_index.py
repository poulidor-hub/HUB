#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Assembleur de frontend/public/index.html — découpage « par assemblage ».

index.html (5 000+ lignes, 7 vues, 41 modales) est découpé progressivement
en fragments, à raison d'une vue par tranche (décision mainteneur du
23/12/2026, vague 1 : vue Audit). Un fragment est délimité par DEUX lignes
de marqueurs — des commentaires HTML seuls sur leur ligne :

    <!-- @hub:fragment <nom> -->
    <!-- @hub:endfragment <nom> -->

Le contenu du fragment vit dans frontend/partials/<nom>.html ; index.html ne
garde que les deux lignes de marqueurs. L'assemblage (`build`) replace chaque
paire de marqueurs par le contenu du fragment correspondant : la page
assemblée est identique octet pour octet à la page d'avant extraction
(fidélité prouvée par sha256 dans frontend/tests/test_index_fragments.mjs).

Sous-commandes
--------------
extract    index.html → partials. Écrit frontend/partials/<nom>.html avec le
           contenu trouvé entre les marqueurs (verbatim) puis collapse
           index.html aux deux lignes de marqueurs. Idempotent : un fragment
           déjà collapsé est ignoré (le partial existant n'est pas écrasé).
build      partials → index.html. Produit la page complète assemblée :
           stdout par défaut, --output PATH pour écrire ailleurs, --in-place
           pour réécrire index.html. Sans fragment : copie à l'identique.
check      Sortie 1 si index.html ≠ build(partials) — comparaison « hors
           lignes de marqueurs » : marqueurs mal formés ou appariés de près,
           partial manquant ou vide, assemblage impossible, écart structurel
           entre le squelette et l'assemblage. Sortie 0 sinon.

Workflow release (validation mainteneur du 23/12/2026)
------------------------------------------------------
Après merge sur main et AVANT push, assembler la page servie :

    python3 scripts/build_index.py build --in-place

Idempotent : sans marqueurs (page déjà assemblée), aucune écriture. Pendant
les tranches (branche de dev), index.html reste au squelette + partials :
ne pas servir le squelette tel quel. La vérification de fidélité au fichier
d'avant extraction est épinglée par sha256 dans le test
frontend/tests/test_index_fragments.mjs (à mettre à jour délibérément à
chaque nouvelle tranche, procédure documentée dans son en-tête).

Standards uniquement (aucune dépendance). Fidélité octet : le fichier est
traité en lignes à fins de ligne préservées (LF comme CRLF).
"""

import argparse
import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_INDEX = REPO_ROOT / "frontend" / "public" / "index.html"
DEFAULT_PARTIALS = REPO_ROOT / "frontend" / "partials"

# Marqueurs : commentaires HTML seuls sur leur ligne. Le nom du fragment est
# obligatoire à l'ouverture, facultatif à la fermeture (mais vérifié s'il est
# présent). Nom : alphanumérique + - + _, pas commençant par un chiffre.
OPEN_RE = re.compile(r"^\s*<!--\s*@hub:fragment\s+([A-Za-z][A-Za-z0-9_-]*)\s*-->\s*$")
END_RE = re.compile(r"^\s*<!--\s*@hub:endfragment(?:\s+([A-Za-z][A-Za-z0-9_-]*))?\s*-->\s*$")


def read_lines(path):
    """Lit le fichier en liste de lignes AVEC leurs fins de ligne (fidélité octet)."""
    text = Path(path).read_text(encoding="utf-8")
    return text.splitlines(keepends=True)


def write_lines(path, lines):
    """Écrit une liste de lignes à fins de ligne préservées (aucune traduction)."""
    with open(path, "w", encoding="utf-8", newline="") as fh:
        fh.write("".join(lines))


def core(line):
    """Ligne sans saut de ligne (pour matcher les marqueurs)."""
    return line.rstrip("\r\n")


def parse_fragments(lines, index_path):
    """Analyse le squelette : liste de (nom, idx_open, idx_close, lignes_contenu).

    Erreurs fatales (sys.exit 1) : ouverture sans fermeture, fermeture sans
    ouverture, imbrication, nom dupliqué, nom de fermeture discordant.
    """
    fragments = []
    seen = set()
    stack = []
    for i, line in enumerate(lines):
        c = core(line)
        open_m = OPEN_RE.match(c)
        end_m = END_RE.match(c)
        if open_m and end_m:
            fail(index_path, i + 1, "ligne à la fois ouverture et fermeture de fragment")
        if open_m:
            if stack:
                fail(index_path, i + 1,
                     f"fragment '{open_m.group(1)}' imbriqué dans '{stack[-1][0]}' (non supporté)")
            stack.append((open_m.group(1), i))
            continue
        if end_m:
            if not stack:
                fail(index_path, i + 1, "fermeture @hub:endfragment sans ouverture")
            name, oi = stack.pop()
            if end_m.group(1) is not None and end_m.group(1) != name:
                fail(index_path, i + 1,
                     f"fermeture '{end_m.group(1)}' ne correspond pas à l'ouverture '{name}'")
            if name in seen:
                fail(index_path, i + 1, f"fragment '{name}' déclaré deux fois")
            seen.add(name)
            fragments.append((name, oi, i, lines[oi + 1:i]))
    if stack:
        name, oi = stack.pop()
        fail(index_path, oi + 1, f"fragment '{name}' jamais fermé (@hub:endfragment absent)")
    return fragments


def fail(index_path, line_no, message):
    print(f"ERREUR {index_path}:{line_no} — {message}", file=sys.stderr)
    sys.exit(1)


def partial_path(partials_dir, name):
    return Path(partials_dir) / f"{name}.html"


def read_partial(partials_dir, name):
    """Lit un partial en lignes ; erreurs claires s'il manque ou est vide."""
    path = partial_path(partials_dir, name)
    if not path.exists():
        print(f"ERREUR — partial manquant : {path} (fragment '{name}')", file=sys.stderr)
        sys.exit(1)
    lines = read_lines(path)
    if not any(l.strip() for l in lines):
        print(f"ERREUR — partial vide : {path} (fragment '{name}')", file=sys.stderr)
        sys.exit(1)
    return lines


def assemble(lines, fragments, partials_dir):
    """Assemble en mémoire : chaque paire de marqueurs remplacée par le partial."""
    partials = {name: read_partial(partials_dir, name) for name, _, _, _ in fragments}
    out = []
    i = 0
    by_open = {oi: (name, ci) for name, oi, ci, _ in fragments}
    while i < len(lines):
        if i in by_open:
            name, ci = by_open[i]
            content = partials[name]
            # Partial produit par extract : chaque ligne se termine par \n.
            # Tolérance : un partial final sans \n serait concaténé à la ligne
            # suivante — on le termine explicitement (averti en stderr).
            if not core(content[-1]) or not content[-1].endswith(("\n", "\r\n")):
                content = content + ["\n"]
                print(f"AVERTISSEMENT — partial '{name}' sans saut de ligne final : "
                      f"\\n ajouté à l'assemblage", file=sys.stderr)
            out.extend(content)
            i = ci + 1
            continue
        out.append(lines[i])
        i += 1
    return out


def segments_outside_fragments(lines, fragments):
    """Lignes du squelette hors paires de marqueurs (pour la comparaison de check)."""
    segs = []
    prev = 0
    for _, oi, ci, _ in fragments:
        segs.extend(lines[prev:oi])
        prev = ci + 1
    segs.extend(lines[prev:])
    return segs


def resolve_paths(args):
    args.index = Path(args.index)
    args.partials_dir = Path(args.partials_dir)
    if not args.index.exists():
        print(f"ERREUR — index introuvable : {args.index}", file=sys.stderr)
        sys.exit(1)
    return args


def cmd_extract(args):
    """index.html → partials : écrit les partials, collapse index.html."""
    args = resolve_paths(args)
    lines = read_lines(args.index)
    fragments = parse_fragments(lines, args.index)
    if not fragments:
        print("extract : aucun fragment dans index.html — rien à faire.", file=sys.stderr)
        return 0
    errors = []
    changed = False
    for name, oi, ci, content in fragments:
        target = partial_path(args.partials_dir, name)
        if any(l.strip() for l in content):
            # Contenu inline : extraire verbatim puis collapse.
            args.partials_dir.mkdir(parents=True, exist_ok=True)
            write_lines(target, content)
            del lines[oi + 1:ci]
            changed = True
            print(f"extract : '{name}' — {len(content)} lignes → {target}", file=sys.stderr)
        elif target.exists():
            print(f"extract : '{name}' — déjà extrait, partial conservé ({target})", file=sys.stderr)
        else:
            errors.append(f"'{name}' : fragment déjà collapsé mais partial manquant ({target})")
    if changed:
        write_lines(args.index, lines)
        print(f"extract : {args.index} recomposé ({len(lines)} lignes).", file=sys.stderr)
    if errors:
        for e in errors:
            print(f"ERREUR — {e}", file=sys.stderr)
        return 1
    return 0


def cmd_build(args):
    """partials → index.html : page complète assemblée."""
    args = resolve_paths(args)
    lines = read_lines(args.index)
    fragments = parse_fragments(lines, args.index)
    if not fragments:
        if args.in_place:
            print("build : aucun fragment — index.html déjà assemblé, aucune écriture.",
                  file=sys.stderr)
            return 0
        # Identité : recopier tel quel vers la destination.
        out = lines
    else:
        out = assemble(lines, fragments, args.partials_dir)
    if args.in_place:
        write_lines(args.index, out)
        print(f"build : {args.index} assemblé ({len(out)} lignes, "
              f"{len(fragments)} fragment(s)).", file=sys.stderr)
    elif args.output:
        write_lines(args.output, out)
        print(f"build : {args.output} écrit ({len(out)} lignes, "
              f"{len(fragments)} fragment(s)).", file=sys.stderr)
    else:
        sys.stdout.buffer.write("".join(out).encode("utf-8"))
    return 0


def cmd_check(args):
    """Sortie 1 si index.html ≠ build(partials) (hors lignes de marqueurs).

    Garanties vérifiées : marqueurs bien formés et uniques, chaque fragment
    a un partial présent et non vide, l'assemblage réussit, et la page
    assemblée amputée des contenus de fragments est identique au squelette
    amputé de ses lignes de marqueurs (les deux sources racontent la même
    page). La fidélité au fichier d'avant extraction est du ressort du test
    frontend/tests/test_index_fragments.mjs (épinglage sha256).
    """
    args = resolve_paths(args)
    lines = read_lines(args.index)
    errors = []

    # 1) Marqueurs bien formés (parse_fragments sort en cas d'erreur fatale).
    fragments = parse_fragments(lines, args.index)

    # 2) Chaque fragment a un partial présent et non vide.
    partial_lens = {}
    for name, _, _, _ in fragments:
        target = partial_path(args.partials_dir, name)
        if not target.exists():
            errors.append(f"partial manquant pour '{name}' : {target}")
            continue
        content = read_lines(target)
        partial_lens[name] = len(content)
        if not any(l.strip() for l in content):
            errors.append(f"partial vide pour '{name}' : {target}")

    # 3) Assemblage réussi + égalité structurelle hors marqueurs : les lignes
    #    de la page assemblée qui ne viennent pas d'un partial doivent être
    #    exactement les lignes du squelette hors paires de marqueurs.
    if not errors:
        built = assemble(lines, fragments, args.partials_dir)
        by_open = {oi: (name, ci) for name, oi, ci, _ in fragments}
        rebuilt, pos, i = [], 0, 0
        while i < len(lines):
            if i in by_open:
                name, ci = by_open[i]
                pos += partial_lens[name]
                i = ci + 1
                continue
            rebuilt.append(built[pos])
            pos += 1
            i += 1
        expected = segments_outside_fragments(lines, fragments)
        if rebuilt != expected:
            first = next((k for k, (a, b) in enumerate(zip(rebuilt, expected)) if a != b),
                         min(len(rebuilt), len(expected)))
            errors.append(
                "index.html ≠ build(partials) hors lignes de marqueurs "
                f"(première divergence à la ligne {first + 1})")

    if errors:
        for e in errors:
            print(f"ERREUR — {e}", file=sys.stderr)
        print(f"check : ÉCHEC ({len(fragments)} fragment(s) déclaré(s)).", file=sys.stderr)
        return 1
    print(f"check : OK — {len(fragments)} fragment(s), index.html ≡ build(partials) "
          f"hors lignes de marqueurs.", file=sys.stderr)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="build_index.py",
        description="Assembleur de frontend/public/index.html (fragments @hub:fragment).",
        epilog="Exemples :\n"
               "  %(prog)s extract\n"
               "  %(prog)s build --in-place\n"
               "  %(prog)s build --output /tmp/index.html\n"
               "  %(prog)s check\n",
    )
    parser.add_argument("--index", default=str(DEFAULT_INDEX),
                        help=f"chemin de index.html (défaut : {DEFAULT_INDEX})")
    parser.add_argument("--partials-dir", default=str(DEFAULT_PARTIALS),
                        help=f"répertoire des fragments (défaut : {DEFAULT_PARTIALS})")
    sub = parser.add_subparsers(dest="command", required=True)

    p_extract = sub.add_parser("extract", help="index.html → partials (collapse les marqueurs)")
    p_extract.set_defaults(func=cmd_extract)

    p_build = sub.add_parser("build", help="partials → index.html (page assemblée)")
    p_build.add_argument("--output", default=None,
                         help="fichier de sortie (défaut : stdout)")
    p_build.add_argument("--in-place", action="store_true",
                         help="réécrit index.html assemblé à la place du squelette")
    p_build.set_defaults(func=cmd_build)

    p_check = sub.add_parser("check", help="sortie 1 si index.html ≠ build(partials)")
    p_check.set_defaults(func=cmd_check)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
