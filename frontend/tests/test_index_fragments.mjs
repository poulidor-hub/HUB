#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) de l'assembleur
 * scripts/build_index.py et du découpage de frontend/public/index.html en
 * fragments @hub:fragment / @hub:endfragment (décision mainteneur du
 * 23/12/2026 : une famille par tranche — vue Audit, modales, panneaux admin).
 *
 * Couvert :
 *  - bac à sable (tmpdir) : cycle complet sur une mini-page — extract
 *    (contenu verbatim dans le partial, fichier collapsé aux deux lignes
 *    de marqueurs), build (page complète recomposée à l'octet près),
 *    idempotence d'extract, check = 0, erreurs (fragment non fermé,
 *    partial manquant) = 1 ;
 *  - bac à sable imbriqué (profondeur 2) : index.html → admin.html →
 *    panneau (assemble récursif), extract sur le partial, refus des
 *    marqueurs au-delà de la profondeur 2 (check et build = 1) ;
 *  - bac à sable sous-dossier : nom `modals/demo` →
 *    partials/modals/demo.html (extract crée le sous-dossier) ;
 *  - bac à sable état assemblé : collapse régénère le squelette depuis la
 *    page + partials (round trip build → collapse → build octet pour
 *    octet), idempotence, et check à l'état assemblé PROUVE la cohérence
 *    partials ↔ page : toute dérive d'un partial — chrome d'un conteneur,
 *    panneau de niveau 2, feuille — ou un partial orphelin met le check
 *    au rouge ; collapse échoue aussi sur la dérive (même moteur) ;
 *  - dépôt réel, état SANS fragment (page assemblée : tip poussé ou
 *    pré-extraction) : build doit reproduire index.html à l'octet près
 *    (identité), check doit sortir 0 EN PROUVANT la cohérence partials ↔
 *    page (squelette régénéré puis ré-assemblé ≡ page) ; les deux
 *    injections de dérive du relecteur (chrome admin.html, panneau de
 *    niveau 2) doivent le mettre au rouge ;
 *  - dépôt réel, état AVEC fragments (squelette) : build(partials) doit
 *    reproduire la page d'avant extraction à l'octet près, les marqueurs
 *    doivent être adjacents, la vue Audit ne doit plus être dans le
 *    squelette mais bien dans le partial et la page assemblée, et check
 *    doit sortir 0 ;
 *  - dépôt réel, dans LES DEUX états : la page assemblée (construite ou
 *    brute) doit correspondre au sha256 épinglé APRÈS NORMALISATION des
 *    versions — SHA256_PAGE_NORMALISEE ci-dessous — et aucun partial ne
 *    doit contenir d'URL versionnée `?v=`.
 *
 * Pin « dynamique » (normalisé des versions) : sync_version.py réécrit à
 * chaque release les URLs `?v=X.Y.Z` et le badge navbar-version de
 * index.html ; un sha256 brut épinglé cassait donc à chaque bump sans que
 * le markup bouge. Le pin porte désormais sur la page avec ces deux
 * substitutions neutralisées (identiques aux RE de sync_version.py) :
 *      (?v=)\d+\.\d+\.\d+            -> ?v=@
 *      (class="navbar-version…">v)\d+\.\d+\.\d+ -> …>v@
 * Tout écart ultérieur = le découpage (ou une retouche manuelle) a altéré
 * la page au-delà des versions : refuser.
 *
 * Mise à jour délibérée du pin (nouvelle tranche ou évolution légitime de
 * la page) : recalculer le sha de la page assemblée normalisée, par exemple
 *   python3 scripts/build_index.py build | sed -E 's/\?v=[0-9]+\.[0-9]+\.[0-9]+/?v=@/g; s/(class="navbar-version[^"]*"[^>]*>v)[0-9]+\.[0-9]+\.[0-9]+/\1@/g' | sha256sum
 * puis remplacer la constante.
 *
 * Usage : node frontend/tests/test_index_fragments.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url)); // frontend/tests
const repoRoot = resolve(here, '..', '..');
const script = join(repoRoot, 'scripts', 'build_index.py');
const indexPath = join(repoRoot, 'frontend', 'public', 'index.html');
const partialsDir = join(repoRoot, 'frontend', 'partials');

