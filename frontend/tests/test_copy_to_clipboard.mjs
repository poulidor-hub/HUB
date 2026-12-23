#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) du dédoublonnage
 * copyToClipboard (vague 1, 23/12/2026).
 *
 * Historique du défaut : la fonction était définie deux fois avec des
 * signatures différentes — admin-service-accounts.js (elementId) puis
 * admin-docker-scanner.js (text). Les scripts classiques se chargent dans
 * l'ordre de index.html : la deuxième définition ÉCARSAIT la première, et
 * les boutons de la modale des identifiants service account
 * (index.html, data-action="copyToClipboard" data-args="saClientId" /
 * "saClientSecret") copiaient la chaîne littérale « saClientId » au lieu
 * de la valeur du champ.
 *
 * Couvert :
 *  - contrat statique : UNE SEULE définition de copyToClipboard dans tout
 *    le code servi (js/ + index.html), celle de modules/utils.js ; les deux
 *    modules ne la redéfinissent plus ; index.html charge utils.js AVANT
 *    eux (aucun re-shadowing possible, indépendant des ?v= de cache) ;
 *  - appelants recencés et épinglés : index.html data-args="saClientId" et
 *    "saClientSecret" (modale credentials), admin-docker-scanner.js
 *    data-arg1 (texte direct, pouvant contenir un retour à la ligne) ;
 *  - chemin « id de champ » : la VALEUR du champ est copiée (le défaut) ;
 *  - chemin « texte direct » : la chaîne est copiée telle quelle
 *    (multi-ligne, caractères spéciaux, chaîne sans champ correspondant) ;
 *  - repli execCommand quand navigator.clipboard est absent ou refuse.
 *
 * Vérification au navigateur REPORTÉE (docker interdit dans cette tâche) :
 * la couverture ci-dessous est statique + logique sur stubs DOM. Un smoke
 * navigateur sur la modale credentials restera à faire en recette.
 *
 * Usage : node frontend/tests/test_copy_to_clipboard.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url)); // frontend/tests
const publicDir = join(here, '..', 'public');

// index.html est lu en FORME ASSEMBLÉE : le dépôt peut être au squelette
// (fragments @hub:fragment pendant les tranches T4) ou assemblé (tip
// poussé). Le contrat porte sur la page servie, pas sur la forme du fichier.
function readAssembledIndex() {
    const raw = readFileSync(join(publicDir, 'index.html'), 'utf8');
    if (!/@hub:fragment\s/.test(raw)) return raw;
    const r = spawnSync('python3', [join(here, '..', '..', 'scripts', 'build_index.py'),
        '--index', join(publicDir, 'index.html'), 'build'], { encoding: 'buffer' });
    if (r.status !== 0) throw new Error('build_index.py build a échoué : ' + r.stderr);
    return r.stdout.toString('utf8');
}

// ===== 1) Contrat statique : une seule définition, bien placée =====

// Tout le code servi (js/ récursif + index.html), chemins relatifs à public/.
function walk(dir) {
    const out = [];
    for (const name of readdirSync(dir).sort()) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) out.push(...walk(p));
        else out.push(p);
    }
    return out;
}
const sources = walk(publicDir).filter(p => p.endsWith('.js') || p.endsWith('.html'));
assert.ok(sources.length > 10, 'le code servi doit être trouvé (js + html)');

