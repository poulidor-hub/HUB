-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

-- Migration: 081_app_usage_segments_last_seen
-- Description: Preuve de présence par segment d'usage (last_seen_at) : un segment ouvert sans preuve depuis app_idle_minutes est fermé par le balayage.

ALTER TABLE app_usage_segments ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMP;
UPDATE app_usage_segments SET last_seen_at = COALESCE(ended_at, started_at) WHERE last_seen_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_app_usage_segments_open ON app_usage_segments (session_id, last_seen_at) WHERE ended_at IS NULL;
