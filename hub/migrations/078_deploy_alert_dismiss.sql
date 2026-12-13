-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

-- Migration 078 : acquittement du badge « Échec déploiement » (dashboard).
-- deploy_alert_dismissed_job_id : id du DERNIER job failed acquitté par un
-- admin — le badge n'est plus rendu tant que last_deployment.job_id est égal
-- à cette valeur, et réapparaît dès qu'un NOUVEL échec survient (id différent)
-- ou après un déploiement réussi. Rien n'est jamais effacé : ni le miroir
-- update_jobs, ni le journal hôte (source de vérité).
-- Capacité alignée sur UpdateJob.id (String(80) — 75 caractères au plus,
-- 22 + kind + slug de 50) : 64 était trop court, l'UPDATE échouait sous
-- PostgreSQL pour les slugs longs (revue du 13/12/2026).
-- NB : contrairement à la 077 (colonne posée en bout de table update_jobs),
-- le modèle déclare celle-ci en MILIEU de classe Application — la parité
-- create_all / base migrée n'est PAS assurée ici (tous les accès SQL du Hub
-- nomment leurs colonnes, aucun impact d'exécution, convention 075).
-- Idempotent (IF NOT EXISTS) : une installation neuve matérialise déjà cette
-- colonne via create_all.
-- Aucun point-virgule dans les commentaires (le runner découpe le SQL dessus)

ALTER TABLE applications ADD COLUMN IF NOT EXISTS deploy_alert_dismissed_job_id VARCHAR(80);
