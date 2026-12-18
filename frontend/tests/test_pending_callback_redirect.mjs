#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) du redirect SSO pendingCallback
 * (auth-navigation.js) — chantier c2, tâche 4 : mint dédié access+refresh.
 *
 * À 15 min de TTL, rediriger une app avec le SEUL access_token de session du
 * dashboard (sans refresh_token) la ferait rebondir vers le SSO toutes les
 * 15 minutes. Couvert :
 *  1. Callback résolvable vers une app connue (matching callback_url) :
 *     redirectUrl construite miroir d'openApp avec access_token ET
 *     refresh_token DÉDIÉS (mint via createAppLaunch) — et PAS les tokens
 *     de session du dashboard.
 *  2. Branche « déjà connecté » (loadCurrentUser) : tryRefreshToken() appelé
 *     AVANT le lancement/redirection (miroir branche OIDC) ; refresh échoué
 *     → handleSessionExpired, aucune redirection, callback conservé.
 *  3. Sans app résoluble (ou mint refusé) : fallback dégradé documenté —
 *     access_token de session seul, jamais de refresh_token de session.
 *
 * Usage : node frontend/tests/test_pending_callback_redirect.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// --- Chargement du module frontend (script à globales, pas un module ESM) ---
const modulePath = join(
    dirname(fileURLToPath(import.meta.url)),
    '..', 'public', 'js', 'modules', 'auth-navigation.js'
);

// --- État du test ---
const SESSION_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.SESSION.payload'; // token de session du dashboard
const DEDICATED_ACCESS = 'eyJhbGciOiJSUzI1NiJ9.DEDICATED.payload'; // mint dédié (launch)
const DEDICATED_REFRESH = 'refresh-dedie-jwt'; // refresh dédié (launch)
const order = []; // séquence refresh -> launch -> (redirect)
let redirects = [];
// Le vrai handleSessionExpired du module (déclaré dans l'eval, donc
// shadowing du global) signale l'expiration en appelant api.clearToken —
// on compte ces appels comme signal « session expirée ».
let clearTokenCalls = 0;
let clearedCallbacks = 0;
let toasts = 0;
const storage = new Map();
// --- Stubs (les globales vivent normalement dans app-state.js / api.js) ---
globalThis.window = { location: { origin: 'http://hub.local', href: null } };
globalThis.sessionStorage = {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => { storage.delete(k); clearedCallbacks++; },
};
globalThis.document = {
    // showLoginScreen (réellement appelée par handleSessionExpired) manipule
    // beaucoup d'éléments : stub générique avec classList/reset.
    getElementById: () => ({
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        reset() {},
        style: {},
        textContent: '',
        disabled: false,
    }),
    querySelector: () => null,
    querySelectorAll: () => [],
};
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.currentUser = null;
globalThis.dashboardApps = undefined; // cache loadApps vide au démarrage (fetch fallback)
globalThis.showToast = () => { toasts++; };
globalThis.showDashboard = async () => { order.push('showDashboard'); };
globalThis.showLoginScreen = () => {};
globalThis.closeEventSource = () => {};
globalThis.closeAllAppWindows = () => 0;
globalThis.api = {
    token: SESSION_TOKEN,
    clearToken: () => { clearTokenCalls++; },
    getSetting: async () => ({ value: 'false' }),
    getCurrentUser: async () => ({ username: 'testuser', is_admin: false, beacon_token: null }),
    getApps: async () => [{ slug: 'autre-app', callback_url: 'http://autre.local:9001/callback', frontend_url: null }],
    tryRefreshToken: async () => { order.push('refresh'); return true; },
    createAppLaunch: async (slug) => {
        order.push(`launch:${slug}`);
        return {
            access_token: DEDICATED_ACCESS,
            refresh_token: DEDICATED_REFRESH,
            expires_at: '2026-12-17T09:00:00Z',
            launch_url: 'http://appx.local:8201/callback',
            app_slug: slug,
            role: 'user',
        };
    },
};

