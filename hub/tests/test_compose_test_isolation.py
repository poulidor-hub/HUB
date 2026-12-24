# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Pile de test Docker (`make test-docker`) — garde-fou d'isolation.

docker-compose.test.yml isolait les noms, ports et sous-réseau mais
montait, sur le conteneur d'API de test, les MÊMES volumes rw que la
production (secrets/, certs/, dns-generated/, gateway/, storage/, APPS/)
et lisait le .env de production (constat du 24/12/2026) : un test qui
écrit touchait clés JWT, identifiants M2M, PKI ou routage de production.

Deux niveaux de garde :

- déclaration (toujours) : ce que l'override dit, lu au loader YAML — les
  tags compose (``!override``, ``!reset``) sont conservés tels quels ;
- configuration FUSIONNÉE (quand ``docker compose`` est disponible) : le
  rendu réel de ``docker compose … config`` — la preuve que la fusion des
  deux fichiers ne laisse passer aucun montage ni identifiant de
  production. Ce rendu ne crée et ne touche aucun conteneur.

Aucun test n'atteint le démon Docker (convention conftest) : le second
niveau ne lance que l'interpolation/merge de compose.
"""

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

RACINE = Path(__file__).resolve().parents[2]
COMPOSE_BASE = RACINE / "docker-compose.yml"
COMPOSE_TEST = RACINE / "docker-compose.test.yml"
ENV_TEST = RACINE / "docker-compose.test.env"
MAKEFILE = RACINE / "Makefile"

# HOST_ONLY : les fichiers compose vivent à la racine du checkout, jamais
# copiés dans l'image — run hôte uniquement.
if not (COMPOSE_BASE.exists() and COMPOSE_TEST.exists()):
    pytest.skip("fichiers compose hors image — run hôte",
                allow_module_level=True)

# Seuls montages hôte admis dans la pile de test : des fichiers suivis du
# dépôt, en lecture seule.
MONTAGES_HOTE_ADMIS = {
    "./VERSION": "/code/VERSION",
    "./INTEGRATION.md": "/code/INTEGRATION.md",
    "./CHANGELOG.md": "/code/CHANGELOG.md",
    "./dns": "/etc/dnsmasq.d",  # config statique du dépôt (hub-dns, profil)
}
# Cibles des montages de l'API de test : trois fichiers suivis en ro, un
# tmpfs pour les secrets, des volumes nommés du projet pour le reste.
CIBLES_API = {
    "/code/secrets", "/code/VERSION", "/code/INTEGRATION.md",
    "/code/CHANGELOG.md", "/code/storage/backups", "/code/storage/snapshots",
    "/code/apps_source", "/data/apps", "/code/certs", "/code/dns-generated",
    "/code/gateway",
}
# Motifs de source qui désignent des données de l'hôte (production) :
# jamais dans la pile de test.
SOURCES_INTERDITES = ("./secrets", "./certs", "./dns-generated", "./gateway",
                      "./storage", "../APPS", "${", "vpn-config")
PROJET = "pouly-test"


# ── Lecture YAML des tags compose ───────────────────────────────────────────


class _Tag:
    """Un nœud marqué par un tag compose (!override, !reset)."""

    def __init__(self, tag, value):
        self.tag, self.value = tag, value

    def __repr__(self):
        return f"!{self.tag} {self.value!r}"


class _ComposeLoader(yaml.SafeLoader):
    pass


def _noeud_marque(loader, tag_suffix, node):
    if isinstance(node, yaml.ScalarNode):
        value = loader.construct_scalar(node)
    elif isinstance(node, yaml.SequenceNode):
        value = loader.construct_sequence(node, deep=True)
    else:
        value = loader.construct_mapping(node, deep=True)
    return _Tag(tag_suffix, value)


_ComposeLoader.add_multi_constructor("!", _noeud_marque)


def _lire(path: Path) -> dict:
    return yaml.load(path.read_text(encoding="utf-8"), Loader=_ComposeLoader)


def _montages(service: dict) -> list:
    """Les montages déclarés d'un service ([] si le tag est !reset null)."""
    volumes = service.get("volumes", [])
    if isinstance(volumes, _Tag):
        assert volumes.tag == "override", (
            "les volumes d'un service de test doivent être REMPLACÉS "
            f"(tag !override), pas fusionnés — trouvé !{volumes.tag}")
        return volumes.value
    return volumes


