#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) du CONTRAT RÉSILIENCE
 * SESSION de api.js : un échec RÉSEAU du refresh ne déconnecte JAMAIS
 * (directive mainteneur — incident « Session expirée » à chaque
 * redémarrage de l'API, fenêtre d'indisponibilité du refresh).
 *
 * Couvert (valeurs du contrat du socle : AuthContext.jsx HUBsocle —
 * backoff 1 s → 30 s sur SEPT essais, file de rejeu bornée à 2 min,
 * 401/403 = rejet définitif, tout le reste — dont 429 — = transitoire) :
 *  A. Prédicat pur isRetryableRefreshFailure :
 *     réseau (TypeError) → retry ; timeout (AbortError) → retry ;
 *     5xx (500/502/503) → retry ; 429 → retry (transitoire au sens du
 *     contrat) ; absence de réponse (null/undefined) → retry ;
 *     401/403 explicites → PAS retry (seul cas de déconnexion) ;
 *     autres réponses explicites (200/404/422) → PAS retry.
 *  B. RefreshRequestQueue (unité, ordonnanceur injectable) :
 *     backoff socle 1 s → 2 s → 4 s → 8 s → 15 s → 30 s, plafond 30 s,
 *     RÉARMÉ après un flush ; BORNÉ à 7 essais (1 initial + 6 retries)
 *     → suspension (onExhausted, tokens conservés, cycle neuf au
 *     prochain déclencheur) ; file BORNÉE à 2 min (rejet transitoire à
 *     la borne, annulé par flush) ; refus définitif au retry →
 *     rejectAll avec l'ERREUR CANONIQUE (status + endpoint) ;
 *     add/flush rejoue et résout/rejette avec les résultats ; rejectAll
 *     rejette toute la file.
 *  C. Intégration légère — L'INCIDENT : 401 → refresh injoignable
 *     (TypeError réseau) → PAS de déconnexion, tokens conservés, requête
 *     en file, état doux hub:reconnecting ; l'API revient → refresh 200 →
 *     rejeu → la promesse du appelant résout avec le résultat ; tokens
 *     renouvelés ; hub:reconnected émis.
 *  D. Variante 5xx (refresh 502 pendant le redémarrage) : même file,
 *     même rejeu, jamais de hub:sessionExpired.
 *  E. Refus explicite : refresh 401 → déconnexion historique conservée
 *     (tokens effacés, hub:sessionExpired, erreur 401 « Session expirée »)
 *     + JOURNAL VÉRIDIQUE (suppression annoncée sur le 401 uniquement).
 *  E2. Refus 403 : MÊME déconnexion canonique (tokens effacés par
 *     _expireSession) + journal véridique (jamais « suppression » sur 403).
 *  F. Deux requêtes concurrentes pendant la coupure : toutes deux en
 *     file, toutes deux rejouées, un seul hub:reconnecting par épisode.
 *  G. Sans refresh token : 401 → déconnexion directe (historique).
 *  H. Coupure PUIS refus (le défaut d'audit : le retry programmé) : le
 *     refus définitif arrivant au RETRY produit la déconnexion COMPLÈTE
 *     (tokens effacés + hub:sessionExpired + erreur canonique status +
 *     endpoint + _reconnecting éteint + plus aucun retry programmé).
 *  I. Refresh 429 : transitoire → file d'attente + rejeu (jamais un
 *     rejet « Session expirée » en échec sec).
 *
 * Usage : node frontend/tests/test_session_resilience.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const testsDir = dirname(fileURLToPath(import.meta.url));
const apiPath = join(testsDir, '..', 'public', 'js', 'api.js');

// --- Stubs globaux (normalement fournis par le navigateur) ---
globalThis.window = globalThis;

const store = new Map();
globalThis.localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
    clear: () => store.clear(),
};

if (typeof globalThis.CustomEvent === 'undefined') {
    globalThis.CustomEvent = class CustomEvent {
        constructor(type, params = {}) {
            this.type = type;
            this.detail = params.detail;
        }
    };
}

// Capture des événements globaux (hub:reconnecting, hub:sessionExpired, …)
const events = [];
globalThis.dispatchEvent = (ev) => {
    events.push({ type: ev.type, detail: ev.detail });
    return true;
};

