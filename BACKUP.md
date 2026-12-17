# 🔄 Système de Snapshot/Sauvegarde HUB

Ce document décrit le système de snapshots complets du Hub : sauvegarde intégrale (PostgreSQL + fichiers + backups apps + config Docker), chiffrée et stockée sur S3/MinIO.

## 📦 Ce qui est inclus dans un snapshot

| Élément | Inclus | Collecteur |
|---------|--------|------------|
| **Toute la base PostgreSQL** | Toutes les tables (users, apps, rôles, profils, messages, audit, etc.) | `pg_dump --format=custom` |
| **Fichiers secrets** | Clés JWT, `.env` des service accounts, clés de chiffrement | `secrets.tar` |
| **Backups applicatifs** | Tous les ZIP de backup stockés dans `storage/backups/` | `storage_backups.tar` |
| **Config Docker** | `docker-compose.yml`, `VERSION`, `env.template` | copie directe |
| **Derniers backups d'apps** | Backup le plus récent de chaque app active | déclenchement via `perform_app_backup()` |
| **Code des apps (`APPS/`)** | Code + config + `.git` (sans node_modules & artefacts régénérables) | `apps/apps_code.tar` |

## 🖥️ Interface Web

Menu Admin → **Snapshots** permet de :
- **Créer** un snapshot manuel (bouton "Créer maintenant")
- **Suivre** la progression en temps réel (pg_dump → archivage → apps → chiffrement → upload S3)
- **Lister** les snapshots existants (statut, taille, date)
- **Configurer** le cron, la rétention, et le stockage S3
- **Restaurer** un snapshot sur le Hub existant
- **Télécharger** un snapshot (pour restauration bare-metal)

## 🚀 API REST

| Méthode | Endpoint | Rôle |
|---------|----------|------|
| `GET` | `/api/admin/snapshots` | Liste des snapshots |
| `POST` | `/api/admin/snapshots` | Déclencher un snapshot manuel |
| `GET` | `/api/admin/snapshots/in-progress` | Progression du snapshot en cours |
| `GET` | `/api/admin/snapshots/config` | Lire la configuration |
| `PUT` | `/api/admin/snapshots/config` | Modifier la configuration |
| `GET` | `/api/admin/snapshots/{id}` | Détail d'un snapshot |
| `DELETE` | `/api/admin/snapshots/{id}` | Supprimer un snapshot |
| `POST` | `/api/admin/snapshots/{id}/restore` | Restaurer (hub existant) |
| `POST` | `/api/admin/snapshots/{id}/restore/preview` | Prévisualiser le contenu |
| `GET` | `/api/admin/snapshots/{id}/download` | Télécharger le snapshot |

## ⚙️ Configuration

```bash
# Définir le cron (ex: quotidien à 2h du matin)
curl -X PUT "http://localhost:8000/api/admin/snapshots/config" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"snapshot_cron": "0 2 * * *"}'

# Définir la rétention (max 10 snapshots, âge minimum 48h)
curl -X PUT "http://localhost:8000/api/admin/snapshots/config" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"snapshot_retention_max": 10, "snapshot_retention_min_age_hours": 48}'

# Configurer S3/MinIO
curl -X PUT "http://localhost:8000/api/admin/snapshots/config" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "s3_endpoint": "https://s3.example.com",
    "s3_bucket": "hub-snapshots",
    "s3_region": "eu-west-1",
    "s3_access_key": "xxx",
    "s3_secret_key": "xxx"
  }'
```

## 🔄 Restauration bare-metal (nouvelle machine)

