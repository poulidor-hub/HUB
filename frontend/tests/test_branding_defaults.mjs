#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) des VALEURS PAR DÉFAUT de
 * branding sur une installation fraîche (anomalie d'audit : les quatre
 * fichiers référencés par index.html/init.js — css/tokens.client.css,
 * branding/favicon.svg, branding/logo.svg, branding/branding.json — sont
 * gitignorés et produits par scripts/build-branding.sh, appelé par aucun
 * Makefile/Dockerfile/entrypoint → sur un clone frais le repli SPA nginx
 * répondait 200 text/html (index.html) pour tout /branding/* absent).
 *
 * Couvert :
 *  - frontend/Dockerfile : un RUN crée À L'IMAGE, en root avant USER nginx,
 *    les deux valeurs par défaut qui existent (placeholder identique à
 *    build-branding.sh pour css/tokens.client.css ; favicon par défaut du
 *    Hub pour branding/favicon.svg) — idempotent, n'écrase JAMAIS les
 *    artefacts d'un client ;
 *  - nginx.conf ET nginx-ssl.conf : `location ^~ /branding/` AVANT
 *    `location /`, `try_files $uri =404` (jamais le repli SPA), en-têtes de
 *    sécurité (snippet factorisé) et cache 7 jours comme les autres assets
 *    statiques à noms fixes versionnés ?v= ;
 *  - logo.svg et branding.json n'ont PAS de défaut (404 nominal, sondés par
 *    init.js) : le Dockerfile ne doit pas les créer ;
 *  - la page assemblée référence bien les quatre chemins (contrat côté
 *    front inchangé).
 *
 * Usage : node frontend/tests/test_branding_defaults.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const frontendDir = join(here, '..');
const publicDir = join(frontendDir, 'public');

const dockerfile = readFileSync(join(frontendDir, 'Dockerfile'), 'utf8');
const nginxHttp = readFileSync(join(frontendDir, 'nginx.conf'), 'utf8');
const nginxSsl = readFileSync(join(frontendDir, 'nginx-ssl.conf'), 'utf8');

// ===== 1) Dockerfile : valeurs par défaut créées à l'image, idempotentes =====

// Le RUN doit venir APRÈS la copie des fichiers statiques (les défauts
// s'appuient sur favicon.svg déployé) et AVANT `USER nginx` (mkdir/cp en
// root — nginx:alpine ne permet pas l'écriture à l'utilisateur nginx).
const copyPos = dockerfile.indexOf('COPY public/ /usr/share/nginx/html/');
const userPos = dockerfile.indexOf('USER nginx');
assert.ok(copyPos !== -1 && userPos !== -1 && copyPos < userPos,
    'Dockerfile : COPY public/ doit précéder USER nginx (le RUN des défauts s\'insère entre les deux)');

const runStart = dockerfile.indexOf('RUN cd /usr/share/nginx/html');
assert.ok(runStart !== -1, 'Dockerfile : le RUN des valeurs par défaut branding est absent');
// Le RUN s'étend sur plusieurs lignes (continuations « \ ») : capturer
// jusqu'à la première ligne ne se terminant pas par « \ ».
const runLines = [];
for (const line of dockerfile.slice(runStart).split('\n')) {
    runLines.push(line);
    if (!line.trimEnd().endsWith('\\')) break;
}
const runBlock = runLines.join('\n');
assert.ok(runBlock.includes('mkdir -p branding'), 'le RUN doit créer le dossier branding/');
// Garde idempotente : ne JAMAIS écraser un artefact client déjà présent.
assert.ok(runBlock.includes('[ -f css/tokens.client.css ] ||'),
    'tokens.client.css : garde [ -f … ] || (idempotent, n\'écrase jamais le calque client)');
assert.ok(runBlock.includes('[ -f branding/favicon.svg ] ||'),
    'branding/favicon.svg : garde [ -f … ] || (idempotent, n\'écrase jamais le favicon client)');
assert.ok(runBlock.includes("printf '/* calque client — vide */\\n' > css/tokens.client.css"),
    'placeholder tokens.client.css identique à build-branding.sh (« /* calque client — vide */ »)');
assert.ok(runBlock.includes('cp favicon.svg branding/favicon.svg'),
    'favicon par défaut = copie de favicon.svg du Hub (même règle que build-branding.sh)');
// logo.svg / branding.json : PAS de valeur par défaut (404 nominal attendu
// par init.js) — le RUN ne doit pas les créer.
assert.ok(!runBlock.includes('logo.svg'), 'logo.svg n\'a PAS de défaut : le RUN ne doit pas le créer (404 nominal)');
assert.ok(!runBlock.includes('branding.json'), 'branding.json n\'a PAS de défaut : le RUN ne doit pas le créer (404 nominal)');

// ===== 2) nginx : /branding/ en 404 net, jamais le repli SPA, cache 7 j =====

function assertBrandingLocation(conf, label) {
    const m = conf.match(/location \^~ \/branding\/ \{([\s\S]*?)\n    \}/);
    assert.ok(m, `${label} : location ^~ /branding/ absente`);
    const block = m[1];
    assert.ok(block.includes('try_files $uri =404;'),
        `${label} : /branding/ doit répondre 404 net (try_files $uri =404) — jamais le repli SPA index.html`);
    assert.ok(block.includes('security-headers.conf'),
        `${label} : /branding/ doit porter les en-têtes de sécurité (snippet factorisé)`);
    assert.ok(block.includes('max-age=604800'),
        `${label} : /branding/ doit être mis en cache 7 jours (max-age=604800, comme les assets à noms fixes)`);
    // AVANT location / (le repli SPA) : lisibilité + intention de priorité.
    const brandingPos = conf.indexOf('location ^~ /branding/');
    const spaPos = conf.indexOf('location / {');
    assert.ok(brandingPos !== -1 && spaPos !== -1 && brandingPos < spaPos,
        `${label} : la location /branding/ doit précéder location /`);
}
assertBrandingLocation(nginxHttp, 'nginx.conf');
assertBrandingLocation(nginxSsl, 'nginx-ssl.conf');

// ===== 3) La page assemblée référence les quatre chemins (contrat front) =====

const rawIndex = readFileSync(join(publicDir, 'index.html'), 'utf8');
let indexHtml = rawIndex;
if (/@hub:fragment\s/.test(rawIndex)) {
    const r = spawnSync('python3', [join(here, '..', '..', 'scripts', 'build_index.py'),
        '--index', join(publicDir, 'index.html'), 'build'], { encoding: 'buffer' });
    if (r.status !== 0) throw new Error('build_index.py build a échoué : ' + r.stderr);
    indexHtml = r.stdout.toString('utf8');
}
for (const path of ['branding/favicon.svg', 'css/tokens.client.css', 'branding/logo.svg', 'branding/branding.json']) {
    assert.ok(indexHtml.includes(path) || path === 'branding/branding.json',
        `la page assemblée doit référencer ${path}`);
}
const initSrc = readFileSync(join(publicDir, 'js/modules/init.js'), 'utf8');
assert.ok(initSrc.includes("fetch('branding/branding.json'"),
    'init.js doit sonder branding/branding.json (404 nominal, silencieux)');

console.log('test_branding_defaults : OK — Dockerfile crée les valeurs par défaut (idempotent),');
console.log('nginx sert /branding/ en 404 net avec cache 7 j, logo/branding.json sans défaut (404 nominal).');
