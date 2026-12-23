#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Assembleur de frontend/public/index.html — découpage « par assemblage ».

index.html (5 000+ lignes, 7 vues, 41 modales) est découpé progressivement
en fragments, à raison d'une famille par tranche (décision mainteneur du
23/12/2026 : vue Audit, puis modales, puis panneaux admin). Un fragment est
délimité par DEUX lignes de marqueurs — des commentaires HTML seuls sur
leur ligne :

    <!-- @hub:fragment <nom> -->
    <!-- @hub:endfragment <nom> -->

Le contenu du fragment vit dans frontend/partials/<nom>.html ; index.html ne
garde que les deux lignes de marqueurs. L'assemblage (`build`) replace chaque
paire de marqueurs par le contenu du fragment correspondant : la page
assemblée est identique octet pour octet à la page d'avant extraction
(fidélité prouvée par sha256 dans frontend/tests/test_index_fragments.mjs).

Profondeur 2 (tranche « panneaux admin », conception task-10)
------------------------------------------------------------
Un partial peut LUI-MÊME contenir des marqueurs : partials/admin.html porte
la section Administration et des marqueurs admin-tab-* dont le contenu vit
dans partials/admin-tab-<panneau>.html. Deux niveaux de fragments sont
autorisés (index.html → admin.html → panneaux) ; un fichier partiel de
niveau 2 ne doit contenir AUCUN marqueur (`check` le refuse).

Noms de fragments
-----------------
Alphanumérique + « - » + « _ », avec au plus UN segment de sous-dossier :
`modals/account-request` → frontend/partials/modals/account-request.html
(`extract` crée le sous-dossier).