(0, eval)(
    readFileSync(modulePath, 'utf8')
    // Les `let`/`const` d'un eval indirect restent confinés à son scope
    // lexical : on expose les fonctions testées via un shim évalué dans
    // le même scope.
    + `
;globalThis.__authNavTest = {
    findAppByPendingCallbackUrl: typeof findAppByPendingCallbackUrl === 'function' ? findAppByPendingCallbackUrl : null,
    redirectPendingCallback: typeof redirectPendingCallback === 'function' ? redirectPendingCallback : null,
    loadCurrentUser: typeof loadCurrentUser === 'function' ? loadCurrentUser : null,
};`
);
const { findAppByPendingCallbackUrl, redirectPendingCallback, loadCurrentUser } = globalThis.__authNavTest;

let failures = 0;
const check = (label, fn) => {
    try { fn(); console.log(`  ok — ${label}`); }
    catch (e) { failures++; console.error(`  FAIL — ${label}\n    ${e.message}`); }
};
const reset = () => {
    order.length = 0;
    clearTokenCalls = 0;
    clearedCallbacks = 0;
    storage.clear();
    redirects = [];
    globalThis.window.location._href = null;
    globalThis.window.location.origin = 'http://hub.local';
};
// Capture des redirections (installé après reset ; reset ne passe plus par
// le setter pour ne pas polluer `redirects` avec un null).
Object.defineProperty(globalThis.window.location, 'href', {
    get() { return this._href ?? null; },
    set(v) { this._href = v; redirects.push(v); },
});

// ===== Préambule : le module expose bien les helpers du chantier =====
check('findAppByPendingCallbackUrl est exposée', () =>
    assert.equal(typeof findAppByPendingCallbackUrl, 'function',
        'auth-navigation.js doit exposer findAppByPendingCallbackUrl (matching pendingCallback ↔ app)'));
check('redirectPendingCallback est exposée', () =>
    assert.equal(typeof redirectPendingCallback, 'function',
        'auth-navigation.js doit exposer redirectPendingCallback (mint dédié + fallback)'));
check('loadCurrentUser est exposée', () =>
    assert.equal(typeof loadCurrentUser, 'function'));

// ===== Cas 0 : matching pendingCallback ↔ app.callback_url =====

const apps = [
    { slug: 'appx', callback_url: 'http://appx.local:8201/callback', frontend_url: null },
    { slug: 'appy', callback_url: null, frontend_url: 'http://appy.local:8202/' },
];
check('matching par origin+pathname (query ignorée)', () => {
    const app = findAppByPendingCallbackUrl('http://appx.local:8201/callback?state=xyz', apps);
    assert.equal(app?.slug, 'appx');
});
check('pathname différent → non résolu', () => {
    const app = findAppByPendingCallbackUrl('http://appx.local:8201/autre-chemin', apps);
    assert.equal(app, null);
});
check('origin différent → non résolu', () => {
    const app = findAppByPendingCallbackUrl('http://pirate.local:8201/callback', apps);
    assert.equal(app, null);
});
check('frontend_url en repli quand callback_url absent', () => {
    const app = findAppByPendingCallbackUrl('http://appy.local:8202/', apps);
    assert.equal(app?.slug, 'appy');
});
check('URL invalide → non résolu (pas d\'exception)', () => {
    assert.equal(findAppByPendingCallbackUrl('::::pas-une-url', apps), null);
});
check('inventaire non tableau → non résolu', () => {
    assert.equal(findAppByPendingCallbackUrl('http://appx.local:8201/callback', null), null);
    assert.equal(findAppByPendingCallbackUrl('http://appx.local:8201/callback', 'appx'), null);
});

// ===== Cas 1 : app résolue → access_token ET refresh_token DÉDIÉS =====

reset();
globalThis.dashboardApps = [{ slug: 'appx', callback_url: 'http://appx.local:8201/callback', frontend_url: null }];
const cbApp = 'http://appx.local:8201/callback?state=xyz&next=/rapports';
await redirectPendingCallback(cbApp);

