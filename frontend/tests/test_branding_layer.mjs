#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) du calque de branding
 * client côté Hub — option A « généré, jamais nos fichiers » (décision
 * mainteneur du 23/12/2026, cf. docs/BRANDING-HUB.md).
 *
 * Couvert :
 *  - index.html : le favicon référence branding/favicon.svg (avec le
 *    motif ?v=) et l'ancien chemin racine favicon.svg a disparu ;
 *  - index.html : l'ORDRE des feuilles — css/tokens.css (tokens socle)
 *    AVANT css/tokens.client.css (calque client, surcharge par cascade)
 *    AVANT css/style.css — l'ordre est ce qui rend la surcharge possible ;
 *  - .gitignore : les trois artefacts (dossier source branding/,
 *    frontend/public/branding/, css/tokens.client.css) sont ignorés —
 *    git doit rester propre quoi que fasse le client ;
 *  - scripts/build-branding.sh exécutable et, lancé par le test dans un
 *    bac à sable temporaire (JAMAIS dans le dépôt) :
 *      · sans branding/ : placeholder minimal css/tokens.client.css
 *        (« calque client — vide »), favicon PAR DÉFAUT déployé,
 *        exécution idempotente ;
 *      · avec branding/ complet : copie verbatim des trois fichiers ;
 *      · logo client retiré de branding/ : l'ancien logo déployé est
 *        supprimé (frontend/public/branding/ reflète toujours branding/) ;
 *      · branding/ supprimé ensuite : retour à l'identité d'origine.
 *
 * Usage : node frontend/tests/test_branding_layer.mjs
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
const generator = join(repoRoot, 'scripts', 'build-branding.sh');

// ===== 1) index.html : favicon sur le chemin branding/ =====

const faviconLink = indexHtml.match(/<link rel="icon"[^>]*href="branding\/favicon\.svg\?v=\d+\.\d+\.\d+"/);
assert.ok(faviconLink,
    'index.html doit référencer branding/favicon.svg avec le motif ?v= (calque client, défaut fourni par le générateur)');
assert.ok(!indexHtml.includes('href="favicon.svg?v='),
    'l\'ancien chemin favicon.svg à la racine de public/ ne doit plus être référencé');
console.log('OK favicon : branding/favicon.svg référencé avec ?v=, ancien chemin racine abandonné');

// ===== 2) index.html : ordre des feuilles de style =====

// Le calque client doit arriver APRÈS les tokens socle (il les surcharge
// par cascade) et AVANT style.css (les alias de style.css peuvent rester
// consommés par des règles clientes ; tokens avant style reste le contrat
// test_css_tokens.mjs §5).
const tokensLink = indexHtml.match(/<link href="css\/tokens\.css\?v=\d+\.\d+\.\d+" rel="stylesheet">/);
const clientLink = indexHtml.match(/<link href="css\/tokens\.client\.css\?v=\d+\.\d+\.\d+" rel="stylesheet">/);
const styleLink = indexHtml.match(/<link href="css\/style\.css\?v=\d+\.\d+\.\d+" rel="stylesheet">/);
assert.ok(tokensLink, 'index.html doit lier css/tokens.css avec ?v=');
assert.ok(clientLink, 'index.html doit lier css/tokens.client.css avec ?v= (calque client)');
assert.ok(styleLink, 'index.html doit lier css/style.css avec ?v=');
const posTokens = indexHtml.indexOf(tokensLink[0]);
const posClient = indexHtml.indexOf(clientLink[0]);
const posStyle = indexHtml.indexOf(styleLink[0]);
assert.ok(posTokens < posClient,
    'css/tokens.css doit être liée AVANT css/tokens.client.css (le calque client surcharge par cascade)');
assert.ok(posClient < posStyle,
    'css/tokens.client.css doit être liée AVANT css/style.css (ordre tokens → style du contrat T5)');
console.log('OK ordre : tokens.css → tokens.client.css → style.css (calque client en position de surcharge)');

// ===== 3) .gitignore : les artefacts ne seront jamais commités =====

const gitignore = readFileSync(join(repoRoot, '.gitignore'), 'utf8');
for (const entry of ['/branding/', '/frontend/public/branding/', '/frontend/public/css/tokens.client.css']) {
    assert.ok(gitignore.includes(entry),
        `.gitignore doit ignorer ${entry} (généré — jamais nos fichiers)`);
}
console.log('OK .gitignore : branding/, public/branding/ et css/tokens.client.css ignorés');

// ===== 4) Générateur : exécutable, puis bac à sable (JAMAIS le dépôt) =====

assert.ok((statSync(generator).mode & 0o111) !== 0,
    'scripts/build-branding.sh doit être exécutable');

/** Bac à sable minimal : le script réel + le favicon par défaut réel. */
function makeSandbox() {
    const sb = mkdtempSync(join(tmpdir(), 'hub-branding-'));
    mkdirSync(join(sb, 'scripts'), { recursive: true });
    mkdirSync(join(sb, 'frontend', 'public', 'css'), { recursive: true });
    cpSync(generator, join(sb, 'scripts', 'build-branding.sh'));
    cpSync(join(repoRoot, 'frontend', 'public', 'favicon.svg'), join(sb, 'frontend', 'public', 'favicon.svg'));
    return sb;
}

const runGen = sb => spawnSync('bash', [join(sb, 'scripts', 'build-branding.sh')], { encoding: 'utf8' });
const sbTokens = sb => readFileSync(join(sb, 'frontend', 'public', 'css', 'tokens.client.css'), 'utf8');
const sbFavicon = sb => readFileSync(join(sb, 'frontend', 'public', 'branding', 'favicon.svg'), 'utf8');