/**
 * sha256 de la page assemblée APRÈS normalisation des versions (?v= et
 * badge navbar → « @ ») — point de référence : page 3.160.0 après la Task 3
 * du plan 2026-12-24-admin-securite (catégorie hub « Sécurité » : pane
 * #tabSecurity inséré après #tabRouting dans la page, partial
 * admin-tab-security.html identique octet pour octet, marqueurs
 * admin-tab-security posés dans admin.html, balise script admin-security.js
 * ajoutée après admin-firewall.js).
 * Procédure de mise à jour délibérée : voir en-tête.
 */
const SHA256_PAGE_NORMALISEE =
    'cdb20560bb0a51b63f156b1c542b63300c969407f3dbc719b68035b4bb61684a';

const sha256 = buf => createHash('sha256').update(buf).digest('hex');

/** Normalisation des versions, miroir exact des RE de sync_version.py. */
function normaliser(page) {
    return page
        .replace(/\?v=\d+\.\d+\.\d+/g, '?v=@')
        .replace(/(class="navbar-version[^"]*"[^>]*>\s*v)\d+\.\d+\.\d+/g, '$1@');
}

function runPy(args) {
    const r = spawnSync('python3', [script, ...args], { encoding: 'buffer' });
    if (r.error) throw r.error;
    return {
        status: r.status,
        stdout: r.stdout.toString('utf8'),
        stderr: r.stderr.toString('utf8'),
    };
}

// ===== 1) Bac à sable : cycle complet de l'assembleur =====

const sandbox = mkdtempSync(join(tmpdir(), 'hub-index-fragments-'));
try {
    const sbIndex = join(sandbox, 'index.html');
    const sbPartials = join(sandbox, 'partials');
    const inline = 'AVANT\n'
        + '    <!-- @hub:fragment demo -->\n'
        + 'LIGNE1\nLIGNE2\n'
        + '    <!-- @hub:endfragment demo -->\n'
        + 'APRES\n';
    const collapsed = 'AVANT\n'
        + '    <!-- @hub:fragment demo -->\n'
        + '    <!-- @hub:endfragment demo -->\n'
        + 'APRES\n';
    const assembled = 'AVANT\nLIGNE1\nLIGNE2\nAPRES\n';

    // extract : contenu verbatim dans le partial, index collapsé aux marqueurs.
    writeFileSync(sbIndex, inline);
    let r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'extract']);
    assert.equal(r.status, 0, 'extract doit réussir : ' + r.stderr);
    assert.equal(readFileSync(sbIndex, 'utf8'), collapsed,
        'extract doit collapse index.html aux deux lignes de marqueurs');
    assert.equal(readFileSync(join(sbPartials, 'demo.html'), 'utf8'), 'LIGNE1\nLIGNE2\n',
        'extract doit écrire le contenu verbatim dans le partial');

    // build : la page complète recomposée est identique à l'originale.
    const sbBuilt = join(sandbox, 'built.html');
    r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'build', '--output', sbBuilt]);
    assert.equal(r.status, 0, 'build doit réussir : ' + r.stderr);
    assert.equal(readFileSync(sbBuilt, 'utf8'), assembled,
        'build doit recomposer la page complète à l\'octet près');

    // Idempotence : extract sur un état déjà collapsé ne touche pas le partial.
    const partialBefore = readFileSync(join(sbPartials, 'demo.html'), 'utf8');
    r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'extract']);
    assert.equal(r.status, 0, 'extract idempotent doit réussir : ' + r.stderr);
    assert.equal(readFileSync(sbIndex, 'utf8'), collapsed, 'extract idempotent : index inchangé');
    assert.equal(readFileSync(join(sbPartials, 'demo.html'), 'utf8'), partialBefore,
        'extract idempotent : partial non écrasé');

    // check : cohérence squelette + partials.
    r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'check']);
    assert.equal(r.status, 0, 'check doit sortir 0 sur un état cohérent : ' + r.stderr);

    // Erreurs : fragment non fermé, partial manquant.
    writeFileSync(join(sandbox, 'unterminated.html'), 'A\n<!-- @hub:fragment x -->\nc\n');
    r = runPy(['--index', join(sandbox, 'unterminated.html'), '--partials-dir', sbPartials, 'check']);
    assert.equal(r.status, 1, 'check doit sortir 1 sur un fragment non fermé');
    writeFileSync(join(sandbox, 'orphan.html'),
        'A\n<!-- @hub:fragment absent -->\n<!-- @hub:endfragment absent -->\nB\n');
    r = runPy(['--index', join(sandbox, 'orphan.html'), '--partials-dir', sbPartials, 'build']);
    assert.equal(r.status, 1, 'build doit sortir 1 sur un partial manquant');
    r = runPy(['--index', join(sandbox, 'orphan.html'), '--partials-dir', sbPartials, 'check']);
    assert.equal(r.status, 1, 'check doit sortir 1 sur un partial manquant');

    console.log('OK bac à sable : extract/build/idempotence/check/erreurs');
} finally {
    rmSync(sandbox, { recursive: true, force: true });
}