// --- Chargement du module frontend (script à globales, pas un module ESM) ---
const apiSource = readFileSync(apiPath, 'utf8');
(0, eval)(
    apiSource
    // Les `class` d'un eval indirect restent confinées à son scope lexical :
    // shim évalué dans le MÊME scope pour exposer les unités testées.
    + `
;globalThis.__hubApiTest = { HubAPI, isRetryableRefreshFailure, RefreshRequestQueue };`
);
const { HubAPI, isRetryableRefreshFailure, RefreshRequestQueue } = globalThis.__hubApiTest;
assert.equal(typeof HubAPI, 'function', 'HubAPI doit être exposée par le shim');
assert.equal(typeof isRetryableRefreshFailure, 'function', 'prédicat manquant');
assert.equal(typeof RefreshRequestQueue, 'function', 'file d\'attente manquante');
assert.ok(apiSource.includes('hub:reconnecting'), 'api.js doit exposer l\'état doux hub:reconnecting');

// --- Outils de test ---
const sleep = ms => new Promise(r => setTimeout(r, ms));
const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64');
const makeJwt = (ttlSec = 3600) =>
    `hx.${b64({ exp: Math.floor(Date.now() / 1000) + ttlSec, sub: 'tester' })}.sig`;
const jsonResponse = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
});

// Machine à états du réseau simulé : chaque mode décrit comment le « serveur »
// répond à l'endpoint sondé et au endpoint de refresh.
let mode = 'outage-network';
const fetchCalls = [];
const issuedAccess = [];
globalThis.fetch = async (url, config) => {
    fetchCalls.push(url);
    const isRefresh = url.endsWith('/auth/token/refresh');
    switch (mode) {
        case 'outage-network':      // API en redémarrage : refresh injoignable
            if (isRefresh) throw new TypeError('Failed to fetch');
            return jsonResponse(401, { detail: 'Unauthorized' });
        case 'outage-502':          // passerelle seule : refresh 502
            if (isRefresh) return jsonResponse(502, { detail: 'Bad Gateway' });
            return jsonResponse(401, { detail: 'Unauthorized' });
        case 'outage-429':          // refresh 429 (throttling) : transitoire au sens du contrat
            if (isRefresh) return jsonResponse(429, { detail: 'Too Many Requests' });
            return jsonResponse(401, { detail: 'Unauthorized' });
        case 'refresh-refused':     // API vivante : refresh token refusé (401)
            if (isRefresh) return jsonResponse(401, { detail: 'Invalid refresh token' });
            return jsonResponse(401, { detail: 'Unauthorized' });
        case 'refresh-refused-403': // API vivante : refresh token refusé (403)
            if (isRefresh) return jsonResponse(403, { detail: 'Forbidden' });
            return jsonResponse(401, { detail: 'Unauthorized' });
        case 'recovery':            // l'API est revenue
            if (isRefresh) {
                const tok = makeJwt();
                issuedAccess.push(tok);
                return jsonResponse(200, {
                    access_token: tok,
                    refresh_token: 'refresh-token-' + issuedAccess.length,
                });
            }
            return jsonResponse(200, { pong: true, value: 42 });
        default:
            throw new Error('Mode réseau inconnu : ' + mode);
    }
};

// Garde-fou : si la file d'attente se bloquait, le test doit ÉCHOUER (pas
// rester vert parce que le process se serait vidé tout seul).
const watchdog = setTimeout(() => {
    console.error('ÉCHEC : délai global dépassé — une promesse est restée pending (file bloquée ?)');
    process.exit(1);
}, 15000);

let failures = 0;
const check = async (label, fn) => {
    try { await fn(); console.log(`  ok — ${label}`); }
    catch (e) { failures++; console.error(`  FAIL — ${label}\n    ${e.message}`); }
};
const resetHarness = () => {
    store.clear();
    events.length = 0;
    fetchCalls.length = 0;
    issuedAccess.length = 0;
};

// ===== A. Prédicat pur isRetryableRefreshFailure =====

