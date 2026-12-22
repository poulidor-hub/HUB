# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""
Règle anti-bruit du cycle auth — marquage error_type « auth_cycle ».

Constat (docs/DESIGN_LOGS_BRUIT_AUTH.md) : à des centaines d'utilisateurs, les
401 bénins du cycle d'authentification (access token expiré → refresh → replay
de la requête, ~1-2 lignes/session/jour) saturent la page « Logs d'erreurs
HTTP » et noient le vrai signal (403, 5xx, tokens révoqués, erreurs métier).

Philosophie (option B « marquer le bruit, masquer par défaut ») : tout reste
TRACÉ en base (aucune perte d'audit, rétention inchangée). Ces lignes reçoivent
simplement error_type = "auth_cycle" au lieu de "authentication" — les vues et
endpoints audit les masquent par défaut (Tasks 2-4).

JAMAIS du bruit (restent "authentication", visibles par défaut) :
- « Token révoqué » (signal de détection de vol/réutilisation post-grâce) ;
- « Utilisateur non trouvé » ;
- tout autre chemin que les 3 self-service du cycle auth ;
- tout autre message (403 M2M, details structurés dict-like, etc.).

Listes maintenues en dur dans ce module, même philosophie que les exclusions
existantes de `http_exception_handler` (pas de règles configurables en base).
"""

# --- Chemins self-service du cycle auth (match exact) ---
AUTH_CYCLE_PATHS: tuple[str, ...] = (
    "/api/auth/me",
    "/api/auth/token",
    "/api/auth/token/refresh",
)

# --- Messages 401 bénins du cycle, tolérés sur TOUS les chemins ci-dessus ---
# Chaînes figées telles que produites par le code réel :
# - hub/app/auth.py::verify_token : « Token expiré » / « Token invalide »
# - hub/app/auth.py::oauth2_scheme (OAuth2PasswordBearer, auto_error) :
#   « Not authenticated » (entête Authorization absent)
# - hub/app/routes/auth.py l.249 et l.1123 : « Refresh token invalide ou expiré »
AUTH_CYCLE_MESSAGES: frozenset[str] = frozenset({
    "Token expiré",
    "Token invalide",
    "Refresh token invalide ou expiré",
    "Not authenticated",
})

# --- Messages tolérés UNIQUEMENT sur /api/auth/me (self-service strict) ---
AUTH_CYCLE_ME_ONLY_MESSAGES: frozenset[str] = frozenset({
    "Non authentifié",
})

# --- Type d'erreur du bruit de cycle auth ---
# Valeur portée par la colonne error_type existante (String) : AUCUNE migration.
# Consommé par les endpoints audit (Task 2) et l'UI (Task 4).
ERROR_TYPE_AUTH_CYCLE: str = "auth_cycle"

# --- Sonde de disponibilité ignorée dans les logs d'erreurs HTTP (404) ---
# Match EXACT du chemin (pas un préfixe) : /api/version/xyz reste loggé.
IGNORED_PROBE_PATHS: frozenset[str] = frozenset({"/api/version"})


def is_auth_cycle_noise(path: str, message: str) -> bool:
    """True si le couple (chemin, message) correspond au bruit bénin du cycle auth.

    Match EXACT de chaîne sur les deux paramètres : tout écart (autre chemin,
    autre message — « Token révoqué », « Utilisateur non trouvé », detail
    structuré dict-like…) reste hors règle et garde son error_type historique.
    """
    if path not in AUTH_CYCLE_PATHS:
        return False
    if message in AUTH_CYCLE_MESSAGES:
        return True
    return path == "/api/auth/me" and message in AUTH_CYCLE_ME_ONLY_MESSAGES


def is_ignored_probe_path(path: str) -> bool:
    """True uniquement pour la sonde /api/version (match exact, pas de préfixe)."""
    return path in IGNORED_PROBE_PATHS