// ===== 2) Bac à sable : imbrication profondeur 2 (index → admin → panneau) =====

{
    const sb = mkdtempSync(join(tmpdir(), 'hub-index-fragments-nested-'));
    try {
        const sbIndex = join(sb, 'index.html');
        const sbPartials = join(sb, 'partials');
        mkdirSync(sbPartials, { recursive: true });
        const full = 'CHROME-HAUT\nADMIN-A\nPANEL\nADMIN-B\nCHROME-BAS\n';
        writeFileSync(sbIndex,
            'CHROME-HAUT\n<!-- @hub:fragment admin -->\n<!-- @hub:endfragment admin -->\nCHROME-BAS\n');
        writeFileSync(join(sbPartials, 'admin.html'),
            'ADMIN-A\n<!-- @hub:fragment admin-tab-x -->\n<!-- @hub:endfragment admin-tab-x -->\nADMIN-B\n');
        writeFileSync(join(sbPartials, 'admin-tab-x.html'), 'PANEL\n');

        // build récursif : aucun marqueur ne survit dans la page assemblée.
        let r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'build']);
        assert.equal(r.status, 0, 'build imbriqué doit réussir : ' + r.stderr);
        assert.equal(r.stdout, full, 'build doit assembler les deux niveaux à l\'octet près');
        assert.ok(!r.stdout.includes('@hub:'), 'la page assemblée ne doit contenir aucun marqueur');

        // check récursif.
        r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'check']);
        assert.equal(r.status, 0, 'check imbriqué doit sortir 0 : ' + r.stderr);

        // Refus des marqueurs au-delà de la profondeur 2.
        writeFileSync(join(sbPartials, 'admin-tab-x.html'),
            'DEEP-A\n<!-- @hub:fragment deep -->\n<!-- @hub:endfragment deep -->\nDEEP-B\n');
        r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'check']);
        assert.equal(r.status, 1, 'check doit refuser des marqueurs au niveau 3');
        r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'build']);
        assert.equal(r.status, 1, 'build doit refuser des marqueurs au niveau 3');
        writeFileSync(join(sbPartials, 'admin-tab-x.html'), 'PANEL\n');

        // extract imbriqué : contenu inline d'un partial → nouveau partial.
        writeFileSync(join(sbPartials, 'admin.html'),
            'ADMIN-A\n<!-- @hub:fragment admin-tab-y -->\nPANEL-Y\n<!-- @hub:endfragment -->\nADMIN-B\n');
        r = runPy(['--index', join(sbPartials, 'admin.html'), '--partials-dir', sbPartials, 'extract']);
        assert.equal(r.status, 0, 'extract imbriqué doit réussir : ' + r.stderr);
        assert.equal(readFileSync(join(sbPartials, 'admin-tab-y.html'), 'utf8'), 'PANEL-Y\n',
            'extract imbriqué doit écrire le partial du panneau');
        r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'build']);
        assert.equal(r.status, 0);
        assert.equal(r.stdout, 'CHROME-HAUT\nADMIN-A\nPANEL-Y\nADMIN-B\nCHROME-BAS\n');

        // Sous-dossier : nom `modals/demo` → partials/modals/demo.html.
        writeFileSync(sbIndex,
            'C1\n<!-- @hub:fragment modals/demo -->\nMODAL\n<!-- @hub:endfragment modals/demo -->\nC2\n');
        r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'extract']);
        assert.equal(r.status, 0, 'extract en sous-dossier doit réussir : ' + r.stderr);
        assert.equal(readFileSync(join(sbPartials, 'modals', 'demo.html'), 'utf8'), 'MODAL\n',
            'extract doit créer le sous-dossier et écrire le partial');
        r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'check']);
        assert.equal(r.status, 0, 'check après extraction en sous-dossier : ' + r.stderr);

        console.log('OK bac à sable imbriqué : profondeur 2, extract partial, niveau 3 refusé, sous-dossier');
    } finally {
        rmSync(sb, { recursive: true, force: true });
    }
}

// ===== 3) Dépôt réel : état du découpage =====

const skeleton = readFileSync(indexPath, 'utf8');
const hasFragments = /@hub:fragment\s/.test(skeleton);