await check('A : réseau (TypeError) → retry', async () => {
    assert.equal(isRetryableRefreshFailure(new TypeError('Failed to fetch')), true);
});
await check('A : timeout (AbortError) → retry', async () => {
    const e = new Error('The operation was aborted');
    e.name = 'AbortError';
    assert.equal(isRetryableRefreshFailure(e), true);
});
await check('A : 5xx (500/502/503) → retry', async () => {
    assert.equal(isRetryableRefreshFailure(500), true);
    assert.equal(isRetryableRefreshFailure(502), true);
    assert.equal(isRetryableRefreshFailure(503), true);
});
await check('A : 429 → retry (transitoire au sens du contrat socle)', async () => {
    assert.equal(isRetryableRefreshFailure(429), true);
    assert.equal(isRetryableRefreshFailure('429'), true);
});
await check('A : absence de réponse (null/undefined) → retry', async () => {
    assert.equal(isRetryableRefreshFailure(null), true);
    assert.equal(isRetryableRefreshFailure(undefined), true);
});
await check('A : refus explicite 401/403 → PAS retry (seul cas de déconnexion)', async () => {
    assert.equal(isRetryableRefreshFailure(401), false);
    assert.equal(isRetryableRefreshFailure(403), false);
});
await check('A : autres réponses explicites (200/404/422) → PAS retry', async () => {
    assert.equal(isRetryableRefreshFailure(200), false);
    assert.equal(isRetryableRefreshFailure(404), false);
    assert.equal(isRetryableRefreshFailure(422), false);
});
await check('A : forme inconnue → prudence (retry, jamais de déconnexion)', async () => {
    assert.equal(isRetryableRefreshFailure({}), true);
    assert.equal(isRetryableRefreshFailure('503'), true);
});

// ===== B. RefreshRequestQueue : backoff BORNÉ, flush, rejectAll, file BORNÉE =====

