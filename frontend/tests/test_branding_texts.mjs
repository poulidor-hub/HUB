#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) des TEXTES de marque du
 * calque branding client — option A « généré, jamais nos fichiers »
 * (décision mainteneur du 23/12/2026, cf. docs/BRANDING-HUB.md).
 *
 * Couvert :
 *  - scripts/build-branding.sh (bac à sable temporaire, JAMAIS le dépôt) :
 *      · branding/branding.json présent → copie verbatim vers
 *        frontend/public/branding/branding.json ;
 *      · branding.json retiré de branding/ → la copie déployée est
 *        supprimée (même règle « retrait si source disparue » que le
 *        logo) ;
 *      · branding.json absent dès le départ → rien de déployé, message
 *        clair, exécution idempotente ;
 *  - index.html : la navbar expose le hook <span id="brandName">Hub</span>
 *    (texte par défaut inchangé) et le <title> par défaut est intact ;
 *  - frontend/public/js/modules/init.js (boot) : référence
 *    branding/branding.json, applique « name » sur #brandName et « title »
 *    sur document.title, avec un catch propre (aucun console.* dans la
 *    fonction) et un appel fire-and-forget au DOMContentLoaded (le boot
 *    n'attend pas le fetch).
 *
 * Usage : node frontend/tests/test_branding_texts.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url)); // frontend/tests
const repoRoot = resolve(here, '..', '..');
const indexHtml = readFileSync(join(repoRoot, 'frontend', 'public', 'index.html'), 'utf8');
const initJs = readFileSync(join(repoRoot, 'frontend', 'public', 'js', 'modules', 'init.js'), 'utf8');
const generator = join(repoRoot, 'scripts', 'build-branding.sh');

// ===== 1) index.html : hook #brandName + titre par défaut intacts =====

assert.ok(indexHtml.includes('<span id="brandName">Hub</span>'),
    'index.html doit exposer le hook <span id="brandName">Hub</span> dans la navbar-brand (texte par défaut inchangé)');
assert.ok(indexHtml.includes("<title>Hub - Portail d'Applications</title>"),
    "le titre par défaut de la page doit rester « Hub - Portail d'Applications » (le titre client n'est appliqué qu'au boot)");
console.log('OK index.html : hook #brandName présent, titre par défaut intact');

// ===== 2) init.js (boot) : fetch branding.json, application silencieuse =====

assert.ok(initJs.includes("fetch('branding/branding.json'"),
    'init.js doit référencer branding/branding.json (fetch du calque de textes)');
assert.ok(/async function applyBrandingTexts\(\)/.test(initJs),
    'init.js doit définir applyBrandingTexts()');
assert.ok(initJs.includes("document.getElementById('brandName')"),
    'init.js doit viser le hook #brandName pour la clé « name »');
assert.ok(/document\.title\s*=\s*title/.test(initJs),
    'init.js doit poser document.title pour la clé « title »');
assert.ok(/typeof data\?\.name === 'string'/.test(initJs) && /typeof data\?\.title === 'string'/.test(initJs),
    'init.js doit ignorer proprement une clé absente ou non textuelle (garde typeof string)');

// Ni blocage du boot : appel fire-and-forget (pas de await) au boot.
assert.ok(/DOMContentLoaded[\s\S]*?\n\s*applyBrandingTexts\(\);/.test(initJs),
    "init.js doit appeler applyBrandingTexts() au DOMContentLoaded SANS await (boot non bloquant)");
assert.ok(!/\n\s*await\s+applyBrandingTexts\(\)/.test(initJs),
    'applyBrandingTexts() ne doit jamais être awaited (le boot ne doit pas attendre le branding)');