const DEF_RE = /\bfunction\s+copyToClipboard\s*\(/g;
const defining = [];
for (const path of sources) {
    const matches = readFileSync(path, 'utf8').match(DEF_RE);
    if (matches) defining.push(relative(publicDir, path));
}
assert.deepEqual(defining, ['js/modules/utils.js'],
    'UNE SEULE définition de copyToClipboard, dans js/modules/utils.js (trouvées : '
    + defining.join(', ') + ')');

// Les deux anciens ports ne redéfinissent plus rien.
for (const old of ['js/modules/admin-service-accounts.js', 'js/modules/admin-docker-scanner.js']) {
    const src = readFileSync(join(publicDir, old), 'utf8');
    assert.ok(!DEF_RE.test(src.replace(DEF_RE, '')) && !(src.match(DEF_RE)),
        old + ' ne doit plus définir copyToClipboard');
    assert.ok(src.includes('modules/utils.js'),
        old + ' doit pointer vers la définition canonique (commentaire)');
}

// Ordre de chargement : utils.js AVANT les deux modules (sans épingler les ?v=).
const indexHtml = readAssembledIndex();
const at = name => indexHtml.indexOf(`js/modules/${name}`);
const atUtils = at('utils.js');
assert.notEqual(atUtils, -1, 'index.html charge modules/utils.js');
assert.ok(atUtils < at('admin-service-accounts.js'),
    'utils.js doit être chargé avant admin-service-accounts.js');
assert.ok(atUtils < at('admin-docker-scanner.js'),
    'utils.js doit être chargé avant admin-docker-scanner.js');

// Appelants épinglés (recensement du défaut).
assert.ok(indexHtml.includes('data-action="copyToClipboard" data-args="saClientId"'),
    'appelant modale : bouton Client ID (index.html)');
assert.ok(indexHtml.includes('data-action="copyToClipboard" data-args="saClientSecret"'),
    'appelant modale : bouton Client Secret (index.html)');
const scanner = readFileSync(join(publicDir, 'js/modules/admin-docker-scanner.js'), 'utf8');
assert.match(scanner, /data-action="copyToClipboard" data-arg1=/,
    'appelant scanner : data-arg1 texte direct (admin-docker-scanner.js)');

console.log('OK statique : une seule définition (utils.js), ordre de chargement sûr, appelants recensés');

// ===== 2) Logique : les deux chemins sur la définition canonique =====

// --- Stubs DOM/navigator/showToast (le module n'accède pas au DOM au chargement) ---
const FIELD_VALUE = 'HUB-client-id-1234';
const fakeField = {}; // sera « instanceof » via les classes ci-dessous
globalThis.HTMLInputElement = class HTMLInputElement {};
globalThis.HTMLTextAreaElement = class HTMLTextAreaElement {};
Object.setPrototypeOf(fakeField, globalThis.HTMLInputElement.prototype);
fakeField.value = FIELD_VALUE;

const execCalls = [];
const createdTextareas = [];
globalThis.document = {
    getElementById: id => (id === 'saClientId' ? fakeField : null),
    createElement: () => {
        const el = {
            value: '',
            attrs: {},
            style: {},
            setAttribute(k, v) { this.attrs[k] = v; },
            select() {},
        };
        createdTextareas.push(el);
        return el;
    },
    execCommand: cmd => { execCalls.push(cmd); return true; },
    body: { appendChild() {}, removeChild() {} },
};
const toasts = [];
globalThis.showToast = (title, msg, kind) => toasts.push({ title, msg, kind });

// navigator : selon la version de Node il est absent (<= 20) ou un getter
// configurable (>= 21) — defineProperty couvre les deux cas.
let navReplaced = false;
const navDefault = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
try {
    Object.defineProperty(globalThis, 'navigator', {
        value: {},
        configurable: true,
        writable: true,
    });
    navReplaced = true;
} catch {
    // navigator non redéfinissable : la fonction canonique tolère son absence
    // (repli execCommand) — le scénario « clipboard API » ne peut pas passer.
}

// Chargement du module frontend (script à globales, pas un module ESM) —
// même pattern que test_audit_labels.mjs : eval indirect + shim d'exposition.
const modulePath = join(publicDir, 'js', 'modules', 'utils.js');
(0, eval)(
    readFileSync(modulePath, 'utf8')
    + `\n;globalThis.__c2cTest = { copyToClipboard, copyToClipboardFallback };`
);
const { copyToClipboard } = globalThis.__c2cTest;
assert.equal(typeof copyToClipboard, 'function', 'copyToClipboard exposée par utils.js');

try {
    // --- Chemin « id de champ » : la VALEUR est copiée (défaut corrigé) ---
    if (navReplaced) {
        let copied = null;
        globalThis.navigator.clipboard = { writeText: async t => { copied = t; } };
        toasts.length = 0;
        await copyToClipboard('saClientId');
        assert.equal(copied, FIELD_VALUE,
            'chemin id : la VALEUR du champ doit être copiée, pas l\'identifiant');
        assert.equal(toasts[0]?.title, 'Copié', 'chemin id : toast de succès');
        assert.equal(execCalls.length, 0, 'chemin id : pas de repli nécessaire');

        // --- Chemin « texte direct » : la chaîne est copiée telle quelle ---
        copied = null;
        const direct = 'hub_Xyz123&#10;secret_ÀB\nligne2';
        await copyToClipboard(direct);
        assert.equal(copied, direct,
            'chemin texte : la chaîne doit être copiée telle quelle (multi-ligne, unicode)');

        // Chaîne sans champ correspondant : traitée comme texte (règle documentée).
        copied = null;
        await copyToClipboard('chaîne-sans-champ');
        assert.equal(copied, 'chaîne-sans-champ',
            'chaîne sans champ correspondant : copiée comme texte direct');

        // --- Repli execCommand : clipboard API qui refuse ---
        globalThis.navigator.clipboard = {
            writeText: async () => { throw new Error('permission refusée'); },
        };
        execCalls.length = 0;
        createdTextareas.length = 0;
        toasts.length = 0;
        await copyToClipboard('via-repli');
        assert.deepEqual(execCalls, ['copy'], 'repli : execCommand("copy") appelé');
        assert.equal(createdTextareas[0]?.value, 'via-repli',
            'repli : la textarea transitoire porte le texte');
        assert.equal(toasts[0]?.title, 'Copié', 'repli : toast de succès quand execCommand réussit');

        // --- navigator.clipboard absent : repli direct ---
        globalThis.navigator = {};
        execCalls.length = 0;
        toasts.length = 0;
        await copyToClipboard('sans-clipboard');
        assert.deepEqual(execCalls, ['copy'], 'sans clipboard API : repli direct');
        assert.equal(toasts[0]?.title, 'Copié', 'sans clipboard API : succès via repli');
    } else {
        // navigator non redéfinissable : le chemin « texte direct » passe par
        // le repli execCommand (la fonction tolère l'absence de clipboard API).
        execCalls.length = 0;
        toasts.length = 0;
        await copyToClipboard('direct-sans-navigator');
        assert.deepEqual(execCalls, ['copy'], 'sans navigator : repli execCommand');
        assert.equal(createdTextareas[0]?.value, 'direct-sans-navigator',
            'sans navigator : texte copié via la textarea transitoire');
        assert.equal(toasts[0]?.title, 'Copié', 'sans navigator : toast de succès');
    }
} finally {
    if (navReplaced) {
        if (navDefault) Object.defineProperty(globalThis, 'navigator', navDefault);
        else delete globalThis.navigator;
    }
}

console.log('OK logique : chemin id (valeur copiée), chemin texte direct, repli execCommand');
console.log('test_copy_to_clipboard : tout est vert.');