// Page assemblée de référence : brute si déjà assemblée, construite sinon.
let pageAssembled;
if (!hasFragments) {
    // État pré-extraction / tip assemblé : l'assembleur doit être l'identité octet pour octet.
    let r = runPy(['--index', indexPath, 'build']);
    assert.equal(r.status, 0, 'build (sans fragment) doit réussir : ' + r.stderr);
    assert.equal(sha256(Buffer.from(r.stdout, 'utf8')), sha256(readFileSync(indexPath)),
        'build sans fragment doit reproduire index.html à l\'octet près (identité)');
    pageAssembled = r.stdout;
    r = runPy(['--index', indexPath, 'check']);
    assert.equal(r.status, 0, 'check (sans fragment) doit sortir 0 — il prouve la cohérence partials ↔ page par reconstruction');
    console.log('OK dépôt : état sans marqueur — build = identité octet pour octet, check = 0 (preuve partials ↔ page)');
} else {
    // État post-extraction : build(partials) reproduit la page d'avant
    // extraction à l'octet près (preuve par sha256 normalisé, voir plus bas).
    let r = runPy(['--index', indexPath, 'build']);
    assert.equal(r.status, 0, 'build (avec fragments) doit réussir : ' + r.stderr);
    pageAssembled = r.stdout;

    // Marqueurs posés en deux lignes adjacentes (contenu remplacé, pas déplacé).
    assert.match(
        skeleton,
        /<!-- @hub:fragment audit -->\n\s*<!-- @hub:endfragment audit -->/,
        'les deux lignes de marqueurs du fragment audit doivent être adjacentes dans index.html');

    // La vue extraite n'est plus dans le squelette ; elle est dans le partial
    // et revient verbatim dans la page assemblée.
    assert.ok(!skeleton.includes('id="auditSection"'),
        'la vue Audit ne doit plus être inline dans index.html');
    const partial = readFileSync(join(partialsDir, 'audit.html'), 'utf8');
    assert.ok(partial.includes('id="auditSection"'),
        'partials/audit.html doit porter la vue Audit');
    assert.ok(pageAssembled.includes(partial),
        'la page assemblée doit inclure partials/audit.html verbatim');

    // Cohérence squelette + partials (récursif).
    r = runPy(['--index', indexPath, 'check']);
    assert.equal(r.status, 0, 'check (avec fragments) doit sortir 0 : ' + r.stderr);
    console.log('OK dépôt : état squelette — marqueurs adjacents, audit dans son partial, check = 0');
}

// ===== 4) Dépôt réel : pin normalisé + partials sans URL versionnée =====

// La page assemblée correspond au pin (versions neutralisées) : le
// découpage n'a déplacé aucune ligne de markup.
assert.equal(
    sha256(Buffer.from(normaliser(pageAssembled), 'utf8')), SHA256_PAGE_NORMALISEE,
    'la page assemblée (normalisée ?v=/badge) doit reproduire le sha256 épinglé — '
    + 'tout écart = markup altéré hors extraction encadrée');

// Aucun partial ne porte d'URL versionnée : sync_version.py ne scanne que
// index.html, une URL ?v= dans un partial serait figée à la release.
function walkPartials(dir) {
    const out = [];
    for (const entry of readdirSync(dir)) {
        const p = join(dir, entry);
        if (statSync(p).isDirectory()) out.push(...walkPartials(p));
        else if (entry.endsWith('.html')) out.push(p);
    }
    return out;
}
for (const p of walkPartials(partialsDir)) {
    assert.ok(!readFileSync(p, 'utf8').includes('?v='),
        `le partial ${p} ne doit contenir aucune URL ?v= (sync_version.py ne les réécrit pas)`);
}

// ===== 5) Bac à sable : état assemblé — collapse + preuve partials ↔ page =====