> ⚠️ **Prérequis vital** : les snapshots sont chiffrés par enveloppe hybride
> (AES-256-GCM + RSA) avec la paire `secrets/backup_private_key.pem` /
> `backup_public_key.pem` (depuis v3.59.0 ; auparavant la clé JWT). Le
> déchiffrement essaie automatiquement : clé backup → trousseau
> `secrets/jwt_keys/` → clé JWT legacy — les snapshots anciens restent lisibles.
> **Sans copie hors-ligne de ces clés, aucun snapshot n'est récupérable.**
> Conserver hors de la machine (coffre hubctl `export_recovery` + copie Offline) :
> 1. `secrets/` complet (paire backup, trousseau `jwt_keys/`, clé JWT incluse)
> 2. Les fichiers `.env` (HUB_base et APPS/*)

### Procédure semi-automatique (recommandée)

```bash
# 1. Reconstruire l'environnement (le compose du HUB n'est PAS dans le snapshot)
git clone <repo POULIDOR> && cd HUB_base
#    Restaurer secrets/ et .env depuis le coffre hubctl (export_recovery)

# 2. Builder et démarrer la stack vierge (DB comprise)
make build && make up-prod          # attendre hub-api healthy

# 3. Déposer l'archive du snapshot (UI admin → Snapshots → ⬇, API download, ou S3)
cp snapshot_{uuid}.tar.zst.enc storage/snapshots/

# 4. Créer la ligne de métadonnées (machine neuve = base vide, l'API ne peut pas le faire)
docker compose exec db psql -U hubadmin -d hub_auth -c \
  "INSERT INTO hub_snapshots (snapshot_id, status, created_by, created_at, local_path)
   VALUES ('{uuid}', 'success', 'pra', now(), '/code/storage/snapshots/snapshot_{uuid}.tar.zst.enc');"

# 5. Demander la restauration et redémarrer
docker exec hub-api sh -c "echo '{uuid}' > /code/storage/pending_restore.txt"
docker compose restart hub-api
```

Au redémarrage, l'entrypoint détecte `pending_restore.txt` et lance
`restore_snapshot.py` : déchiffrement → `pg_restore --clean --if-exists` →
extraction `secrets.tar` + `storage_backups.tar` + **`apps_code.tar` vers
`../APPS`** → (option) reset du mot de passe admin. Les migrations
manquantes sont rejouées automatiquement au boot (`apply_migrations()`) :
restaurer un snapshot ancien sur une image récente est sûr.

💡 **Mot de passe admin perdu** : définir `ADMIN_PASSWORD=nouveau_mdp` dans
le `.env` avant l'étape 5 — le script le réinitialise.

### Redémarrer les apps et réinjecter leurs données

```bash
# 6a. Rebuilder chaque app depuis le code restauré (images non incluses au snapshot)
cd APPS/<app> && make build && make up   # répéter par app

# 6b. Réinjecter les données : UI admin → Backups → Restaurer, ou API :
curl -X POST "http://localhost:8000/api/apps/{slug}/backup/{backup_id}/restore" \
  -H "Authorization: Bearer $TOKEN"
```

Les lignes `app_backups` (et leurs `backup_id`) sont restaurées avec la DB
du HUB à l'étape 5 → l'UI fonctionne directement. Les apps doivent être
**démarrées** pour accepter leur restore (endpoint côté app) : c'est une
étape du runbook, pas du restart automatique.

### Limites connues

| # | Limite | Contournement |
|---|--------|---------------|
| 1 | `docker-compose.yml` du HUB absent du snapshot (le collector cherche `/code/docker-compose.yml`, inexistant dans le conteneur) | `git clone` du repo |
| 2 | Images Docker des apps non capturées (par design) | `make build` depuis le code restauré |
| 3 | Déploiement sans montage `../APPS` : capture ignorée (warning), restauration sautée | Extraction manuelle : voir `apps/apps_code.tar` dans l'archive |
| 4 | Restaurer via l'API (`POST /api/admin/snapshots/{id}/restore`) sur un Hub **en production** réécrit aussi le code APPS/ en place (montage rw) | Réservé au PRA / à assumer explicitement |

> ℹ️ L'export self-backup (ZIP `environment.json`) embarque les clés (JWT +
> backup) à titre de matériau hors-ligne uniquement : **l'import du zip ne
> restaure pas les clés** dans `secrets/`. La récupération passe par le coffre
> hubctl (`export_recovery`) + le `secrets.tar` des snapshots.

## ✅ Test de restaurabilité automatisé

Un snapshot qui ne se restaure plus n'est qu'un fichier mort : la commande
`hubctl vault verify` (côté hubctl, sur l'hôte) rejoue **réellement** la
restauration dans un PostgreSQL **éphémère** — un conteneur Docker jetable
(`postgres:17-alpine`, `--rm`, réseau dédié, supprimé même en cas de
timeout), **jamais** le conteneur `hub-db` du Hub. Aucune écriture sur la
base en production. L'image **suit le client pg_dump de hub-api**
(17.x → format d'archive 1.16 : un pg_restore plus ancien refuse de lire
les dumps du Hub) — fix premier run réel du 17/12/2026, l'ancienne image
16-alpine ne savait pas les ouvrir.

### Ce que ça teste

Chaîne « deux artefacts, un conteneur » — le conteneur éphémère porte deux
bases jetables :

| Base | Artefact testé | Vérifications |
|------|----------------|---------------|
| `db_full` | **Dernier snapshot full** du Hub : extraction tar+zstd, déchiffrement (clé backup), `pg_restore` | checksum du `.enc` (si enregistré en base), schéma parsable, nb tables ≥ 7, `users ≥ 1` |
| `db_coffre` | **Dump data-only du coffre** rejoué sur un schéma seul (issu du même snapshot) | replay sans erreur (`ON_ERROR_STOP=1`) + row counts identiques |

Le test `db_coffre` est la sentinelle anti-régression : si une évolution
future du schéma casse le replay du dump du coffre, le verdict passe à
`fail` — bien avant la vraie restauration d'urgence.

Pré-checks avant tout déchiffrement : espace disque ≥ 3× la taille du
snapshot sous `PARC_ROOT` (sinon `error/disk`, pas de FAIL ambigu à 3 h du
matin) ; snapshot vieux de moins de 2 minutes (écriture en cours) →
`skipped`, le prochain run rejugera.

### Commande manuelle

```bash
hubctl vault verify                     # verdict + résumé (défaut : timeout 1800 s)
hubctl vault verify --json              # rapport JSON complet (étapes, durées, compteurs)
hubctl vault verify --timeout 3600      # parc volumineux
hubctl vault verify --keep-on-failure   # conserve conteneur + logs pour le diagnostic
```

Codes retour (scriptable) : `pass`/`skipped` → 0, `fail` → 1, `error` → 2.

### Timer hebdomadaire

Le test tourne **tout seul chaque semaine** via le timer systemd
`hubctl-verify.timer` (paire service/timer installée par hubctl, même
mécanique que `hubctl-repair.timer`) : défaut **dimanche 03:30**
(`OnCalendar=Sun *-*-* 03:30`, syntaxe systemd, `Persistent=true` — un run
manqué est rattrapé au démarrage). L'horaire se modifie en éditant l'unité
rendue puis `systemctl daemon-reload` :

```bash
systemctl list-timers hubctl-verify.timer   # prochaine exécution planifiée
journalctl -u hubctl-verify.service         # journal du dernier run
```

### Lire le verdict

Le verdict est persisté dans le marker JSON `last_verify.json`
(`verdict`, `cause`, `snapshot_id`, étapes avec durées, compteurs
`db_full`) et affiché par :

```bash
hubctl vault status
# dernier test restaurabilité : PASS (2026-12-17T22:47:31+00:00)
# … ou : dernier test restaurabilité : jamais exécuté
```

| Verdict | Signification | Action |
|---------|---------------|--------|
| `pass` | Les deux artefacts se restaurent et rejouent | Rien — tout va bien |
| `skipped` | Snapshot en cours d'écriture (âge < 2 min) | Aucune — le prochain run rejugera |

En cas de `fail` : lire d'abord la **cause** et les étapes détaillées du marker (`last_verify.json`) avant toute action lourde — un `fail` ne signifie pas toujours un artefact corrompu (ex. réel du 17/12/2026 : dérive de format entre le pg_dump de hub-api et le pg_restore du conteneur de vérification).
| `fail` | Problème d'artefact : clé absente, dump non parsable, replay cassé, counts divergents | Suivre « Restauration bare-metal » ci-dessus ; relancer avec `--keep-on-failure` pour diagnostiquer |
| `error` | Problème d'environnement : docker injoignable, disque insuffisant | Corriger l'environnement puis relancer `hubctl vault verify` |

💡 En cas de `fail` récurrent : vérifier la clé backup hors-ligne
(`hubctl vault export_recovery`) et la cohérence des `.env`
(`hubctl vault check_divergence`). Aucune valeur de secret ne figure
jamais dans le marker ni dans les logs.

## 📋 Rétention

La rétention est appliquée après chaque snapshot réussi :
- **Nombre max** (`snapshot_retention_max`, défaut: 7) : garder les N derniers
- **Âge minimum** (`snapshot_retention_min_age_hours`, défaut: 24) : ne jamais supprimer ceux de moins de X heures
- La suppression supprime le fichier S3 et la ligne en base

## 🔐 Sécurité

- Le snapshot est chiffré **avant** upload S3 (AES-256-GCM + enveloppe RSA)
- S3 ne voit que des données opaques
- La clé privée RSA est nécessaire pour déchiffrer
- Les secrets service accounts (.env) sont préservés dans `secrets.tar`
- Les clés JWT sont incluses dans `secrets.tar`

## 📁 Format de l'archive

```
snapshot_{uuid}.tar.zst.enc
  ├── manifest.json
  ├── postgres/
  │   └── full_dump.pgdump
  ├── files/
  │   ├── storage_backups.tar
  │   └── secrets.tar
  ├── docker/
  │   ├── env.template              ← template .env pour déploy bare-metal
  │   └── VERSION
  └── apps/
      ├── apps_code.tar              ← code + config + .git de APPS/
      └── {slug}/
          └── backup_{uuid}.zip
```

## 🆚 Ancien système (obsolète)

L'export/import d'environnement JSON (`backup.py`, `export_env.py`, `import_env.py`) et les backup clusters ont été supprimés et remplacés par le système de snapshots. Les backups applicatifs individuels (`app_backups.py`) restent inchangés.
