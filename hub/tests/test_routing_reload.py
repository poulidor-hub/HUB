# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""reloads routing — exec uniquement sur conteneur running, skip sinon.

Un conteneur NON running n'a pas besoin d'exec : nginx (hub-frontend) et
dnsmasq (hub-dns) lisent leur configuration à leur DÉMARRAGE — publish()
écrit les fichiers avant l'exec, un conteneur qui démarre plus tard les
charge donc de lui-même. C'est le cas structurel du boot à froid :
hub-frontend a un depends_on « hub-api : service_healthy », il n'est donc
jamais running pendant le lifespan de hub-api (incident du 24/12/2026 :
409 « is not running » puis attente de 60 s sur l'état « created » — dans
les deux cas une erreur persistée dans le bandeau à chaque boot). Une
commande qui RÉPOND en échec (code retour ≠ 0) reste FATALE sans retry
(_ReloadCommandError — rollback géré par publish()).
"""

import logging

import pytest

import app.routing_service as rs
from app.routing_service import _reload_containers

RELOADS = [("hub-dns", "kill -HUP 1"), ("hub-frontend", "nginx -s reload")]


class FakeContainer:
    """Statut + comportements d'exec scénarisés, appels comptés."""

    def __init__(self, status="running", exec_behaviors=(), default=0):
        self.status = status
        # séquence par appel : code retour (int), Exception, ou
        # ("setstatus", état) muté AVANT le comportement suivant du même
        # appel. Une fois la séquence épuisée : `default`.
        self.exec_behaviors = list(exec_behaviors)
        self.default = default
        self.exec_calls = 0
        self.reloads = 0

    def reload(self):
        self.reloads += 1

    def exec_run(self, cmd):
        self.exec_calls += 1
        behavior = self.exec_behaviors.pop(0) if self.exec_behaviors else self.default
        if isinstance(behavior, tuple) and behavior[0] == "setstatus":
            self.status = behavior[1]
            behavior = self.exec_behaviors.pop(0) if self.exec_behaviors else self.default
        if isinstance(behavior, Exception):
            raise behavior
        return (behavior, b"out")


class FakeClient:
    def __init__(self, containers=None, missing=()):
        self.containers = containers or {}
        self.missing = set(missing)

    def get(self, name):
        if name in self.missing:
            raise RuntimeError("no such container")
        return self.containers[name]


def test_running_container_is_executed():
    dns = FakeContainer("running")
    front = FakeContainer("running")
    _reload_containers(RELOADS, client=FakeClient({"hub-dns": dns, "hub-frontend": front}))
    assert dns.exec_calls == 1
    assert front.exec_calls == 1


def test_command_failure_is_fatal_no_retry():
    front = FakeContainer("running", exec_behaviors=[1])
    dns = FakeContainer("running")
    with pytest.raises(rs._ReloadCommandError):
        _reload_containers(RELOADS, client=FakeClient({"hub-dns": dns, "hub-frontend": front}))
    assert front.exec_calls == 1  # aucun retry


def test_non_running_container_is_skipped(caplog):
    # Boot à froid : hub-frontend « created » (depends_on hub-api healthy)
    dns = FakeContainer("running")
    front = FakeContainer("created")
    with caplog.at_level(logging.INFO, logger="app.routing_service"):
        _reload_containers(RELOADS, client=FakeClient({"hub-dns": dns, "hub-frontend": front}))
    assert dns.exec_calls == 1
    assert front.exec_calls == 0  # skip : config chargée au démarrage
    assert any("hub-frontend" in r.message and "reporté" in r.message for r in caplog.records)


def test_exited_container_is_skipped():
    front = FakeContainer("exited")
    dns = FakeContainer("running")
    _reload_containers(RELOADS, client=FakeClient({"hub-dns": dns, "hub-frontend": front}))
    assert front.exec_calls == 0


def test_absent_container_is_skipped():
    dns = FakeContainer("running")
    _reload_containers(
        RELOADS, client=FakeClient({"hub-dns": dns}, missing={"hub-frontend"}))
    assert dns.exec_calls == 1  # hub-dns exec ; hub-frontend skip


def test_transient_exec_retried_then_succeeds():
    front = FakeContainer("running", exec_behaviors=[RuntimeError("409 Conflict"), 0])
    dns = FakeContainer("running")
    _reload_containers(
        RELOADS, exec_retry_s=5.0, poll_s=0.0,
        client=FakeClient({"hub-dns": dns, "hub-frontend": front}))
    assert front.exec_calls == 2  # 1er coup transitoire, 2e OK


def test_transient_then_stopped_is_skipped():
    # 409 juste après le check, le conteneur quitte « running » entre-temps
    # (setstatus appliqué AVANT le raise du même appel) → skip au retry
    front = FakeContainer(
        "running", exec_behaviors=[("setstatus", "exited"), RuntimeError("409 Conflict")])
    dns = FakeContainer("running")
    _reload_containers(
        RELOADS, exec_retry_s=5.0, poll_s=0.0,
        client=FakeClient({"hub-dns": dns, "hub-frontend": front}))
    assert front.exec_calls == 1  # pas de 2e exec (skip)


def test_transient_exhausted_while_running_raises():
    front = FakeContainer("running", default=RuntimeError("boom"))
    dns = FakeContainer("running")
    with pytest.raises(RuntimeError, match="hub-frontend"):
        _reload_containers(
            RELOADS, exec_retry_s=1.0, poll_s=0.0,
            client=FakeClient({"hub-dns": dns, "hub-frontend": front}))