await check('B : backoff socle 1 s → 2 s → 4 s → 8 s → 15 s → 30 s (plafond 30 s)', async () => {
    const scheduled = [];
    const q = new RefreshRequestQueue({
        schedule: (fn, ms) => { const h = { fn, ms }; scheduled.push(h); return h; },
        cancel: () => {},
    });
    const refreshFn = async () => ({ ok: false, retryable: true });
    // On arme UNE fois (usage réel : _enqueuePendingRequest) puis on exécute
    // la chaîne de « timers » : chaque échec retryable ré-arme le suivant.
    const delays = [q.scheduleRetry(refreshFn)];
    for (let i = 1; i < 6; i++) {
        await scheduled[scheduled.length - 1].fn();   // exécute → ré-arme
        delays.push(scheduled[scheduled.length - 1].ms);
    }
    assert.deepEqual(delays, [1000, 2000, 4000, 8000, 15000, 30000],
        'backoff du contrat socle (AuthContext.jsx : REFRESH_BACKOFF_MS)');
    assert.equal(q.waiting, true);
});
await check('B : backoff BORNÉ — 7 essais de refresh (1 initial + 6 retries), puis suspension', async () => {
    const scheduled = [];
    let exhausted = 0;
    const q = new RefreshRequestQueue({
        schedule: (fn, ms) => { const h = { fn, ms }; scheduled.push(h); return h; },
        cancel: () => {},
        onExhausted: () => { exhausted += 1; },
    });
    const refreshFn = async () => ({ ok: false, retryable: true });
    q.scheduleRetry(refreshFn);                       // retry 1
    for (let i = 1; i < 6; i++) {
        await scheduled[scheduled.length - 1].fn();   // retries 2..6
    }
    assert.equal(q.attempt, 6);
    assert.equal(q.waiting, true);
    assert.equal(exhausted, 0);
    // Le 6e retry échoue encore (transitoire) : borne atteinte (7 essais
    // de refresh au total) → SUSPENSION : plus AUCUN retry programmé,
    // onExhausted notifié, PAS de rejectAll (les requêtes en file restent
    // à leur borne propre — tokens conservés, contrat socle).
    await scheduled[scheduled.length - 1].fn();
    assert.equal(q.waiting, false, 'plus aucun retry programmé après 7 essais');
    assert.equal(scheduled.length, 6, 'aucun 7e retry programmé');
    assert.equal(exhausted, 1, 'onExhausted notifié une fois');
    // Un nouveau déclencheur ré-arme un cycle COMPLET (« retry au prochain
    // déclencheur », contrat socle).
    assert.equal(q.scheduleRetry(refreshFn), 1000, 'cycle neuf : le backoff repart à 1 s');
    assert.equal(q.attempt, 1);
});
await check('B : flush rejoue la file (résolve ET rejette) et RÉARME le backoff', async () => {
    const q = new RefreshRequestQueue({ schedule: () => ({}), cancel: () => {} });
    const rA = q.add(async () => 'A');
    const rB = q.add(async () => { throw new Error('boom'); });
    // Un échec transitoire AVANT le flush : le backoff a monté d'un cran.
    // (Test DISCRIMINANT — anomalie 7 d'audit : le scénario historique
    // n'avait jamais d'échec avant le flush, la suppression du reset du
    // backoff dans flush() y restait verte.)
    assert.equal(q.scheduleRetry(async () => ({ ok: false, retryable: true })), 1000);
    assert.equal(q.attempt, 1);
    q.flush();
    assert.equal(await rA, 'A');
    await assert.rejects(rB, /boom/);
    assert.equal(q.size, 0);
    assert.equal(q.waiting, false);
    assert.equal(q.lastReplayed, 2);
    // Réarmé à chaque succès (contrat) : le prochain délai repart au 1er
    // cran — supprimer le reset du backoff dans flush() rend ces deux
    // assertions rouges (attempt=1, délai 2000).
    assert.equal(q.attempt, 0);
    assert.equal(q.scheduleRetry(async () => ({ ok: true })), 1000);
});
await check('B : rejectAll rejette toute la file (chemin déconnexion)', async () => {
    const q = new RefreshRequestQueue({ schedule: () => ({}), cancel: () => {} });
    const rC = q.add(async () => 'C');
    q.rejectAll(new Error('Session expirée'));
    await assert.rejects(rC, /Session expirée/);
    assert.equal(q.size, 0);
    assert.equal(q.waiting, false);
});
await check('B : refus définitif au retry → rejectAll avec l\'erreur canonique (status + endpoint)', async () => {
    const q = new RefreshRequestQueue({
        schedule: (fn, ms) => setTimeout(fn, ms),
        cancel: id => clearTimeout(id),
    });
    const r = q.add(async () => 'jamais');
    const canon = new Error('Session expirée');
    canon.status = 403;
    canon.endpoint = 'refresh';
    canon.detail = 'Session expirée';
    q.scheduleRetry(async () => ({ ok: false, retryable: false, definitive: true, status: 403, error: canon }));
    const err = await r.then(() => null, e => e);
    await sleep(10);
    assert.ok(err, 'la file doit être rejetée');
    assert.equal(err.status, 403, 'l\'erreur canonique porte le status du refus');
    assert.equal(err.endpoint, 'refresh', 'l\'erreur canonique porte l\'endpoint');
    assert.equal(q.waiting, false, 'plus aucun retry programmé après un refus définitif');
    assert.equal(q.size, 0);
});
await check('B : file BORNÉE — requête rejetée à la borne (2 min en prod, injectable)', async () => {
    const q = new RefreshRequestQueue({
        schedule: (fn, ms) => setTimeout(fn, ms),
        cancel: id => clearTimeout(id),
        queueTimeout: 40,
    });
    const r = q.add(async () => 'jamais');
    const err = await r.then(() => null, e => e);
    assert.ok(err, 'la requête doit être rejetée à la borne d\'attente');
    assert.equal(err.transient, true, 'rejet TRANSITOIRE (jamais une déconnexion)');
    assert.match(err.message, /attente de reconnexion/);
    assert.equal(q.size, 0, 'la requête rejetée sort de la file');
});
await check('B : flush avant la borne annule le rejet programmé (aucun timer résiduel)', async () => {
    const q = new RefreshRequestQueue({
        schedule: (fn, ms) => setTimeout(fn, ms),
        cancel: id => clearTimeout(id),
        queueTimeout: 120,
    });
    const r = q.add(async () => 'A');
    q.flush();
    assert.equal(await r, 'A', 'le rejeu résout la requête avant la borne');
    await sleep(160);   // la borne (120 ms) est dépassée : rien ne doit rejeter
    assert.equal(q.size, 0);
});

