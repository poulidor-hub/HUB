# Contribuer à HUB_base

Merci de votre intérêt ! HUB_base est le centre SSO du stack POULIDOR
(AGPLv3). Les conventions complètes (CLA, double licence, style de code,
process de release) vivent dans le [CONTRIBUTING.md du méta-repo
POULIDOR](https://github.com/POULIDOR-Audit-Developpement/POULIDOR/blob/main/CONTRIBUTING.md).

## En résumé

1. **Fork + branche** : une branche par chantier (`feat/…`, `fix/…`).
2. **Commits** : style Conventional Commits (`feat:`, `fix:`, `docs:`…).
3. **Tests** : toute modification de route/modèle/hub_auth doit passer la
   suite pytest (`make test` dans le conteneur) ; vérification complète via
   le cycle Docker du dépôt.
4. **Hooks** : le pare-feu de dépôt (scan de secrets et contrôle de l'auteur
   au commit, garde des valeurs interdites au push) s'installe depuis le
   méta-repo POULIDOR — `bash scripts/hooks/install-hooks.sh` à sa racine,
   `--all` pour l'étendre aux sous-modules (gitleaks requis :
   https://github.com/gitleaks/gitleaks). Le script de ce dépôt est le même :
   lancé hors du méta-repo, il refuse et n'écrit rien. Avec ce seul dépôt, lancez le scan avant
   chaque commit : `gitleaks git --pre-commit --staged --no-banner --no-color
   --log-level warn` (code 0 : rien ; 1 : secret détecté, ne commitez pas), ou
   posez vous-même un hook `pre-commit` qui l'appelle.
5. **Docs** : toute nouvelle route est documentée dans `INTEGRATION.md` et
   l'entrée CHANGELOG associée (bump de `VERSION` obligatoire).
6. **CLA** : toute première contribution est accompagnée d'un CLA
   (voir le méta-repo).

## Modifier la page `index.html` (fragments)

`frontend/public/index.html` (plus de 5 000 lignes) est découpée en
fragments `frontend/partials/<nom>.html`, délimités par deux commentaires
seuls sur leur ligne — imbriqués sur deux niveaux au plus
(`admin.html` → `partials/admin-tab-*.html`) :

```html
<!-- @hub:fragment mon-fragment -->
<!-- @hub:endfragment mon-fragment -->
```

`main` porte la page **assemblée** (servie telle quelle, sans marqueur) ; une
branche de développement travaille sur le **squelette** (paires de marqueurs
seules) et les partials. L'assembleur `scripts/build_index.py` (Python
standard, aucune dépendance) fait l'aller-retour, à l'octet près :

```bash
python3 scripts/build_index.py collapse --in-place   # page assemblée → squelette (reprendre une tranche)
# … modifier frontend/partials/<nom>.html, jamais du contenu laissé en ligne …
python3 scripts/build_index.py check                  # sortie 1 si un fichier à marqueurs diverge de son assemblage
python3 scripts/build_index.py build --in-place       # squelette → page assemblée (release : après merge, avant push)
```

- **Extraire** un nouveau fragment : encadrer le contenu des deux marqueurs
  dans le squelette, puis `python3 scripts/build_index.py extract` (écrit
  `partials/<nom>.html` et ne laisse que les marqueurs ; idempotent). Pour
  les marqueurs d'un partial conteneur :
  `python3 scripts/build_index.py --index frontend/partials/admin.html extract`.
- **`check` avant tout commit** qui touche la page ou un partial : à l'état
  assemblé, il prouve l'égalité octet entre `index.html` et le ré-assemblage
  de ses partials — une retouche directe de la page dans la zone d'un
  fragment le met au rouge (c'est le partial qu'il faut modifier).
- Les deux commandes `--in-place` sont idempotentes et s'auto-contrôlent
  (aucune écriture si le résultat ne reproduit pas la page à l'octet près).
  `node frontend/tests/test_index_fragments.mjs` épingle la page assemblée
  (procédure de ré-épinglage en tête de ce test).

## Questions

Ouvrez une discussion (*Discussions* du dépôt principal) plutôt qu'une issue
pour les questions d'usage.