{
    const sb = mkdtempSync(join(tmpdir(), 'hub-index-fragments-assembled-'));
    try {
        const sbIndex = join(sb, 'index.html');
        const sbPartials = join(sb, 'partials');
        mkdirSync(join(sbPartials, 'modals'), { recursive: true });
        writeFileSync(sbIndex,
            'CHROME-HAUT\n'
            + '<!-- @hub:fragment admin -->\n<!-- @hub:endfragment admin -->\n'
            + '<!-- @hub:fragment modals/demo -->\n<!-- @hub:endfragment modals/demo -->\n'
            + 'CHROME-BAS\n');
        writeFileSync(join(sbPartials, 'admin.html'),
            'ADMIN-A\n<!-- @hub:fragment admin-tab-x -->\n<!-- @hub:endfragment admin-tab-x -->\nADMIN-B\n');
        writeFileSync(join(sbPartials, 'admin-tab-x.html'), 'PANEL\n');
        writeFileSync(join(sbPartials, 'modals', 'demo.html'), 'MODAL\n');

        // État assemblé (workflow release) : build --in-place efface les marqueurs.
        let r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'build', '--in-place']);
        assert.equal(r.status, 0, 'build --in-place doit réussir : ' + r.stderr);
        const page = readFileSync(sbIndex, 'utf8');
        assert.equal(page, 'CHROME-HAUT\nADMIN-A\nPANEL\nADMIN-B\nMODAL\nCHROME-BAS\n');
        assert.ok(!page.includes('@hub:'), 'la page assemblée ne doit plus porter de marqueur');

        // collapse --in-place : le squelette est régénéré depuis page + partials.
        r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'collapse', '--in-place']);
        assert.equal(r.status, 0, 'collapse --in-place doit réussir : ' + r.stderr);
        const regen = readFileSync(sbIndex, 'utf8');
        assert.ok(regen.includes('<!-- @hub:fragment admin -->'), 'collapse doit recoller le marqueur admin');
        assert.ok(regen.includes('<!-- @hub:fragment modals/demo -->'), 'collapse doit recoller le marqueur modals/demo (sous-dossier)');
        assert.ok(!regen.includes('ADMIN-A') && !regen.includes('MODAL'),
            'le squelette régénéré ne doit plus porter le contenu des fragments');

        // Idempotence : collapse sur un squelette ne touche à rien.
        r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'collapse', '--in-place']);
        assert.equal(r.status, 0, 'collapse idempotent doit réussir : ' + r.stderr);
        assert.equal(readFileSync(sbIndex, 'utf8'), regen, 'collapse idempotent : squelette inchangé');

        // Round trip : build --in-place restaure la page à l'octet près.
        r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'build', '--in-place']);
        assert.equal(r.status, 0, 'build après collapse doit réussir : ' + r.stderr);
        assert.equal(readFileSync(sbIndex, 'utf8'), page,
            'build(collapse(page)) doit reproduire la page à l\'octet près');

        // check à l'état assemblé : cohérence partials ↔ page PROUVÉE.
        r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'check']);
        assert.equal(r.status, 0, 'check assemblé doit sortir 0 : ' + r.stderr);
        assert.match(r.stderr, /prouvée/,
            'à l\'état assemblé, le message doit annoncer la preuve partials ↔ page');

        // Dérive 1 — chrome d'un partial conteneur (niveau 1) : check au rouge.
        const adminPath = join(sbPartials, 'admin.html');
        const admin0 = readFileSync(adminPath, 'utf8');
        writeFileSync(adminPath, admin0.replace('ADMIN-A', 'ADMIN-DERIVE'));
        r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'check']);
        assert.equal(r.status, 1, 'check doit détecter une dérive dans le chrome d\'un conteneur');
        writeFileSync(adminPath, admin0);

        // Dérive 2 — partial de niveau 2 : check au rouge.
        writeFileSync(join(sbPartials, 'admin-tab-x.html'), 'PANEL-DERIVE\n');
        r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'check']);
        assert.equal(r.status, 1, 'check doit détecter une dérive dans un partial de niveau 2');
        writeFileSync(join(sbPartials, 'admin-tab-x.html'), 'PANEL\n');

        // Dérive 3 — partial feuille (niveau 1) : check au rouge, et collapse aussi.
        writeFileSync(join(sbPartials, 'modals', 'demo.html'), 'MODAL-DERIVE\n');
        r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'check']);
        assert.equal(r.status, 1, 'check doit détecter une dérive dans un partial feuille');
        r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'collapse']);
        assert.equal(r.status, 1, 'collapse doit échouer sur une dérive partial ↔ page');
        writeFileSync(join(sbPartials, 'modals', 'demo.html'), 'MODAL\n');

        // Partial orphelin (ni dans la page, ni référencé) : check au rouge.
        writeFileSync(join(sbPartials, 'orphan.html'), 'ORPHAN\n');
        r = runPy(['--index', sbIndex, '--partials-dir', sbPartials, 'check']);
        assert.equal(r.status, 1, 'check doit refuser un partial orphelin à l\'état assemblé');
        rmSync(join(sbPartials, 'orphan.html'));

        // État assemblé SANS partial : rien à relier — check vert sans prétendre d'égalité.
        const sbSolo = join(sb, 'solo.html');
        writeFileSync(sbSolo, 'PAGE\n');
        r = runPy(['--index', sbSolo, '--partials-dir', join(sb, 'empty'), 'check']);
        assert.equal(r.status, 0, 'check assemblé sans partial doit sortir 0 : ' + r.stderr);
        assert.match(r.stderr, /aucun partial/, 'le message doit dire qu\'aucune égalité n\'est prétendue');

        console.log('OK bac à sable assemblé : collapse round trip octet, idempotence, dérives chrome/panneau/feuille/orphelin au rouge, preuve annoncée');
    } finally {
        rmSync(sb, { recursive: true, force: true });
    }
}