Sous-commandes
--------------
extract    <fichier> → partials. Écrit frontend/partials/<nom>.html avec le
           contenu trouvé entre les marqueurs (verbatim) puis collapse le
           fichier aux deux lignes de marqueurs. Idempotent : un fragment
           déjà collapsé est ignoré (le partial existant n'est pas écrasé).
           Cible index.html par défaut ; pour les marqueurs imbriqués d'un
           partial, invoquer explicitement :
             python3 scripts/build_index.py --index frontend/partials/admin.html extract
           (un appel par fichier — pas de récursion automatique).
build      partials → page complète assemblée : stdout par défaut, --output
           PATH pour écrire ailleurs, --in-place pour réécrire index.html.
           Récursif : les marqueurs d'un partial sont assemblés aussi
           (profondeur ≤ 2). Sans fragment : copie à l'identique.
check      Sortie 1 si un fichier à marqueurs diverge de son assemblage —
           marqueurs mal formés, partial manquant ou vide, fragments au-delà
           de la profondeur 2, écart structurel. Vérifie index.html ET, par
           balayage, tout partial contenant des marqueurs (utile quand
           index.html est déjà en forme assemblée : l'état « tip poussé »).

Workflow release (validation mainteneur du 23/12/2026)
------------------------------------------------------
Après merge sur main et AVANT push, assembler la page servie :

    python3 scripts/build_index.py build --in-place

Idempotent : sans marqueurs (page déjà assemblée), aucune écriture. Pendant
les tranches (branche de dev), index.html reste au squelette + partials :
ne pas servir le squelette tel quel. La vérification de fidélité au fichier
d'avant extraction est épinglée par sha256 (normalisé des versions) dans le
test frontend/tests/test_index_fragments.mjs.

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

# Profondeur maximale de fragments : niveau 1 = marqueurs de index.html,
# niveau 2 = marqueurs dans un partial de niveau 1 (admin.html → panneaux).
# Un partial de niveau 2 ne doit contenir aucun marqueur.
MAX_DEPTH = 2

# Marqueurs : commentaires HTML seuls sur leur ligne. Le nom du fragment est
# obligatoire à l'ouverture, facultatif à la fermeture (mais vérifié s'il est
# présent). Nom : alphanumérique + - + _, avec au plus un « / » de
# sous-dossier, pas commençant par un chiffre (segment par segment).
SEGMENT = r"[A-Za-z][A-Za-z0-9_-]*"
NAME_PATTERN = rf"{SEGMENT}(?:/{SEGMENT})?"
OPEN_RE = re.compile(rf"^\s*<!--\s*@hub:fragment\s+({NAME_PATTERN})\s*-->\s*$")
END_RE = re.compile(rf"^\s*<!--\s*@hub:endfragment(?:\s+({NAME_PATTERN}))?\s*-->\s*$")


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


def has_markers(lines):
    """Vrai si au moins une ligne est un marqueur d'ouverture de fragment."""
    return any(OPEN_RE.match(core(line)) for line in lines)


def parse_fragments(lines, source_label):
    """Analyse les marqueurs TOP-LEVEL d'un fichier : (nom, idx_open, idx_close, lignes).

    Les marqueurs d'un même fichier ne s'imbriquent PAS : l'imbrication est
    inter-fichiers (index.html → admin.html → panneaux), jamais dans un même
    fichier. Erreurs fatales (sys.exit 1) : ouverture sans fermeture,
    fermeture sans ouverture, imbrication dans le même fichier, nom dupliqué,
    nom de fermeture discordant.
    """
    fragments = []
    seen = set()
    stack = []
    for i, line in enumerate(lines):
        c = core(line)
        open_m = OPEN_RE.match(c)
        end_m = END_RE.match(c)
        if open_m and end_m:
            fail(source_label, i + 1, "ligne à la fois ouverture et fermeture de fragment")
        if open_m:
            if stack:
                fail(source_label, i + 1,
                     f"fragment '{open_m.group(1)}' imbriqué dans '{stack[-1][0]}' "
                     f"(l'imbrication est inter-fichiers, pas dans un même fichier)")
            stack.append((open_m.group(1), i))
            continue
        if end_m:
            if not stack:
                fail(source_label, i + 1, "fermeture @hub:endfragment sans ouverture")
            name, oi = stack.pop()
            if end_m.group(1) is not None and end_m.group(1) != name:
                fail(source_label, i + 1,
                     f"fermeture '{end_m.group(1)}' ne correspond pas à l'ouverture '{name}'")
            if name in seen:
                fail(source_label, i + 1, f"fragment '{name}' déclaré deux fois")
            seen.add(name)
            fragments.append((name, oi, i, lines[oi + 1:i]))
    if stack:
        name, oi = stack.pop()
        fail(source_label, oi + 1, f"fragment '{name}' jamais fermé (@hub:endfragment absent)")
    return fragments


def fail(source_label, line_no, message):
    print(f"ERREUR {source_label}:{line_no} — {message}", file=sys.stderr)
    sys.exit(1)


def partial_path(partials_dir, name):
    """Chemin du partial d'un fragment ; le nom peut porter un sous-dossier."""
    return Path(partials_dir) / Path(name + ".html")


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


def splice_raw(lines, fragments, partials_dir):
    """Concatène le squelette et les partials BRUTS (sans récursion).

    Sert à la comparaison structurelle de `check` : le contenu d'un partial
    est inséré tel quel (marqueurs imbriqués compris).
    """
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


def assemble(lines, partials_dir, depth=0, label="index.html"):
    """Assemble en mémoire, récursivement (profondeur ≤ MAX_DEPTH).

    Le contenu d'un fragment dont le partial porte des marqueurs est lui-même
    assemblé ; au-delà de deux niveaux, erreur.
    """
    fragments = parse_fragments(lines, label)
    partials = {}
    for name, _, _, _ in fragments:
        content = read_partial(partials_dir, name)
        if has_markers(content):
            if depth + 1 >= MAX_DEPTH:
                fail(label, 0,
                     f"fragment '{name}' : marqueurs au-delà de la profondeur "
                     f"{MAX_DEPTH} interdits ({partial_path(partials_dir, name)})")
            content = assemble(content, partials_dir, depth + 1,
                               str(partial_path(partials_dir, name)))
        partials[name] = content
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
    """<fichier> → partials : écrit les partials, collapse le fichier."""
    args = resolve_paths(args)
    lines = read_lines(args.index)
    fragments = parse_fragments(lines, str(args.index))
    if not fragments:
        print("extract : aucun fragment dans ce fichier — rien à faire.", file=sys.stderr)
        return 0
    errors = []
    changed = False
    for name, oi, ci, content in fragments:
        target = partial_path(args.partials_dir, name)
        if any(l.strip() for l in content):
            # Contenu inline : extraire verbatim puis collapse.
            target.parent.mkdir(parents=True, exist_ok=True)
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
    """partials → page complète assemblée (récursif, profondeur ≤ 2)."""
    args = resolve_paths(args)
    lines = read_lines(args.index)
    fragments = parse_fragments(lines, str(args.index))
    if not fragments:
        if args.in_place:
            print("build : aucun fragment — index.html déjà assemblé, aucune écriture.",
                  file=sys.stderr)
            return 0
        # Identité : recopier tel quel vers la destination.
        out = lines
    else:
        out = assemble(lines, args.partials_dir, 0, str(args.index))
    if args.in_place:
        write_lines(args.index, out)
        print(f"build : {args.index} assemblé ({len(out)} lignes, "
              f"{len(fragments)} fragment(s) de niveau 1).", file=sys.stderr)
    elif args.output:
        write_lines(args.output, out)
        print(f"build : {args.output} écrit ({len(out)} lignes, "
              f"{len(fragments)} fragment(s) de niveau 1).", file=sys.stderr)
    else:
        sys.stdout.buffer.write("".join(out).encode("utf-8"))
    return 0


def check_file(path, partials_dir, depth):
    """Vérifie un fichier à marqueurs (récursif). Retourne (erreurs, nb fragments).

    Garanties vérifiées par fichier : marqueurs bien formés et uniques, chaque
    fragment a un partial présent et non vide, pas de fragments au-delà de la
    profondeur MAX_DEPTH, récursion dans les partials portant des marqueurs,
    et égalité structurelle hors marqueurs (les lignes de l'assemblage brut
    qui ne viennent pas d'un partial sont exactement les lignes du fichier
    hors paires de marqueurs).
    """
    lines = read_lines(path)
    errors = []
    fragments = parse_fragments(lines, str(path))
    if depth >= MAX_DEPTH and fragments:
        errors.append(f"{path} : fragments au-delà de la profondeur {MAX_DEPTH} interdits")

    partial_lens = {}
    for name, _, _, _ in fragments:
        target = partial_path(partials_dir, name)
        if not target.exists():
            errors.append(f"partial manquant pour '{name}' : {target}")
            continue
        content = read_lines(target)
        partial_lens[name] = len(content)
        if not any(l.strip() for l in content):
            errors.append(f"partial vide pour '{name}' : {target}")
            continue
        if has_markers(content):
            if depth + 1 < MAX_DEPTH:
                sub_errors, _ = check_file(target, partials_dir, depth + 1)
                errors.extend(sub_errors)
            else:
                errors.append(f"fragment '{name}' : marqueurs au-delà de la profondeur "
                              f"{MAX_DEPTH} interdits ({target})")

    # Assemblage brut réussi + égalité structurelle hors marqueurs.
    if not errors:
        built = splice_raw(lines, fragments, partials_dir)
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
                f"{path} ≠ assemblage de ses partials hors lignes de marqueurs "
                f"(première divergence à la ligne {first + 1})")
    return errors, len(fragments)


def cmd_check(args):
    """Sortie 1 si un fichier à marqueurs diverge de son assemblage.

    Vérifie index.html puis, par balayage, tout partial contenant des
    marqueurs (utile sur un tip en forme assemblée : index.html n'a plus de
    marqueurs, les partials restent la source des régions extraites).
    """
    args = resolve_paths(args)
    errors = []

    top_errors, top_count = check_file(args.index, args.partials_dir, 0)
    errors.extend(top_errors)

    # Balayage des partials à marqueurs non déjà visités (récursion de check_file).
    visited = {args.index.resolve()}
    pending = [args.index]
    while pending:
        current = pending.pop()
        lines = read_lines(current)
        for name, _, _, _ in parse_fragments(lines, str(current)):
            target = partial_path(args.partials_dir, name)
            if target.exists():
                rp = target.resolve()
                if rp not in visited:
                    visited.add(rp)
                    if has_markers(read_lines(target)):
                        pending.append(target)
    if args.partials_dir.exists():
        for candidate in sorted(args.partials_dir.rglob("*.html")):
            rp = candidate.resolve()
            if rp in visited:
                continue
            lines = read_lines(candidate)
            if not has_markers(lines):
                continue
            visited.add(rp)
            sub_errors, _ = check_file(candidate, args.partials_dir, 1)
            errors.extend(sub_errors)

    if errors:
        for e in errors:
            print(f"ERREUR — {e}", file=sys.stderr)
        print(f"check : ÉCHEC ({top_count} fragment(s) de niveau 1).", file=sys.stderr)
        return 1
    print(f"check : OK — {top_count} fragment(s) de niveau 1, index.html et partials "
          f"≡ assemblage hors lignes de marqueurs.", file=sys.stderr)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="build_index.py",
        description="Assembleur de frontend/public/index.html (fragments @hub:fragment).",
        epilog="Exemples :\n"
               "  %(prog)s extract\n"
               "  %(prog)s --index frontend/partials/admin.html extract\n"
               "  %(prog)s build --in-place\n"
               "  %(prog)s build --output /tmp/index.html\n"
               "  %(prog)s check\n",
    )
    parser.add_argument("--index", default=str(DEFAULT_INDEX),
                        help=f"chemin du fichier à marqueurs (défaut : {DEFAULT_INDEX})")
    parser.add_argument("--partials-dir", default=str(DEFAULT_PARTIALS),
                        help=f"répertoire des fragments (défaut : {DEFAULT_PARTIALS})")
    sub = parser.add_subparsers(dest="command", required=True)

    p_extract = sub.add_parser("extract", help="fichier → partials (collapse les marqueurs)")
    p_extract.set_defaults(func=cmd_extract)

    p_build = sub.add_parser("build", help="partials → page assemblée (récursif)")
    p_build.add_argument("--output", default=None,
                         help="fichier de sortie (défaut : stdout)")
    p_build.add_argument("--in-place", action="store_true",
                         help="réécrit le fichier assemblé à la place du squelette")
    p_build.set_defaults(func=cmd_build)

    p_check = sub.add_parser("check", help="sortie 1 si un fichier ≠ assemblage de ses partials")
    p_check.set_defaults(func=cmd_check)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