// ===== C. Intégration — L'INCIDENT : refresh injoignable (réseau) =====

await check('C : refresh réseau en échec → PAS de déconnexion, requête en file, état doux', async () => {
    resetHarness();
    mode = 'outage-network';
    const h = new HubAPI();
    h.setToken(makeJwt());
    h.setRefreshToken('refresh-0');
    h._replayQueue.retryDelays = [30];   // backoff accéléré pour le test
    h._replayQueue.maxDelay = 30;

    let settled = false;
    const p = h.request('/probe').then(
        v => { settled = true; return { ok: true, v }; },
        e => { settled = true; return { ok: false, e }; },
    );

    await sleep(10);   // 401 + refresh TypeError + mise en file (timer 30 ms pas encore tiré)

    assert.equal(settled, false, 'la requête ne doit NI résoudre NI rejeter : elle est en file');
    assert.ok(store.get('hub_token'), 'token d\'accès conservé');
    assert.ok(store.get('hub_refresh_token'), 'refresh token conservé');
    assert.equal(h._reconnecting, true, 'état doux « reconnexion en cours » actif');
    assert.equal(h._replayQueue.size, 1, 'requête en attente de rejeu');
    assert.ok(events.some(e => e.type === 'hub:reconnecting'), 'événement hub:reconnecting émis');
    assert.ok(!events.some(e => e.type === 'hub:sessionExpired'), 'AUCUNE déconnexion (hub:sessionExpired interdit)');
    assert.ok(fetchCalls.some(u => u.endsWith('/auth/token/refresh')), 'le refresh a bien été tenté');

    // L'API revient (fin du redémarrage) : le retry de refresh doit réussir
    // puis rejouer la requête en attente.
    mode = 'recovery';
    const result = await p;

    assert.deepEqual(result.v, { pong: true, value: 42 }, 'rejeu résolu avec le résultat réel');
    assert.equal(result.ok, true);
    assert.equal(store.get('hub_token'), issuedAccess[0], 'token d\'accès renouvelé');
    assert.equal(store.get('hub_refresh_token'), 'refresh-token-1', 'refresh token renouvelé');
    assert.equal(h._reconnecting, false, 'état doux éteint après succès');
    assert.ok(events.some(e => e.type === 'hub:reconnected'), 'événement hub:reconnected émis');
    assert.ok(!events.some(e => e.type === 'hub:sessionExpired'), 'toujours AUCUNE déconnexion');
});

// ===== D. Variante 5xx : refresh 502 pendant le redémarrage =====

await check('D : refresh 502 → file d\'attente + rejeu, jamais de déconnexion', async () => {
    resetHarness();
    mode = 'outage-502';
    const h = new HubAPI();
    h.setToken(makeJwt());
    h.setRefreshToken('refresh-0');
    h._replayQueue.retryDelays = [30];
    h._replayQueue.maxDelay = 30;

    const p = h.request('/probe').then(
        v => ({ ok: true, v }),
        e => ({ ok: false, e }),
    );
    await sleep(10);

    assert.equal(h._replayQueue.size, 1, 'requête mise en file après un refresh 502');
    assert.ok(store.get('hub_refresh_token'), 'refresh token conservé (502 ≠ refus)');
    assert.ok(!events.some(e => e.type === 'hub:sessionExpired'), 'AUCUNE déconnexion');

    mode = 'recovery';
    const result = await p;
    assert.equal(result.ok, true);
    assert.deepEqual(result.v, { pong: true, value: 42 });
    assert.ok(!events.some(e => e.type === 'hub:sessionExpired'));
});

// ===== I. 429 : transitoire au sens du contrat (file d'attente + rejeu) =====

