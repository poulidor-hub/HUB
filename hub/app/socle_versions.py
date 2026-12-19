# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Versions de socle — lectures VERSION (serveur) + APP_SOCLE_VERSION (.env app).

Alimente les champs `socle_version` / `socle_server_version` du payload
`/api/apps/health` (vue santé) sans nouvel endpoint de polling :

- `server_socle_version()` : lit `<socle_dir>/VERSION` — référence serveur,
  chemin FIXE `/code/hubsocle/VERSION` dans le conteneur (montage ro compose ;
  `SOCLE_HOST_PATH` n'existe PAS comme env var du conteneur). Pour les tests,
  la fonction accepte un paramètre `path` injectable (lecture directe, sans
  cache — isolation).
- `app_socle_version(app_dir)` : lit `APP_SOCLE_VERSION` dans
  `<app_dir>/.env` (parseur local mini-KV). Absente (apps legacy pré-socle)
  ou invalide → None, jamais d'exception.

Caches TTL en process (dict + time.monotonic, pas de dépendance externe) :
la vue santé sonde toutes les apps à chaque rendu — sans cache, chaque poll
relirait N fichiers .env. `invalidate_socle_cache(slug)` est appelée en fin
d'`_op_build` (le `make build` repositionne APP_SOCLE_VERSION via sync-env :
le chip doit re-pollier frais).

Module VOLONTAirement sans dépendance applicative (stdlib seule) : feuille
importable par routes/apps_health.py ET workshop_service.py (sens d'import
unique service → module, jamais l'inverse).
"""
import re
import time
from pathlib import Path
from typing import Optional

# Référence serveur : chemin FIXE dans le conteneur (montage ro compose
# l.266-272). Testable via le paramètre `path` de server_socle_version().
_DEFAULT_SOCLE_DIR = Path("/code/hubsocle")

# Alignée sur _SEMVER_TAG_RE (routes/apps_health.py) : X.Y.Z avec pré-release
# / build optionnels (2.50.0-rc1). Toute valeur non conformante → None.
_SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+([\-+.][0-9A-Za-z.\-+]*)?$")

_TTL_S = 300  # 5 min : un build ne change le socle d'une app que via sync-env

# Cache référence serveur (lecture unique par TTL). None légitime (VERSION
# absente) : _SERVER_CACHE_AT == 0.0 marque « jamais lu ».
_SERVER_CACHE: Optional[str] = None
_SERVER_CACHE_AT: float = 0.0

# Cache par app : str(app_dir) → (monotonic, version ou None)
_APP_CACHE: dict[str, tuple[float, Optional[str]]] = {}


def _read_version_file(path: Path) -> Optional[str]:
    """Lit un fichier VERSION (semver strips) — absent/illisible/invalide → None."""
    try:
        value = path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return None
    if not value or not _SEMVER_RE.match(value):
        return None
    return value


def _read_kv_env(path: Path) -> dict[str, str]:
    """Mini-parseur clé=valeur (lignes `clé=valeur`, ignore commentaires `#`
    et lignes sans `=`).

    Clone DÉCOUPLÉ de workshop_service._read_env_file (resté inchangé) :
    ce module ne doit pas dépendre du service atelier (cf. en-tête).
    """
    result: dict[str, str] = {}
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return result
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        result[key.strip()] = value.strip()
    return result


def server_socle_version(path: Optional[Path] = None) -> Optional[str]:
    """Version du socle du SERVEUR (référence d'alignement des builds).

    `path=None` (prod) : lit `/code/hubsocle/VERSION`, cache TTL 300 s —
    absent → None (installations sans la copie socle : chip « Socle ? »).
    `path` injecté (tests) : lecture directe SANS cache — une valeur lue
    d'un tmp_path ne doit jamais servir à un autre appel.
    """
    global _SERVER_CACHE, _SERVER_CACHE_AT
    if path is not None:
        return _read_version_file(path / "VERSION")
    now = time.monotonic()
    if _SERVER_CACHE_AT > 0 and now - _SERVER_CACHE_AT < _TTL_S:
        return _SERVER_CACHE
    value = _read_version_file(_DEFAULT_SOCLE_DIR / "VERSION")
    _SERVER_CACHE, _SERVER_CACHE_AT = value, now
    return value


def app_socle_version(app_dir: Path) -> Optional[str]:
    """Version de socle DÉCLARÉE par l'app (clé APP_SOCLE_VERSION de son .env).

    Cache TTL 300 s par dossier (str(app_dir)) : None est mis en cache comme
    les autres valeurs (apps legacy pré-socle : une seule lecture par TTL).
    Valeur non semver → None (jamais d'exception).
    """
    key = str(app_dir)
    now = time.monotonic()
    cached = _APP_CACHE.get(key)
    if cached is not None and now - cached[0] < _TTL_S:
        return cached[1]
    value = _read_kv_env(app_dir / ".env").get("APP_SOCLE_VERSION")
    if value is not None and not _SEMVER_RE.match(value):
        value = None
    _APP_CACHE[key] = (now, value)
    return value


def invalidate_socle_cache(slug: Optional[str] = None) -> None:
    """Purge les caches socle — appelée en fin d'_op_build pour le re-poll chip.

    `slug=None` : purge totale (caches app + référence serveur). Avec un slug :
    purge ciblée des entrées d'app concernées — dossier nommé d'après le slug
    (cas canonique) ou .env déclarant APP_SLUG=<slug> (dossiers non dérivés du
    slug, même contrat que workshop_service._app_dir). Lecture best-effort :
    une OSError purge simplement l'entrée (principe : après un build, mieux
    vaut relire frais que garder une valeur douteuse).
    """
    global _SERVER_CACHE, _SERVER_CACHE_AT
    if slug is None:
        _APP_CACHE.clear()
        _SERVER_CACHE, _SERVER_CACHE_AT = None, 0.0
        return
    for key in list(_APP_CACHE):
        if Path(key).name == slug:
            _APP_CACHE.pop(key, None)
            continue
        try:
            if _read_kv_env(Path(key) / ".env").get("APP_SLUG") == slug:
                _APP_CACHE.pop(key, None)
        except OSError:
            _APP_CACHE.pop(key, None)
