# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Moteur de snapshot: orchestre les collecteurs, assemble l'archive,
chiffre et upload vers S3.
"""
import asyncio
import hashlib
import json
import logging
import os
import shutil
import tarfile
import tempfile
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

import zstandard as zstd
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import HubSnapshot, utcnow
from app.snapshot_collectors import (
    run_pg_dump, run_files_tar, run_app_backups, run_docker_config,
    run_apps_code_tar,
)
from app.snapshot_config import get_snapshot_config
from app.snapshot_s3 import upload_to_s3
from app.snapshot_crypto import encrypt_file
from app.config import get_settings

logger = logging.getLogger(__name__)

SECRETS_DIR = Path("/code/secrets")
SNAPSHOT_STORAGE_DIR = Path("/code/storage/snapshots")  # monkeypatchable en test
SETTINGS = get_settings()

# Chunks du pipeline d'assemblage : payload multi-Go jamais entier en RAM
# (incident OOM 29/10/2026 : cctx.compress(src.read()) + read_bytes() ont
# OOM-killé le container hub-api, memcg 2 Go, sur un snapshot de 4,4 Go).
_ARCHIVE_CHUNK = 4 * 1024 * 1024


class SnapshotCreationError(Exception):
    def __init__(self, message: str):
        self.message = message
        super().__init__(message)


# ─── Émission SSE `snapshot_progress` (Task 6 temps réel Hub) ─────────

# Statuts DB → contrat SSE : `pending`/`assembling`/`uploading` sont des
# étapes d'un snapshot EN COURS (le GET /in-progress les filtre) →
# `running`. `idle` n'est jamais émis par le moteur : c'est le « rien en
# cours » du GET /in-progress, pas un état produit ici.
_SNAPSHOT_SSE_STATUS = {
    "pending": "running",
    "running": "running",
    "assembling": "running",
    "uploading": "running",
    "success": "done",
    "failed": "failed",
}

# Throttle ≥ 2 s (plan Task 6 — « ne jamais marteler ») : les changements
# de progression rapprochés sont ABANDONNÉS — le refetch front (déclenché
# par l'event suivant) et son secours 10 s rattrapent l'état réel. Les
# verdicts (done/failed) contournent le throttle : un verdict perdu
# figerait le suivi jusqu'au rattrapage du secours.
SNAPSHOT_EMIT_MIN_INTERVAL_S = 2.0
_last_snapshot_emit_mono = 0.0


def _snapshot_duration_human(snapshot: HubSnapshot) -> str:
    """Durée écoulée, même format que HubSnapshotResponse.duration_human
    (« 42s », « 5m 12s », « 1h 02m ») ; en cours : depuis created_at."""
    created = getattr(snapshot, "created_at", None)
    if not created:
        return ""
    ended = getattr(snapshot, "completed_at", None) or utcnow()
    secs = max(int((ended - created).total_seconds()), 0)
    if secs < 60:
        return f"{secs}s"
    if secs < 3600:
        return f"{secs // 60}m {secs % 60}s"
    return f"{secs // 3600}h {(secs % 3600) // 60}m"


async def _emit_snapshot_progress(snapshot: HubSnapshot, *, terminal: bool = False) -> None:
    """Émet `snapshot_progress` aux admins APRÈS un commit de progression.

    Import local depuis app.routes.events (pattern health_checker.py:466 /
    Review Focus 4 : aucun import circulaire, l'attribut est résolu à
    l'appel — convention de test : monkeypatch de
    app.routes.events.send_to_admins). Best-effort : une panne SSE ne fait
    JAMAIS échouer un snapshot. Contrat complet : routes/events.py.
    """
    global _last_snapshot_emit_mono
    now = time.monotonic()
    if not terminal and (now - _last_snapshot_emit_mono) < SNAPSHOT_EMIT_MIN_INTERVAL_S:
        return
    _last_snapshot_emit_mono = now
    try:
        from app.routes.events import send_to_admins
        await send_to_admins("snapshot_progress", {
            "status": _SNAPSHOT_SSE_STATUS.get(snapshot.status, snapshot.status),
            "progress_percent": snapshot.progress_percent or 0,
            "duration_human": _snapshot_duration_human(snapshot),
        })
    except Exception:
        logger.warning("Émission snapshot_progress impossible (%s)",
                       snapshot.snapshot_id, exc_info=True)


async def _commit_progress(db: AsyncSession, snapshot: HubSnapshot,
                           step: str, percent: int) -> None:
    """Progression d'étape : écrit, COMMITTE puis émet — un event annoncé
    est un fait committé (pas de course refetch front ↔ écriture)."""
    _update_progress(snapshot, step, percent)
    await db.commit()
    await _emit_snapshot_progress(snapshot)


def _assemble_and_compress(temp_dir: Path, archive_path: Path) -> int:
    """Assemble le contenu de temp_dir en tar puis compresse en zstd, en streaming.

    - Le tar est écrit fichier par fichier (``tarfile.add`` lit depuis le disque).
    - La compression lit le tar par chunks (``copy_stream``) : RAM constante.
    - La taille source est « pledged » à zstd pour que le frame embarque le
      content-size — requis par la décompression one-shot de restore_snapshot.py
      (``dctx.decompress(data)`` sans max_output_size).

    Retourne la taille de l'archive .tar.zst produite.
    """
    files_to_add = []
    for root, dirs, filenames in os.walk(temp_dir):
        for fn in filenames:
            full = Path(root) / fn
            if full.suffix != ".enc":
                files_to_add.append(full)

    tmp_tar = tempfile.NamedTemporaryFile(suffix=".tar", delete=False)
    tmp_tar.close()
    tar_path = Path(tmp_tar.name)
    try:
        with tarfile.open(tar_path, "w") as tar:
            for f in files_to_add:
                tar.add(str(f), arcname=str(f.relative_to(temp_dir)))
        cctx = zstd.ZstdCompressor(level=3)
        with open(tar_path, "rb") as src, open(archive_path, "wb") as dst:
            cctx.copy_stream(src, dst, size=tar_path.stat().st_size)
    finally:
        tar_path.unlink(missing_ok=True)
    return archive_path.stat().st_size


def _sha256_file(path: Path) -> str:
    """SHA-256 d'un fichier par chunks de 4 Mo (jamais read_bytes())."""
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(_ARCHIVE_CHUNK):
            digest.update(chunk)
    return digest.hexdigest()