await check('I : refresh 429 → file d\'attente + rejeu (jamais « Session expirée » en échec sec)', async () => {
    resetHarness();
    mode = 'outage-429';
    const h = new HubAPI();
    h.setToken(makeJwt());
    h.setRefreshToken('refresh-0');
    h._replayQueue.retryDelays = [30];
    h._replayQueue.maxDelay = 30;

    const p = h.request('/probe').then(v => ({ ok: true, v }), e => ({ ok: false, e }));
    await sleep(10);

    assert.equal(h._replayQueue.size, 1, 'requête mise en file après un 429');
    assert.ok(store.get('hub_refresh_token'), 'refresh token conservé (429 ≠ refus)');
    assert.ok(!events.some(e => e.type === 'hub:sessionExpired'), 'aucune déconnexion sur un 429');

    mode = 'recovery';
    const result = await p;
    assert.equal(result.ok, true, 'le 429 ne doit PAS rejeter la requête en échec sec');
    assert.deepEqual(result.v, { pong: true, value: 42 });
    assert.ok(!events.some(e => e.type === 'hub:sessionExpired'));
});

// ===== H. Coupure PUIS refus : le retry programmé doit déconnecter COMPLÈTEMENT =====

await check('H : coupure réseau puis refus au retry → déconnexion canonique complète', async () => {
    resetHarness();
    mode = 'outage-network';
    const h = new HubAPI();
    h.setToken(makeJwt());
    h.setRefreshToken('refresh-0');
    h._replayQueue.retryDelays = [30];
    h._replayQueue.maxDelay = 30;

    let settled = false;
    const p = h.request('/probe').then(
        v => { settled = true; return { ok: true, v }; },
        e => { settled = true; return { ok: false, e }; },
    );
    await sleep(10);

    assert.equal(settled, false, 'requête en file pendant la coupure');
    assert.equal(h._reconnecting, true, 'état doux « reconnexion » actif');

    // L'API revient MAIS refuse le refresh token (révoqué pendant la
    // coupure) : le refus définitif arrivant au RETRY doit produire la
    // déconnexion COMPLÈTE (tokens effacés + hub:sessionExpired + erreur
    // canonique status + endpoint + _reconnecting éteint), pas un simple
    // rejet muet de la file.
    mode = 'refresh-refused';
    const result = await p;
    await sleep(30);   // laisser le callback du retry finir (plus de replanification)

    assert.equal(result.ok, false);
    const e = result.e;
    assert.equal(e.status, 401, 'erreur canonique : status du refus');
    assert.equal(e.endpoint, 'refresh', 'erreur canonique : endpoint (le refus a eu lieu au refresh)');
    assert.equal(e.detail, 'Session expirée');
    assert.equal(localStorage.getItem('hub_token'), null, 'token effacé (déconnexion complète)');
    assert.equal(localStorage.getItem('hub_refresh_token'), null, 'refresh token effacé');
    assert.equal(h.token, null);
    assert.ok(events.some(ev => ev.type === 'hub:sessionExpired'), 'hub:sessionExpired émis');
    assert.equal(h._reconnecting, false, 'état doux éteint (pas de _reconnecting figé à true)');
    assert.equal(h._replayQueue.waiting, false, 'aucun retry re-programmé');
    assert.equal(h._replayQueue.size, 0, 'file vide');
    const refreshCalls = fetchCalls.filter(u => u.endsWith('/auth/token/refresh')).length;
    assert.equal(refreshCalls, 2, 'exactement 2 essais de refresh (initial + 1 retry au refus), pas plus');
});

// ===== E. Refus explicite du refresh token : déconnexion (SEUL cas) =====

await check('E : refresh 401 explicite → déconnexion historique inchangée + journal véridique', async () => {
    resetHarness();
    mode = 'refresh-refused';
    const h = new HubAPI();
    h.setToken(makeJwt());
    h.setRefreshToken('refresh-0');

    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.map(String).join(' '));
    let err;
    try {
        err = await h.request('/probe').then(() => null, e => e);
    } finally {
        console.warn = origWarn;
    }

    assert.ok(err, 'la requête doit rejeter');
    assert.equal(err.status, 401);
    assert.equal(err.detail, 'Session expirée');
    assert.equal(err.endpoint, '/probe');
    assert.equal(localStorage.getItem('hub_token'), null, 'token effacé du localStorage');
    assert.equal(localStorage.getItem('hub_refresh_token'), null, 'refresh token effacé du localStorage');
    assert.equal(h.token, null);
    assert.ok(events.some(e => e.type === 'hub:sessionExpired'), 'hub:sessionExpired émis');
    assert.ok(!events.some(e => e.type === 'hub:reconnecting'), 'pas d\'état de reconnexion sur un refus définitif');
    // Journal véridique : sur 401 le refresh token EST supprimé ici.
    assert.ok(warns.some(w => /suppression/i.test(w)),
        'journal : la suppression du refresh token doit être annoncée sur un 401');
});

