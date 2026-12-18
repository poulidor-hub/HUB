-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

-- Migration 080 : plans d'approbation des mises à jour visibles par tous les
-- admins (système de mises à jour).
-- approval_notified : drapeau dédié de notification d'attente d'approbation
-- — une seule notification « en attente » par job, posée par le miroir à la
-- transition (distinct du drapeau notified du verdict). NOT NULL à défaut
-- serveur false : les lignes migrées naissent non notifiées, un INSERT SQL
-- nu qui omet la colonne reste accepté.
-- refused : refus de la mise à jour, dérivé par le miroir.
-- awaiting_since : horodatage moteur de l'entrée en attente d'approbation.
-- Idempotent (IF NOT EXISTS) : une installation neuve matérialise déjà ces
-- colonnes via create_all, le modèle les déclare en bout de table (bout où
-- ALTER les pose).
-- Aucun point-virgule dans les commentaires (le runner découpe le SQL dessus)

ALTER TABLE update_jobs ADD COLUMN IF NOT EXISTS approval_notified BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE update_jobs ADD COLUMN IF NOT EXISTS refused BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE update_jobs ADD COLUMN IF NOT EXISTS awaiting_since TIMESTAMP;
