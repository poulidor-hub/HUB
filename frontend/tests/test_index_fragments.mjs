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
 *  - dépôt réel, état SANS fragment (page assemblée : tip poussé ou
 *    pré-extraction) : build doit reproduire index.html à l'octet près
 *    (identité), check doit sortir 0 (et balayer les partials à
 *    marqueurs) ;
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
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
 * badge navbar → « @ ») — point de référence : page 3.150.0 AVANT les
 * tranches « modales + panneaux admin » (git d436855, audit inline).
 * Procédure de mise à jour délibérée : voir en-tête.
 */
const SHA256_PAGE_NORMALISEE =
    '2d52a12bd20223a9c139d9082d8268765a358766068305426616a64e3b089c92';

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
    assert.equal(r.status, 0, 'check (sans fragment) doit sortir 0 — il balaye aussi les partials à marqueurs');
    console.log('OK dépôt : état sans marqueur — build = identité octet pour octet, check = 0');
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

console.log('OK dépôt : pin normalisé stable, aucun ?v= dans les partials.');
console.log('test_index_fragments : tout est vert.');