// ===== E2. Refus 403 : même déconnexion canonique + journal véridique =====

await check('E2 : refresh 403 explicite → même déconnexion canonique + journal véridique', async () => {
    resetHarness();
    mode = 'refresh-refused-403';
    const h = new HubAPI();
    h.setToken(makeJwt());
    h.setRefreshToken('refresh-0');

    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.map(String).join(' '));
    let err;
    try {
        err = await h.request('/probe').then(() => null, e => e);
    } finally {
        console.warn = origWarn;
    }

    assert.ok(err, 'la requête doit rejeter');
    assert.equal(err.status, 401);
    assert.equal(err.detail, 'Session expirée');
    assert.equal(err.endpoint, '/probe');
    assert.equal(localStorage.getItem('hub_token'), null, 'token effacé (_expireSession)');
    assert.equal(localStorage.getItem('hub_refresh_token'), null, 'refresh token effacé (_expireSession)');
    assert.ok(events.some(e => e.type === 'hub:sessionExpired'), 'hub:sessionExpired émis');
    // Journal véridique (anomalie d'audit : le journal annonçait
    // « suppression » sur 403 alors que seul le 401 efface à ce stade).
    assert.ok(!warns.some(w => /suppression/i.test(w)),
        'le journal ne doit PAS annoncer une suppression sur un 403');
});

// ===== F. Rafale : deux requêtes concurrentes pendant la coupure =====

await check('F : rafale — les deux requêtes en file, toutes deux rejouées, un seul hub:reconnecting', async () => {
    resetHarness();
    mode = 'outage-network';
    const h = new HubAPI();
    h.setToken(makeJwt());
    h.setRefreshToken('refresh-0');
    h._replayQueue.retryDelays = [30];
    h._replayQueue.maxDelay = 30;

    const p1 = h.request('/probe').then(v => ({ ok: true, v }), e => ({ ok: false, e }));
    const p2 = h.request('/other').then(v => ({ ok: true, v }), e => ({ ok: false, e }));
    await sleep(10);

    assert.equal(h._replayQueue.size, 2, 'les deux requêtes en attente');
    const reconnectEvents = events.filter(e => e.type === 'hub:reconnecting');
    assert.equal(reconnectEvents.length, 1, 'un seul événement hub:reconnecting par épisode');

    mode = 'recovery';
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.deepEqual(r1.v, { pong: true, value: 42 });
    assert.deepEqual(r2.v, { pong: true, value: 42 });
    const reconnected = events.find(e => e.type === 'hub:reconnected');
    assert.ok(reconnected, 'hub:reconnected émis');
    assert.equal(reconnected.detail.replayed, 2, 'les deux requêtes rejouées');
    assert.ok(!events.some(e => e.type === 'hub:sessionExpired'), 'aucune déconnexion');
});

// ===== G. Sans refresh token : déconnexion directe (historique) =====

await check('G : 401 sans refresh token → déconnexion directe (comportement inchangé)', async () => {
    resetHarness();
    mode = 'refresh-refused';   // l'endpoint répond 401 ; le refresh ne sera jamais appelé
    const h = new HubAPI();
    h.setToken(makeJwt());      // PAS de refresh token

    const err = await h.request('/probe').then(() => null, e => e);

    assert.ok(err, 'la requête doit rejeter');
    assert.equal(err.status, 401);
    assert.equal(err.detail, 'Session expirée');
    assert.equal(localStorage.getItem('hub_token'), null, 'token effacé du localStorage');
    assert.ok(events.some(e => e.type === 'hub:sessionExpired'));
    assert.ok(!fetchCalls.some(u => u.endsWith('/auth/token/refresh')), 'pas de refresh tenté sans refresh token');
});

clearTimeout(watchdog);
if (failures) {
    console.error(`\nÉCHEC — test_session_resilience : ${failures} assertion(s) en erreur.`);
    process.exit(1);
}
console.log('OK — test_session_resilience : toutes les assertions passent.');
process.exit(0);