async def create_snapshot(
    db: AsyncSession,
    *,
    created_by: str = "admin",
    snapshot_id: Optional[str] = None,
) -> str:
    if snapshot_id:
        result = await db.execute(
            select(HubSnapshot).where(HubSnapshot.snapshot_id == snapshot_id)
        )
        snapshot = result.scalar_one()
        snapshot.status = "running"
        snapshot.progress_step = "queued"
        snapshot.created_at = utcnow()
        await db.commit()
        await db.refresh(snapshot)
    else:
        snapshot_id = str(uuid.uuid4())
        snapshot = HubSnapshot(
            snapshot_id=snapshot_id,
            status="running",
            progress_step="queued",
            created_by=created_by,
            created_at=utcnow(),
        )
        db.add(snapshot)
        await db.commit()
        await db.refresh(snapshot)

    # Début du suivi temps réel (Task 6) : la ligne est committée, le
    # statut « running » peut être annoncé aux admins.
    await _emit_snapshot_progress(snapshot)

    temp_dir = Path(tempfile.mkdtemp(prefix=f"hub_snapshot_{snapshot_id}_"))
    logger.info(f"[SNAPSHOT] {snapshot_id}: demarrage (createur={created_by})")

    try:
        config = await get_snapshot_config(db)

        disk_usage = shutil.disk_usage(temp_dir)
        if disk_usage.free < 2 * 1024 * 1024 * 1024:
            raise SnapshotCreationError(
                f"Espace disque insuffisant: {disk_usage.free // 1024 // 1024} Mo disponibles"
            )

        pg_stats = {}
        files_stats = {}
        apps_stats = {}
        docker_stats = {}
        apps_code_stats = {}
        pg_dump_checksum = None

        if snapshot.include_pg_dump:
            await _commit_progress(db, snapshot, "pg_dump", 10)
            pg_stats = await run_pg_dump(temp_dir, SETTINGS.database_url)
            # Checksum du dump calculé juste après pg_dump (C4-bis) : persisté
            # dans le manifest, relu post-déchiffrement par `hubctl vault
            # verify` (chunks 4 Mo, hors event loop — dumps multi-Go).
            pg_dump_checksum = await asyncio.to_thread(
                _sha256_file, temp_dir / "postgres" / "full_dump.pgdump"
            )
            logger.info(f"[SNAPSHOT] {snapshot_id}: pg_dump OK ({pg_stats.get('size_bytes', 0)} bytes)")

        if snapshot.include_files:
            await _commit_progress(db, snapshot, "files_tar", 20)
            files_stats = await run_files_tar(temp_dir)
            logger.info(f"[SNAPSHOT] {snapshot_id}: files_tar OK ({files_stats.get('files_count', 0)} fichiers, {files_stats.get('size_bytes', 0)} bytes)")

        if snapshot.include_apps_code:
            await _commit_progress(db, snapshot, "apps_code", 30)
            apps_code_stats = await run_apps_code_tar(temp_dir)
            logger.info(f"[SNAPSHOT] {snapshot_id}: apps_code OK ({apps_code_stats.get('size_bytes', 0)} bytes, {apps_code_stats.get('apps_count', 0)} apps)")

        if snapshot.include_app_backups:
            await _commit_progress(db, snapshot, "app_backups", 40)
            apps_stats = await run_app_backups(db, temp_dir, snapshot)
            if apps_stats:
                snapshot.apps_count = apps_stats.get("total", 0)
                snapshot.apps_succeeded = apps_stats.get("succeeded", 0)
                snapshot.apps_failed = apps_stats.get("failed", 0)
                logger.info(f"[SNAPSHOT] {snapshot_id}: app_backups OK ({apps_stats.get('succeeded', 0)}/{apps_stats.get('total', 0)})")

        if snapshot.include_docker_config:
            await _commit_progress(db, snapshot, "docker_config", 70)
            docker_stats = await run_docker_config(temp_dir)
            logger.info(f"[SNAPSHOT] {snapshot_id}: docker_config OK ({docker_stats.get('size_bytes', 0)} bytes)")

        await _commit_progress(db, snapshot, "assembling", 80)

        # Manifest
        checksums = {}
        if pg_dump_checksum:
            checksums["pg_dump"] = pg_dump_checksum
        manifest_path = temp_dir / "manifest.json"
        manifest = {
            "version": "1.0",
            "snapshot_id": snapshot_id,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "hub_version": _read_version(),
            "collectors": {
                "pg_dump": {"size_bytes": pg_stats.get("size_bytes", 0), "duration_ms": pg_stats.get("duration_ms", 0)},
                "files": {"size_bytes": files_stats.get("size_bytes", 0), "files_count": files_stats.get("files_count", 0)},
                "apps_code": {
                    "size_bytes": apps_code_stats.get("size_bytes", 0),
                    "apps_count": apps_code_stats.get("apps_count", 0),
                },
                "docker_config": {"size_bytes": docker_stats.get("size_bytes", 0)},
                "app_backups": {
                    "total": apps_stats.get("total", 0),
                    "succeeded": apps_stats.get("succeeded", 0),
                    "failed": apps_stats.get("failed", 0),
                },
            },
            "apps": apps_stats.get("app_entries", []),
            "checksums": checksums,
        }
        manifest_path.write_text(json.dumps(manifest, indent=2, default=str))

        # Assemble tar + compression zstd en streaming, hors event loop
        # (to_thread) : Hub réactif pendant l'assemblage, RAM constante.
        archive_path = temp_dir / f"snapshot_{snapshot_id}.tar.zst"
        archive_size = await asyncio.to_thread(_assemble_and_compress, temp_dir, archive_path)
        logger.info(f"[SNAPSHOT] {snapshot_id}: archive .tar.zst = {archive_size} bytes")

        # Encrypt
        await _commit_progress(db, snapshot, "encrypt", 90)

        encrypted_path = temp_dir / f"snapshot_{snapshot_id}.tar.zst.enc"
        await asyncio.to_thread(_encrypt_file, archive_path, encrypted_path)
        archive_path.unlink()

        checksum = await asyncio.to_thread(_sha256_file, encrypted_path)

        # Sauvegarde locale
        storage_dir = SNAPSHOT_STORAGE_DIR
        storage_dir.mkdir(parents=True, exist_ok=True)
        local_dest = storage_dir / f"snapshot_{snapshot_id}.tar.zst.enc"
        shutil.copy2(encrypted_path, local_dest)
        snapshot.local_path = str(local_dest)
        logger.info(f"[SNAPSHOT] {snapshot_id}: sauvegarde locale -> {local_dest}")

        # Upload S3
        s3_endpoint = config.get("s3_endpoint", "")
        if s3_endpoint and config.get("s3_access_key"):
            await _commit_progress(db, snapshot, "upload", 95)

            prefix = config.get("s3_prefix", "prod/").rstrip("/")
            s3_key = f"{prefix}/snapshot_{snapshot_id}.tar.zst.enc" if prefix else f"snapshot_{snapshot_id}.tar.zst.enc"

            await upload_to_s3(
                encrypted_path, config["s3_bucket"], s3_key,
                s3_endpoint, config["s3_access_key"], config["s3_secret_key"],
                config.get("s3_region", "eu-west-1"),
            )
            snapshot.s3_bucket = config["s3_bucket"]
            snapshot.s3_key = s3_key

        snapshot.status = "success"
        snapshot.progress_percent = 100
        snapshot.progress_step = "done"
        snapshot.total_size_bytes = archive_size
        snapshot.checksum_sha256 = checksum
        snapshot.manifest = manifest
        snapshot.completed_at = utcnow()
        snapshot.retention_policy = {
            "max_count": config.get("snapshot_retention_max", 7),
            "min_age_hours": config.get("snapshot_retention_min_age_hours", 24),
        }
        await db.commit()
        # Verdict (Task 6) : TOUJOURS émis — le throttle ne s'applique
        # qu'aux étapes de progression.
        await _emit_snapshot_progress(snapshot, terminal=True)

        from app.snapshot_retention import apply_retention
        await apply_retention(
            db,
            config.get("snapshot_retention_max", 7),
            config.get("snapshot_retention_min_age_hours", 24),
        )

        logger.info(f"Snapshot {snapshot_id} cree avec succes ({archive_size} bytes)")
        return snapshot_id

    except Exception as e:
        logger.error(f"Echec snapshot {snapshot_id}: {e}", exc_info=True)
        snapshot.status = "failed"
        snapshot.error_message = str(e)[:1000]
        snapshot.completed_at = utcnow()
        await db.commit()
        # Verdict d'échec (Task 6) : TOUJOURS émis (throttle contourné).
        await _emit_snapshot_progress(snapshot, terminal=True)
        raise SnapshotCreationError(str(e)) from e

    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


def _update_progress(snapshot: HubSnapshot, step: str, percent: int):
    snapshot.progress_step = step
    snapshot.progress_percent = min(percent, 100)


def _read_version() -> str:
    version_file = Path("/code/VERSION")
    if version_file.exists():
        return version_file.read_text().strip()
    return "unknown"


def _encrypt_file(input_path: Path, output_path: Path):
    """Chiffre un fichier de snapshot — délégué à snapshot_crypto (clé backup)."""
    encrypt_file(input_path, output_path, secrets_dir=SECRETS_DIR)


async def cleanup_stale_snapshots(db: AsyncSession):
    """Kill-switch au demarrage: marque les snapshots 'running' comme 'failed'."""
    from sqlalchemy import update
    await db.execute(
        update(HubSnapshot)
        .where(HubSnapshot.status == "running")
        .values(status="failed", error_message="Snapshot interrompu (redemarrage du Hub)")
    )
    await db.commit()