// Ni hurlement en console : catch propre, aucun console.* dans la fonction.
const fnBody = initJs.slice(
    initJs.indexOf('async function applyBrandingTexts()'),
    initJs.indexOf('document.addEventListener', initJs.indexOf('async function applyBrandingTexts()')),
);
assert.ok(fnBody.includes('} catch (error) {'), 'applyBrandingTexts doit envelopper son fetch dans un try/catch');
assert.ok(!/console\.(log|warn|error|info|debug)\(/.test(fnBody),
    'applyBrandingTexts ne doit rien écrire en console (404 = cas nominal, catch silencieux)');
console.log('OK init.js : fetch branding/branding.json, garde typeof, document.title, catch silencieux, boot non bloquant');

// ===== 3) Générateur : exécutable, puis bac à sable (JAMAIS le dépôt) =====

assert.ok((statSync(generator).mode & 0o111) !== 0,
    'scripts/build-branding.sh doit être exécutable');

/** Bac à sable minimal : le script réel + le favicon par défaut réel. */
function makeSandbox() {
    const sb = mkdtempSync(join(tmpdir(), 'hub-branding-texts-'));
    mkdirSync(join(sb, 'scripts'), { recursive: true });
    mkdirSync(join(sb, 'frontend', 'public', 'css'), { recursive: true });
    cpSync(generator, join(sb, 'scripts', 'build-branding.sh'));
    cpSync(join(repoRoot, 'frontend', 'public', 'favicon.svg'), join(sb, 'frontend', 'public', 'favicon.svg'));
    return sb;
}

const runGen = sb => spawnSync('bash', [join(sb, 'scripts', 'build-branding.sh')], { encoding: 'utf8' });
const sbBrandingJson = sb => join(sb, 'frontend', 'public', 'branding', 'branding.json');

// --- 3a) branding.json présent : copie verbatim + message clair ---
{
    const sb = makeSandbox();
    try {
        const clientJson = '{\n  "name": "ACME",\n  "title": "ACME - Portail d\'Applications"\n}\n';
        mkdirSync(join(sb, 'branding'), { recursive: true });
        writeFileSync(join(sb, 'branding', 'branding.json'), clientJson);

        const r = runGen(sb);
        assert.equal(r.status, 0, 'le générateur doit réussir avec branding.json : ' + r.stderr);
        assert.equal(readFileSync(sbBrandingJson(sb), 'utf8'), clientJson,
            'branding/branding.json doit être copié verbatim vers public/branding/branding.json');
        assert.ok(r.stdout.includes('branding.json'),
            'le message doit nommer branding.json quand les textes client sont déployés');
        assert.ok(r.stdout.includes('textes client actifs'),
            'le message doit annoncer clairement l\'activation des textes client');
        console.log('OK générateur (branding.json présent) : copie verbatim + message clair');
    } finally {
        rmSync(sb, { recursive: true, force: true });
    }
}

// --- 3b) branding.json retiré : la copie déployée est supprimée ---
{
    const sb = makeSandbox();
    try {
        mkdirSync(join(sb, 'branding'), { recursive: true });
        writeFileSync(join(sb, 'branding', 'branding.json'), '{ "name": "ACME" }\n');
        assert.equal(runGen(sb).status, 0);
        assert.ok(existsSync(sbBrandingJson(sb)), 'prérequis : le premier run a déployé branding.json');

        rmSync(join(sb, 'branding', 'branding.json'));
        const r = runGen(sb);
        assert.equal(r.status, 0, 'le générateur doit réussir après retrait de branding.json : ' + r.stderr);
        assert.ok(!existsSync(sbBrandingJson(sb)),
            'une copie déployée par un run précédent mais retirée de branding/ doit être supprimée');
        assert.ok(r.stdout.includes('supprimée'),
            'le message de retrait doit annoncer explicitement la suppression de la copie déployée');
        assert.ok(r.stdout.includes("textes d'origine"),
            "le message de retrait doit annoncer le retour aux textes d'origine");
        console.log('OK générateur (branding.json retiré) : copie déployée supprimée — même règle que le logo');
    } finally {
        rmSync(sb, { recursive: true, force: true });
    }
}

// --- 3c) branding.json absent dès le départ : rien déployé, idempotent ---
{
    const sb = makeSandbox();
    try {
        let r = runGen(sb);
        assert.equal(r.status, 0, 'le générateur doit réussir sans branding.json : ' + r.stderr);
        assert.ok(!existsSync(sbBrandingJson(sb)),
            'sans branding/branding.json : aucune copie ne doit être déployée');
        assert.ok(r.stdout.includes('pas de branding.json'),
            "le message doit dire explicitement que branding.json est absent (optionnel)");
        assert.ok(r.stdout.includes('textes par défaut'),
            "le message doit annoncer que les textes par défaut du Hub restent actifs");

        // Idempotence : un deuxième run produit exactement le même état.
        r = runGen(sb);
        assert.equal(r.status, 0, 'le générateur doit être relançable : ' + r.stderr);
        assert.ok(!existsSync(sbBrandingJson(sb)), 'idempotence : toujours rien de déployé');
        console.log('OK générateur (branding.json absent) : rien déployé, message clair, idempotent');
    } finally {
        rmSync(sb, { recursive: true, force: true });
    }
}

console.log('test_branding_texts : tout est vert.');