check('redirection effectuée (une seule)', () => assert.equal(redirects.length, 1));
check('redirectUrl = pendingCallback + access_token DÉDIÉ + refresh_token DÉDIÉ', () => {
    const url = redirects[0];
    assert.ok(url.startsWith(cbApp + '&'), 'le callback (et ses query params) doit être préservé : ' + url);
    assert.ok(url.includes(`access_token=${DEDICATED_ACCESS}`), 'access_token dédié manquant : ' + url);
    assert.ok(url.includes(`refresh_token=${encodeURIComponent(DEDICATED_REFRESH)}`), 'refresh_token dédié manquant : ' + url);
});
check('les tokens de SESSION du dashboard ne fuient pas dans la redirectUrl', () =>
    assert.ok(!redirects[0].includes(SESSION_TOKEN), 'la redirectUrl ne doit JAMAIS porter le JWT de session'));
check('mint via createAppLaunch (même chemin qu\'openApp)', () =>
    assert.deepEqual(order, ['launch:appx']));
check('le helper ne consomme pas le callback (clear reste au site d\'appel)', () =>
    assert.equal(clearedCallbacks, 0, 'redirectPendingCallback ne consomme pas (clear au site d\'appel)'));

// ===== Cas 1b : callback avec #fragment → tokens dans la QUERY, fragment en fin =====
//
// Un deep-link SPA peut porter un fragment (#section/rapports) : des tokens
// appendés bêtement APRÈS le fragment sont invisibles au parsing de query de
// l'app (tout ce qui suit # n'est pas une query). Le fix sépare base/fragment,
// appende les tokens à la base, puis ré-attache le fragment en fin.

reset();
globalThis.dashboardApps = [{ slug: 'appx', callback_url: 'http://appx.local:8201/callback', frontend_url: null }];
const cbFrag = 'http://appx.local:8201/callback#section/rapports';
await redirectPendingCallback(cbFrag);

check('fragment : redirection effectuée (une seule)', () => assert.equal(redirects.length, 1));
check('fragment : tokens DÉDIÉS dans la QUERY (avant le #)', () => {
    const url = redirects[0];
    const hashIndex = url.indexOf('#');
    const queryPart = hashIndex === -1 ? url : url.slice(0, hashIndex);
    const fragmentPart = hashIndex === -1 ? '' : url.slice(hashIndex + 1);
    assert.equal(fragmentPart, 'section/rapports', 'fragment préservé à l\'identique : ' + url);
    assert.ok(queryPart.includes(`access_token=${DEDICATED_ACCESS}`), 'access_token dédié dans la query : ' + url);
    assert.ok(queryPart.includes(`refresh_token=${encodeURIComponent(DEDICATED_REFRESH)}`), 'refresh_token dédié dans la query : ' + url);
    assert.ok(!fragmentPart.includes('access_token='), 'AUCUN token après le fragment (inobservable par l\'app) : ' + url);
});
check('fragment : base sans query → séparateur ?, fragment ré-attaché en fin', () => {
    const url = redirects[0];
    assert.ok(url.startsWith('http://appx.local:8201/callback?access_token='), 'params appendés à la base (pas après #) : ' + url);
    assert.ok(url.endsWith('#section/rapports'), 'fragment ré-attaché en tout dernier : ' + url);
});
check('fragment : le JWT de session ne fuit pas', () =>
    assert.ok(!redirects[0].includes(SESSION_TOKEN), 'la redirectUrl ne doit JAMAIS porter le JWT de session'));

// ===== Cas 2 : branche « déjà connecté » — tryRefreshToken AVANT redirection =====

reset();
globalThis.dashboardApps = [{ slug: 'appx', callback_url: 'http://appx.local:8201/callback', frontend_url: null }];
storage.set('sso_pending_callback', cbApp); // callback non-OIDC en attente
await loadCurrentUser();

check('tryRefreshToken appelé AVANT le mint/redirection (miroir branche OIDC)', () =>
    assert.equal(order[0], 'refresh', 'séquence: ' + JSON.stringify(order)));
