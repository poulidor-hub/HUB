# Design — Masquer le bruit du cycle auth dans les logs d'erreurs HTTP

**Date** : 2026-12-22 · **Dépôt** : HUB_base · **Branche** : `feat/error-logs-auth-noise`
**Taille** : petit chantier (backend handler + 4 endpoints + toggle UI + tests)

## Intention & pourquoi

À des centaines d'utilisateurs et de sessions, les 401 bénins du cycle
d'authentification (access token expiré → refresh → replay de la requête, soit
~1-2 lignes/session/jour) saturent visuellement la page « Logs d'erreurs HTTP »
et noient le vrai signal (403, 5xx, tokens révoqués, erreurs métier).
Précédent parc : les 401 SSE (~14 000 lignes/jour) et les 404 hors `/api/` sont
déjà exclus en dur dans `http_exception_handler`.

## Objectifs

- La page des logs montre par défaut le signal utile ; le bruit du cycle auth
  est compté et consultable sur demande.
- Aucune perte d'audit : tout reste tracé en base (rétention 30 j inchangée).
- Le badge « nouvelles erreurs », les KPI et le flux SSE admin ne s'allument
  plus pour du bruit.

## Non-objectifs / anti-objectifs

- Pas de règles d'exclusion configurables en base : liste maintenue en dur dans
  un module, même philosophie que les exclusions existantes.
- Ne pas masquer les signaux de sécurité : « Token révoqué », « Utilisateur non
  trouvé », tout 401 hors chemins self-service, tout 403, tout échec de
  `/api/auth/login` (les alertes `alert_checker` restent sur la table complète).
- Pas de dédup/agrégation d'affichage (option C — ré-ouvrable en seconde vague).

## Approches considérées

1. **A — Écrêtage à la source** (ne plus tracer le cycle normal) : rejetée —
   perte du signal de détection de vol (la réutilisation d'un refresh token
   post-grâce produit exactement ce message) et de l'audit.
2. **B — Marquer le bruit, masquer par défaut** : ✅ retenue — tout reste
   tracé, la vue est apaisée, chantier léger, aucun impact sécurité.
3. **C — Vue groupée par signature** (table regroupée + compteur ×N) :
   rejetée pour cette vague — chantier plus gros, lecture chronologique plus
   le mode par défaut.

## Décisions (le « comment » décidé)

1. **Marquage** : dans `http_exception_handler` (`hub/app/main.py` ~l.936-984),
   un 401 dont le couple (chemin, message) appartient à la règle « cycle auth »
   reçoit `error_type = "auth_cycle"` au lieu de `"authentication"`. La règle
   vit dans une fonction unique `is_auth_cycle_noise(path, message)`, testée
   unitairement :
   - Chemins : `/api/auth/me`, `/api/auth/token`, `/api/auth/token/refresh`
   - Messages : « Token expiré », « Token invalide », « Refresh token invalide
     ou expiré », « Not authenticated »/« Non authentifié » (ce dernier
     uniquement sur `/api/auth/me`)
   - Hors règle (reste `authentication`, visible par défaut) : « Token
     révoqué », « Utilisateur non trouvé », tout autre chemin ou message.
2. **SSE** : pas d'événement `audit_updated` émis pour une erreur `auth_cycle`
   (le badge admin ne s'allume plus pour du bruit).
3. **API** : paramètre `exclude_noise` (défaut `true`) sur
   `GET /api/audit/errors`, `/api/audit/errors/stats`,
   `/api/audit/errors/new-count` et l'export CSV ; le filtre SQL est
   `error_type != 'auth_cycle'` (colonne String existante, **aucune
   migration**). La réponse liste inclut `noise_count` (comptage du bruit sur
   la même période) pour alimenter le bandeau UI.
4. **UI** (`frontend/public/js/modules/audit-errors.js` + `index.html`) :
   switch « Afficher le bruit du cycle auth » (défaut off, persisté en
   localStorage comme les autres préférences de vue), bandeau « N événements de
   cycle auth masqués sur la période » avec bouton « afficher », rendu du type
   `auth_cycle` en badge atténué dans la colonne Type. Les KPI suivent le
   toggle. L'export CSV applique le filtre de la vue courante.
5. **404 `/api/version`** : ajouté aux exclusions en dur du handler (chemin
   exact), même précédent que le 404 hors `/api/`. La recherche de la sonde
   coupable côté hôte est hors périmètre de cette branche.

## Ce qui reste au builder

- Emplacement exact de `is_auth_cycle_noise` (util ou main.py) et de la liste
  des couples (constante lisible).
- Vérifier les chaînes de message exactes telles que produites par
  `hub/app/auth.py` et `hub/app/routes/auth.py` (l.249, l.1123) avant de les
  figer dans la règle.
- Tests : unitaires sur la règle (chaque message × chemin, y compris cas
  négatifs « Token révoqué »), tests API du filtre sur les 4 endpoints, vérif
  UI via `verify-feature` en fin de cycle.
- Afficher `noise_count` même quand le toggle est off.

## Contraintes

- Aucune migration DB ; rétention/purge et limites CSV (≤ 168 h) inchangées ;
  `_resolve_error_actor` inchangé (les lignes de bruit restent rattachées à
  leur utilisateur, utile en vue « afficher »).
