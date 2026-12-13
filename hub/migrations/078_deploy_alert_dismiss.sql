-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

-- Migration 078 : acquittement du badge « Échec déploiement » (dashboard).
-- deploy_alert_dismissed_job_id : id du DERNIER job failed acquitté par un
-- admin — le badge n'est plus rendu tant que last_deployment.job_id est égal
-- à cette valeur, et réapparaît dès qu'un NOUVEL échec survient (id différent)
-- ou après un déploiement réussi. Rien n'est jamais effacé : ni le miroir
-- update_jobs, ni le journal hôte (source de vérité).
-- Idempotent (IF NOT EXISTS) : une installation neuve matérialise déjà cette
-- colonne via create_all, le modèle la déclare en bout de table (bout où
-- ALTER la pose).
-- Aucun point-virgule dans les commentaires (le runner découpe le SQL dessus)

ALTER TABLE applications ADD COLUMN IF NOT EXISTS deploy_alert_dismissed_job_id VARCHAR(64);
