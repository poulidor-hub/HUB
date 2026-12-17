-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

-- Migration 079 : traçabilité d'origine hub-mcp dans l'audit du Hub (chantier 1).
-- Colonne `origin` sur audit_logs : d'où vient la requête vue par le Hub
-- (header X-Hub-Via sanitisé, ex. "hub-mcp"). Sanitisation côté application
-- (regex ^[a-zA-Z0-9._-]{1,50}$, troncature 50, non conforme → NULL) : la
-- colonne reste NULLABLE, sans default — pas de backfill, les écritures
-- historiques et les writers qui ne renseignent pas l'origine restent à NULL.
-- Index PARTIEL (WHERE origin IS NOT NULL) : les entrées sans origine (écrasante
-- majorité) sont exclues de l'index. Le modèle ORM ne déclare PAS index=True
-- (un index plein create_all divergerait de cette migration).
-- Le header est un marqueur de traçabilité, JAMAIS une autorisation.
-- Aucun point-virgule dans les commentaires (le runner découpe le SQL dessus).

ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS origin VARCHAR(50);
CREATE INDEX IF NOT EXISTS idx_audit_logs_origin ON audit_logs (origin) WHERE origin IS NOT NULL;

COMMENT ON COLUMN audit_logs.origin IS 'Origine de la requête (header X-Hub-Via sanitisé, ex. hub-mcp), NULL = accès direct';