def _source_et_cible(montage) -> tuple[str, str]:
    """(source, cible) d'un montage, syntaxe courte ou longue."""
    if isinstance(montage, str):
        source, cible = montage.split(":", 2)[:2]
        return source, cible
    return montage.get("source", ""), montage["target"]


def _est_chemin_hote(source: str) -> bool:
    """Vrai si la source désigne un chemin de l'hôte (relatif au dépôt,
    absolu ou interpolé) — sinon un volume nommé."""
    return source.startswith((".", "/", "$", "~"))


# ── Déclaration ─────────────────────────────────────────────────────────────


def test_hub_api_volumes_remplaces_sans_montage_de_production():
    """Les volumes de l'API de test sont REMPLACÉS (pas fusionnés) : un
    tmpfs pour les secrets, trois fichiers suivis en lecture seule, des
    volumes nommés pour le reste — rien de secrets/, certs/, dns-generated/,
    gateway/, storage/, APPS/ ni du socle de l'hôte."""
    api = _lire(COMPOSE_TEST)["services"]["hub-api"]
    montages = _montages(api)
    assert {_source_et_cible(m)[1] for m in montages} == CIBLES_API
    secrets = next(m for m in montages
                   if not isinstance(m, str) and m.get("target") == "/code/secrets")
    assert secrets.get("type") == "tmpfs"
    for montage in montages:
        if isinstance(montage, str):
            source, cible = _source_et_cible(montage)
            if _est_chemin_hote(source):
                assert MONTAGES_HOTE_ADMIS.get(source) == cible, (
                    f"montage hôte inattendu dans la pile de test : {montage}")
                assert montage.endswith(":ro"), montage
        else:
            assert montage.get("type") in {"tmpfs", "volume"}, montage
            assert not _est_chemin_hote(montage.get("source", "")), montage


def test_aucun_service_de_test_ne_monte_les_donnees_de_production():
    """Dans TOUT l'override, aucune source de montage ne désigne les
    données de l'hôte (hors fichiers suivis admis en ro)."""
    services = _lire(COMPOSE_TEST)["services"]
    for nom, service in services.items():
        for montage in _montages(service):
            source, cible = _source_et_cible(montage)
            assert not source.startswith(SOURCES_INTERDITES), (
                f"{nom} monte une donnée de production : {montage}")
            if _est_chemin_hote(source) and nom != "docker-socket-proxy":
                assert MONTAGES_HOTE_ADMIS.get(source) == cible, (
                    f"{nom} : montage hôte inattendu {montage}")


def test_tout_service_montant_un_chemin_hote_a_ses_volumes_remplaces():
    """Le défaut d'origine était une ABSENCE : l'override ne disait rien des
    volumes, et compose FUSIONNAIT ceux de la base (secrets/, certs/,
    dns-generated/, gateway/, storage/, APPS/ en rw sur l'API de test).
    Tout service de la base qui monte un chemin hôte — sauf le proxy de
    socket, dont le socket Docker est le seul montage, voulu — doit donc
    déclarer ses volumes remplacés (``!override``)."""
    base = _lire(COMPOSE_BASE)["services"]
    override = _lire(COMPOSE_TEST)["services"]
    for nom, service in base.items():
        montages_hote = [
            m for m in service.get("volumes", [])
            if isinstance(m, str) and _est_chemin_hote(m.split(":", 1)[0])]
        if not montages_hote:
            continue
        if nom == "docker-socket-proxy":
            assert montages_hote == [
                "/var/run/docker.sock:/var/run/docker.sock:ro"], montages_hote
            continue
        assert nom in override, f"{nom} monte {montages_hote} : override absent"
        _montages(override[nom])  # lève si le tag n'est pas !override


def test_hub_api_independant_du_env_et_des_cles_de_production():
    """APPS_HOST_PATH forcé au dossier de test et clés JWT générées au
    démarrage (le tmpfs secrets est vide : sans clés de production)."""
    env = _lire(COMPOSE_TEST)["services"]["hub-api"]["environment"]
    assert env["APPS_HOST_PATH"] == "/data/apps"
    assert str(env["AUTO_GENERATE_KEYS"]).lower() == "true"