const defaultFavicon = readFileSync(join(repoRoot, 'frontend', 'public', 'favicon.svg'), 'utf8');
const PLACEHOLDER = '/* calque client — vide */\n';

// --- 4a) Sans branding/ : placeholder + favicon défaut, idempotent ---
{
    const sb = makeSandbox();
    try {
        let r = runGen(sb);
        assert.equal(r.status, 0, 'le générateur doit réussir sans branding/ : ' + r.stderr);
        assert.equal(sbTokens(sb), PLACEHOLDER,
            'sans branding/tokens.client.css : placeholder minimal attendu');
        assert.equal(sbFavicon(sb), defaultFavicon,
            'sans branding/favicon.svg : le favicon par défaut du Hub doit être déployé');
        assert.ok(!existsSync(join(sb, 'frontend', 'public', 'branding', 'logo.svg')),
            'sans logo client : aucun logo déployé');

        // Idempotence : un deuxième run produit exactement le même état.
        r = runGen(sb);
        assert.equal(r.status, 0, 'le générateur doit être relançable : ' + r.stderr);
        assert.equal(sbTokens(sb), PLACEHOLDER, 'idempotence : placeholder inchangé');
        assert.equal(sbFavicon(sb), defaultFavicon, 'idempotence : favicon inchangé');
        console.log('OK générateur (sans branding/) : placeholder + favicon défaut, idempotent');
    } finally {
        rmSync(sb, { recursive: true, force: true });
    }
}

// --- 4b) Avec branding/ complet : copie verbatim des trois fichiers ---
{
    const sb = makeSandbox();
    try {
        mkdirSync(join(sb, 'branding'), { recursive: true });
        const clientTokens = ':root {\n  --hub-color-primary: #123456;\n  --hub-color-accent: #654321;\n}\n';
        const clientFavicon = '<svg xmlns="http://www.w3.org/2000/svg"><!-- client --></svg>\n';
        const clientLogo = '<svg xmlns="http://www.w3.org/2000/svg"><!-- logo client --></svg>\n';
        writeFileSync(join(sb, 'branding', 'tokens.client.css'), clientTokens);
        writeFileSync(join(sb, 'branding', 'favicon.svg'), clientFavicon);
        writeFileSync(join(sb, 'branding', 'logo.svg'), clientLogo);

        const r = runGen(sb);
        assert.equal(r.status, 0, 'le générateur doit réussir avec branding/ complet : ' + r.stderr);
        assert.equal(sbTokens(sb), clientTokens,
            'branding/tokens.client.css doit être copié verbatim vers css/tokens.client.css');
        assert.equal(sbFavicon(sb), clientFavicon,
            'branding/favicon.svg doit être copié verbatim vers public/branding/favicon.svg');
        assert.equal(readFileSync(join(sb, 'frontend', 'public', 'branding', 'logo.svg'), 'utf8'), clientLogo,
            'branding/logo.svg doit être copié verbatim vers public/branding/logo.svg');
        assert.ok(!r.stdout.includes('placeholder'), 'les messages ne doivent pas annoncer le repli quand le client fournit tout');
        console.log('OK générateur (branding/ complet) : les trois fichiers sont copiés verbatim');
    } finally {
        rmSync(sb, { recursive: true, force: true });
    }
}

// --- 4c) Logo client retiré : l'ancien logo déployé est supprimé ---
{
    const sb = makeSandbox();
    try {
        mkdirSync(join(sb, 'branding'), { recursive: true });
        writeFileSync(join(sb, 'branding', 'tokens.client.css'), ':root { --hub-color-primary: #123456; }\n');
        writeFileSync(join(sb, 'branding', 'favicon.svg'), '<svg><!-- client --></svg>\n');
        writeFileSync(join(sb, 'branding', 'logo.svg'), '<svg><!-- logo client --></svg>\n');
        assert.equal(runGen(sb).status, 0);
        assert.ok(existsSync(join(sb, 'frontend', 'public', 'branding', 'logo.svg')));

        rmSync(join(sb, 'branding', 'logo.svg'));
        const r = runGen(sb);
        assert.equal(r.status, 0, 'le générateur doit réussir après retrait du logo : ' + r.stderr);
        assert.ok(!existsSync(join(sb, 'frontend', 'public', 'branding', 'logo.svg')),
            'un logo déployé par un run précédent mais retiré de branding/ doit être supprimé');
        assert.equal(sbTokens(sb), ':root { --hub-color-primary: #123456; }\n',
            'les autres assets client restent déployés');
        console.log('OK générateur (logo retiré) : ancien logo déployé supprimé, état = branding/');
    } finally {
        rmSync(sb, { recursive: true, force: true });
    }
}

// --- 4d) branding/ supprimé ensuite : retour à l'identité d'origine ---
{
    const sb = makeSandbox();
    try {
        mkdirSync(join(sb, 'branding'), { recursive: true });
        writeFileSync(join(sb, 'branding', 'favicon.svg'), '<svg><!-- client --></svg>\n');
        writeFileSync(join(sb, 'branding', 'tokens.client.css'), ':root { --hub-color-primary: #123456; }\n');
        assert.equal(runGen(sb).status, 0);

        rmSync(join(sb, 'branding'), { recursive: true, force: true });
        const r = runGen(sb);
        assert.equal(r.status, 0, 'le générateur doit réussir après suppression de branding/ : ' + r.stderr);
        assert.equal(sbTokens(sb), PLACEHOLDER, 'retour au placeholder après suppression de branding/');
        assert.equal(sbFavicon(sb), defaultFavicon, 'retour au favicon par défaut après suppression de branding/');
        console.log('OK générateur (branding/ supprimé) : retour propre à l\'identité d\'origine');
    } finally {
        rmSync(sb, { recursive: true, force: true });
    }
}

console.log('test_branding_layer : tout est vert.');