// ===== 6) Dépôt réel, état assemblé : collapse + dérives réelles (copies) =====

if (!hasFragments) {
    const sb = mkdtempSync(join(tmpdir(), 'hub-index-fragments-assembled-real-'));
    try {
        // collapse (stdout) : le squelette régénéré porte les 30 fragments de niveau 1.
        let r = runPy(['--index', indexPath, 'collapse']);
        assert.equal(r.status, 0, 'collapse réel doit réussir : ' + r.stderr);
        const regenSkeleton = r.stdout;
        const openings = regenSkeleton.split('\n').filter(l => l.includes('@hub:fragment '));
        assert.equal(openings.length, 30,
            'le squelette réel régénéré doit porter 30 fragments de niveau 1 '
            + '(chrome seul : audit + admin + 20 modales + 8 vues de la tranche 5)');
        assert.ok(regenSkeleton.includes('<!-- @hub:fragment admin -->'),
            'le squelette régénéré doit porter le fragment admin');
        assert.ok(regenSkeleton.includes('<!-- @hub:fragment modals/'),
            'le squelette régénéré doit porter les fragments modals/ (sous-dossier)');

        // Reconstruction squelette ↔ page : build(collapse(page)) ≡ page, octet pour octet.
        const skelPath = join(sb, 'skeleton-regen.html');
        writeFileSync(skelPath, regenSkeleton);
        r = runPy(['--index', skelPath, 'build']);
        assert.equal(r.status, 0, 'build du squelette régénéré doit réussir : ' + r.stderr);
        assert.equal(r.stdout, skeleton,
            'build(collapse(page)) doit reproduire la page réelle à l\'octet près');

        // Les deux injections de dérive du relecteur, sur une COPIE des
        // partials — le dépôt n'est jamais modifié.
        const pCopy = join(sb, 'partials');
        cpSync(partialsDir, pCopy, { recursive: true });
        const adminCopy = join(pCopy, 'admin.html');
        const adminOriginal = readFileSync(adminCopy, 'utf8');

        // Dérive 1 : une ligne de markup du chrome admin.html (conteneur).
        writeFileSync(adminCopy, adminOriginal.replace('\n', ' DÉRIVE\n'));
        r = runPy(['--index', indexPath, '--partials-dir', pCopy, 'check']);
        assert.equal(r.status, 1,
            'dérive du chrome admin.html doit mettre check au rouge à l\'état assemblé');
        assert.match(r.stderr, /introuvable/, 'l\'erreur doit nommer la dérive partial ↔ page');

        // Dérive 2 : le contenu d'un partial de niveau 2 (admin-tab-apps).
        writeFileSync(adminCopy, adminOriginal);
        const panelCopy = join(pCopy, 'admin-tab-apps.html');
        writeFileSync(panelCopy, readFileSync(panelCopy, 'utf8').replace('\n', ' DÉRIVE\n'));
        r = runPy(['--index', indexPath, '--partials-dir', pCopy, 'check']);
        assert.equal(r.status, 1,
            'dérive d\'un panneau de niveau 2 doit mettre check au rouge à l\'état assemblé');

        // Positif : les partials réels non dérivés → check vert avec preuve.
        r = runPy(['--index', indexPath, 'check']);
        assert.equal(r.status, 0, 'check réel à l\'état assemblé doit rester vert : ' + r.stderr);
        assert.match(r.stderr, /prouvée/,
            'à l\'état assemblé, le message doit annoncer la preuve partials ↔ page');

        console.log('OK dépôt assemblé : collapse 30 fragments, build(collapse) ≡ page, dérives chrome/panneau au rouge, preuve annoncée');
    } finally {
        rmSync(sb, { recursive: true, force: true });
    }
}

console.log('OK dépôt : pin normalisé stable, aucun ?v= dans les partials.');
console.log('test_index_fragments : tout est vert.');