def test_projet_et_conteneurs_dedies():
    """Projet fixé (sans -p, compose prendrait le nom du dossier et
    brancherait la pile sur les volumes de production) et conteneurs
    préfixés (container_name est global)."""
    override = _lire(COMPOSE_TEST)
    assert override["name"] == PROJET
    for nom, service in override["services"].items():
        if "container_name" in service:
            assert service["container_name"].startswith(
                "${HUB_TEST_NAME:-hub-test}-"), nom


def test_aucun_port_hote_publie():
    for nom in ("hub-api", "hub-frontend"):
        ports = _lire(COMPOSE_TEST)["services"][nom]["ports"]
        assert isinstance(ports, _Tag) and ports.tag == "override" \
            and ports.value == [], nom


def test_hub_dns_jamais_demarre_par_defaut():
    """hub-dns est en réseau hôte (port 53) : en conflit avec le hub-dns de
    production sur le même hôte — derrière un profil."""
    assert _lire(COMPOSE_TEST)["services"]["hub-dns"]["profiles"]


def test_env_de_test_definit_les_variables_exigees_par_le_compose():
    """docker-compose.yml exige des variables (`${VAR:?…}`) : le fichier
    d'interpolation de test les définit toutes — `make test-docker` ne
    retombe jamais sur le .env de production pour les satisfaire."""
    exigees = set(re.findall(r"\$\{([A-Z][A-Z0-9_]*):\?", COMPOSE_BASE.read_text(
        encoding="utf-8")))
    assert exigees, "plus aucune variable requise : garder ce test à jour"
    definies = {l.split("=", 1)[0] for l in ENV_TEST.read_text(
        encoding="utf-8").splitlines() if re.match(r"^[A-Z][A-Z0-9_]*=", l)}
    assert exigees <= definies, exigees - definies


def test_make_test_docker_passe_par_le_env_de_test():
    """La cible charge docker-compose.test.env par --env-file : compose
    n'utilise alors PLUS le .env du dossier (celui de production)."""
    ligne = next(l for l in MAKEFILE.read_text(encoding="utf-8").splitlines()
                 if l.startswith("COMPOSE_TEST"))
    assert "--env-file docker-compose.test.env" in ligne, ligne
    assert "-f docker-compose.test.yml" in ligne, ligne


# ── Configuration fusionnée (rendu réel de compose) ─────────────────────────


def _compose_disponible() -> bool:
    docker = shutil.which("docker")
    if not docker:
        return False
    try:
        return subprocess.run(
            [docker, "compose", "version", "--short"],
            capture_output=True, text=True, timeout=30).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


@pytest.mark.skipif(not _compose_disponible(),
                    reason="docker compose indisponible — rendu non testable")
