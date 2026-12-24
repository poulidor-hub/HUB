# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Recharge des conteneurs par CONDITION sur container.status (deadline 60 s).

Remplace le budget fixe 4 tentatives × 5 s (incident du 24/12/2026 : au boot,
hub-api publie le routage dès son lifespan mais hub-frontend n'a démarré que
37 s plus tard — le budget ~20 s a été épuisé 4 s AVANT son démarrage →
« reloads impossibles après 4 tentatives : 409 … is not running », rollback et
erreur persistée dans le bandeau routing_last_error). Désormais : tout statut
autre que « running » (created, restarting, exited, paused…), un conteneur
absent ou un 409 transitoire pendant l'exec est une CONDITION D'ATTENTE
(polling), pas un échec. Une commande qui RÉPOND en échec (code retour ≠ 0)
reste FATALE sans retry (rollback géré par publish()). À l'échéance :
RuntimeError actionnable (nom du conteneur, dernier état connu, consigne).
"""

import pytest

import app.routing_service as rs
from app.routing_service import _reload_containers


class FakeContainer:
    """Conteneur Docker factice.

    - ``status`` : attribut scénarisé, avancé par ``reload()`` (comme côté
      SDK docker : reload() rafraîchit la vue locale depuis le démon).
    - ``exec_run`` : scénarisé (code retour, ou Exception à lever pour un
      409 transitoire) et COMPTÉ (``exec_calls``) pour prouver l'absence de
      retry sur échec fatal.
    """

    def __init__(self, name, statuses, exec_script=None):
        self.name = name
        self.status = statuses[0]
        self._next_statuses = list(statuses[1:])
        self.exec_calls = 0
        self._exec_script = list(exec_script or [])

    def reload(self):
        if self._next_statuses:
            self.status = self._next_statuses.pop(0)

    def exec_run(self, cmd):
        self.exec_calls += 1
        behavior = self._exec_script.pop(0) if self._exec_script else 0
        if isinstance(behavior, Exception):
            raise behavior
        return (behavior, b"sortie")


class FakeContainers:
    """``containers.get`` factice : consomme un scénario par conteneur.

    Chaque entrée du scénario est soit une Exception (lever = conteneur
    absent — course au boot), soit un FakeContainer. Le DERNIER élément se
    répète à l'infini (script épuisé). Un nom non scénarisé est un bug de
    rédaction du test : AssertionError explicite.
    """

    def __init__(self, script: dict[str, list]):
        self.script = script

    def get(self, name):
        seq = self.script.get(name)
        if seq is None:
            raise AssertionError(f"conteneur non scénarisé : {name}")
        behavior = seq.pop(0) if len(seq) > 1 else seq[0]
        if isinstance(behavior, Exception):
            raise behavior
        return behavior


class FakeClient:
    def __init__(self, script):
        self.containers = FakeContainers(script)


RELOADS = [("hub-dns", "kill -HUP 1"), ("hub-frontend", "nginx -s reload")]


def test_reload_success_immediate():
    dns = FakeContainer("hub-dns", ["running"])
    fe = FakeContainer("hub-frontend", ["running"])
    client = FakeClient({"hub-dns": [dns], "hub-frontend": [fe]})
    _reload_containers(RELOADS, wait_running_s=5.0, poll_s=0.0, client=client)
    assert dns.exec_calls == 1
    assert fe.exec_calls == 1


def test_reload_command_failure_is_fatal_no_retry():
    dns = FakeContainer("hub-dns", ["running"])
    fe = FakeContainer("hub-frontend", ["running"], exec_script=[1])
    client = FakeClient({"hub-dns": [dns], "hub-frontend": [fe]})
    with pytest.raises(rs._ReloadCommandError):
        _reload_containers(RELOADS, wait_running_s=10.0, poll_s=0.0,
                           client=client)
    assert fe.exec_calls == 1  # fatal : exactement 1 exec, AUCUN retry


def test_reload_waits_until_running_then_execs():
    # Course au boot : created, created, puis running — l'exec ne part
    # qu'une fois « running » observé (poll_s=0 : rounds enchaînés).
    fe = FakeContainer("hub-frontend", ["created", "created", "running"])
    client = FakeClient({"hub-frontend": [fe]})
    _reload_containers([("hub-frontend", "nginx -s reload")],
                       wait_running_s=10.0, poll_s=0.0, client=client)
    assert fe.status == "running"
    assert fe.exec_calls == 1


def test_reload_absent_container_retried_until_found():
    # 1er get : conteneur absent (course au boot) ; 2e : trouvé et running.
    fe = FakeContainer("hub-frontend", ["running"])
    client = FakeClient(
        {"hub-frontend": [RuntimeError("no such container"), fe]})
    _reload_containers([("hub-frontend", "nginx -s reload")],
                       wait_running_s=10.0, poll_s=0.0, client=client)
    assert fe.exec_calls == 1


def test_reload_never_running_raises_actionable():
    # Conteneur volontairement arrêté : à l'échéance, message ACTIONNABLE
    # (nom + état + quoi faire), pas « 4 tentatives ».
    fe = FakeContainer("hub-frontend", ["exited"])
    client = FakeClient({"hub-frontend": [fe]})
    with pytest.raises(RuntimeError) as excinfo:
        _reload_containers([("hub-frontend", "nginx -s reload")],
                           wait_running_s=0.05, poll_s=0.0, client=client)
    msg = str(excinfo.value)
    assert "hub-frontend" in msg
    assert "exited" in msg
    assert "démarrez le conteneur" in msg