check('mint dédié ensuite', () => assert.equal(order[1], 'launch:appx'));
check('redirection avec tokens DÉDIÉS', () => {
    const url = redirects[0];
    assert.ok(url.includes(`access_token=${DEDICATED_ACCESS}`));
    assert.ok(url.includes('refresh_token='));
    assert.ok(!url.includes(SESSION_TOKEN));
});
check('session conservée (pas de clearToken / handleSessionExpired)', () => assert.equal(clearTokenCalls, 0));
check('callback consommé avant redirection', () => assert.equal(clearedCallbacks, 1));

// ===== Cas 2b : refresh échoué → pas de redirection, callback conservé =====

reset();
globalThis.dashboardApps = [{ slug: 'appx', callback_url: 'http://appx.local:8201/callback', frontend_url: null }];
globalThis.api.tryRefreshToken = async () => { order.push('refresh'); return false; };
storage.set('sso_pending_callback', cbApp);
await loadCurrentUser();

check('refresh échoué → handleSessionExpired (reconnexion demandée)', () => assert.equal(clearTokenCalls, 1));
check('refresh échoué → AUCUNE redirection', () => assert.deepEqual(redirects, []));
check('refresh échoué → callback conservé pour handleLogin', () => {
    assert.equal(clearedCallbacks, 0);
    assert.equal(storage.get('sso_pending_callback'), cbApp);
});
check('refresh échoué → pas de mint', () => assert.deepEqual(order, ['refresh']));

// ===== Cas 3 : sans app résoluble → fallback access_token de session seul =====

reset();
globalThis.dashboardApps = undefined; // cache vide → relecture API (apps sans correspondance)
globalThis.api.tryRefreshToken = async () => { order.push('refresh'); return true; };
const cbUnknown = 'http://inconnu.local:9999/entree';
await redirectPendingCallback(cbUnknown);

check('fallback : access_token de session seul', () => {
    const url = redirects[0];
    assert.ok(url.startsWith(cbUnknown + '?'), 'séparateur ? sur callback sans query : ' + url);
    assert.ok(url.includes(`access_token=${SESSION_TOKEN}`), 'token de session manquant : ' + url);
});
check('fallback : JAMAIS de refresh_token dans l\'URL (aucun refresh_token de session exposé)', () =>
    assert.ok(!redirects[0].includes('refresh_token='), 'un refresh_token ne doit JAMAIS fuir dans l\'URL'));

// ===== Cas 3b : app résolue mais mint refusé → fallback access seul =====

reset();
globalThis.dashboardApps = [{ slug: 'appx', callback_url: 'http://appx.local:8201/callback', frontend_url: null }];
globalThis.api.createAppLaunch = async () => { order.push('launch:appx'); throw new Error('403: accès refusé'); };
await redirectPendingCallback('http://appx.local:8201/callback');

check('mint refusé → dégradation contrôlée (pas d\'exception propagée)', () =>
    assert.equal(redirects.length, 1));
check('mint refusé → fallback access_token de session seul', () => {
    const url = redirects[0];
    assert.ok(url.includes(`access_token=${SESSION_TOKEN}`), url);
    assert.ok(!url.includes('refresh_token='), url);
});

// ===== Cas 3c : fallback avec #fragment → access_token dans la QUERY =====

reset();
globalThis.dashboardApps = undefined; // cache vide → relecture API (apps sans correspondance)
const cbUnknownFrag = 'http://inconnu.local:9999/entree#deep/link';
await redirectPendingCallback(cbUnknownFrag);

check('fallback fragment : access_token de session dans la QUERY, fragment en fin', () => {
    const url = redirects[0];
    assert.ok(
        url.startsWith('http://inconnu.local:9999/entree?access_token=' + SESSION_TOKEN),
        'params appendés à la base (pas après #) : ' + url,
    );
    assert.ok(url.endsWith('#deep/link'), 'fragment préservé en fin : ' + url);
    const hashIndex = url.indexOf('#');
    assert.ok(!url.slice(hashIndex + 1).includes('access_token='), 'aucun token après le fragment : ' + url);
});

if (failures) {
    console.error(`\nÉCHEC — test_pending_callback_redirect : ${failures} assertion(s) en erreur.`);
    process.exit(1);
}
console.log('OK — test_pending_callback_redirect : toutes les assertions passent.');
process.exit(0);