def test_rendu_fusionne_sans_montage_ni_identifiant_de_production():
    """`docker compose … config` (la ligne de `make test-docker`) : dans la
    configuration FUSIONNÉE, l'API de test ne monte ni secrets/, ni certs/,
    ni dns-generated/, ni gateway/, ni storage/, ni APPS/, ni le socle de
    l'hôte ; la base de test vit dans le volume du projet ; aucun port hôte
    n'est publié."""
    r = subprocess.run(
        ["docker", "compose", "-p", PROJET, "--env-file", str(ENV_TEST),
         "-f", str(COMPOSE_BASE), "-f", str(COMPOSE_TEST),
         "config", "--format", "json"],
        capture_output=True, text=True, timeout=120, cwd=str(RACINE))
    assert r.returncode == 0, r.stderr
    conf = json.loads(r.stdout)
    services = conf["services"]
    # `config` désigne un volume nommé par son nom LOGIQUE : le préfixe du
    # projet (pouly-test_) n'est posé qu'à la création. Ce qui compte : les
    # volumes de test sont déclarés par l'override et aucun montage ne
    # retombe sur un chemin hôte hors des fichiers suivis admis.
    volumes_declares = set(conf.get("volumes", {}))
    volumes_test = {v for v in volumes_declares if v.startswith("test-")}
    assert volumes_test, "l'override doit déclarer des volumes de test dédiés"

    def montages(nom):
        return services[nom].get("volumes", [])

    # API de test : secrets en tmpfs, données en volumes de test, trois
    # fichiers du dépôt en lecture seule.
    api = montages("hub-api")
    assert {m["target"] for m in api} == CIBLES_API
    for m in api:
        if m["type"] == "bind":
            assert MONTAGES_HOTE_ADMIS.get(_rel(m["source"])) == m["target"], m
            assert m["read_only"] is True, m
        elif m["type"] == "volume":
            assert m["source"] in volumes_test, m  # volume nommé DE TEST
        else:
            assert m["type"] == "tmpfs" and m["target"] == "/code/secrets", m
    assert services["hub-api"].get("ports", []) == []

    # Base de test : un volume nommé déclaré (préfixé du projet à la création).
    assert montages("db") and all(
        m["type"] == "volume" and m["source"] in volumes_declares
        for m in montages("db"))

    # Frontend de test : uniquement des volumes de test.
    for m in montages("hub-frontend"):
        assert m["type"] == "volume" and m["source"] in volumes_test, m
    assert services["hub-frontend"].get("ports", []) == []

    # hub-dns (réseau hôte, port 53) est derrière un profil : compose
    # l'omet du rendu par défaut — jamais démarré par `up` sans --profile.
    assert "hub-dns" not in services
    assert "wireguard-server" not in services

    # Identifiants EFFECTIFS : ceux du fichier de test, jamais ceux d'un
    # .env de production (même utilisateur et même mot de passe côté base
    # et côté API).
    attendus = dict(
        l.split("=", 1) for l in ENV_TEST.read_text(encoding="utf-8").splitlines()
        if re.match(r"^[A-Z][A-Z0-9_]*=", l))
    env_api = services["hub-api"]["environment"]
    env_db = services["db"]["environment"]
    assert env_api["AUTO_GENERATE_KEYS"] == "true"
    assert env_api["APPS_HOST_PATH"] == "/data/apps"
    assert env_api["SECRETS_ENCRYPTION_KEY"] == attendus["SECRETS_ENCRYPTION_KEY"]
    assert env_db["POSTGRES_PASSWORD"] == attendus["POSTGRES_PASSWORD"]
    assert env_api["DATABASE_URL"].count(attendus["POSTGRES_PASSWORD"]) == 1
    utilisateur = env_api["DATABASE_URL"].split("://", 1)[1].split(":", 1)[0]
    assert env_db["POSTGRES_USER"] == utilisateur
    base = env_api["DATABASE_URL"].rsplit("/", 1)[1]
    assert env_db["POSTGRES_DB"] == base

    # Avec son profil, hub-dns ne lit que la config statique du dépôt (ro)
    # et la zone du volume de test — jamais dns-generated/ de l'hôte.
    r_dns = subprocess.run(
        ["docker", "compose", "-p", PROJET, "--profile", "test-dns",
         "--env-file", str(ENV_TEST), "-f", str(COMPOSE_BASE),
         "-f", str(COMPOSE_TEST), "config", "--format", "json"],
        capture_output=True, text=True, timeout=120, cwd=str(RACINE))
    assert r_dns.returncode == 0, r_dns.stderr
    dns = json.loads(r_dns.stdout)["services"]["hub-dns"]
    assert {(m["type"], m["source"] if m["type"] == "bind" else None,
             m["target"], m.get("read_only")) for m in dns["volumes"]} == {
        ("bind", str(RACINE / "dns"), "/etc/dnsmasq.d", True),
        ("volume", None, "/etc/dnsmasq.d-generated", True)}
    assert dns["volumes"][1]["source"] in volumes_test

    # Le seul montage hôte du proxy de socket : le socket Docker (ro),
    # inchangé — l'isolation porte sur les données, pas sur le démon.
    assert [m["target"] for m in montages("docker-socket-proxy")] \
        == ["/var/run/docker.sock"]


def _rel(source: str) -> str:
    """Chemin relatif au dépôt, préfixé ./ (syntaxe de l'override) ; un
    chemin hors du dépôt est rendu tel quel — il ne matchera aucun montage
    admis."""
    try:
        return "./" + str(Path(source).resolve().relative_to(RACINE))
    except ValueError:
        return source
