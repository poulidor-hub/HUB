#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) de l'assembleur
 * scripts/build_index.py et du découpage de frontend/public/index.html en
 * fragments @hub:fragment / @hub:endfragment (décision mainteneur du
 * 23/12/2026 : une vue par tranche, première tranche = vue Audit).
 *
 * Couvert :
 *  - bac à sable (tmpdir) : cycle complet sur une mini-page — extract
 *    (contenu verbatim dans le partial, index.html collapsé aux deux lignes
 *    de marqueurs), build (page complète recomposée à l'octet près),
 *    idempotence d'extract, check = 0, erreurs (fragment non fermé,
 *    partial manquant) = 1 ;
 *  - dépôt réel, état SANS fragment (pré-extraction) : build doit reproduire
 *    index.html à l'octet près (identité) et check doit sortir 0 ;
 *  - dépôt réel, état AVEC fragments (post-extraction) : build(partials)
 *    doit reproduire à l'octet près la page d'avant extraction — preuve
 *    avant/après par sha256 épinglé (SHA256_AVANT_EXTRACTION ci-dessous) —,
 *    les marqueurs doivent être adjacents, la vue extraite ne doit plus
 *    être dans le squelette mais bien dans le partial et la page assemblée,
 *    et check doit sortir 0.
 *
 * Mise à jour du sha256 épinglé : à chaque NOUVELLE tranche d'extraction,
 * recalculez le hash de la page complète AVANT d'extraire le fragment :
 *   python3 scripts/build_index.py build | sha256sum
 * (build sur l'état d'avant extraction reproduit la page complète), puis
 * remplacez la constante. Tout écart ultérieur = le découpage a altéré la
 * page : refuser.
 *
 * Usage : node frontend/tests/test_index_fragments.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url)); // frontend/tests
const repoRoot = resolve(here, '..', '..');
const script = join(repoRoot, 'scripts', 'build_index.py');
const indexPath = join(repoRoot, 'frontend', 'public', 'index.html');
const partialsDir = join(repoRoot, 'frontend', 'partials');

/**
 * sha256 de frontend/public/index.html AVANT extraction de la vue Audit
 * (page complète — 5 278 lignes depuis que T5 a lié css/tokens.css,
 * 23/12/2026 — vue Audit inline dans l'état d'origine).
 * Preuve « avant/après » : après extraction, build(partials) doit le
 * reproduire à l'octet près. Procédure de mise à jour : voir en-tête.
 */
const SHA256_AVANT_EXTRACTION =
    '46ca595609386b226681c1ec1b946806317553b9d551109b794127bf741490b3';

const sha256 = buf => createHash('sha256').update(buf).digest('hex');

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

// ===== 2) Dépôt réel : état du découpage =====

const skeleton = readFileSync(indexPath, 'utf8');
const hasFragments = /@hub:fragment\s/.test(skeleton);

if (!hasFragments) {
    // État pré-extraction : l'assembleur doit être l'identité octet pour octet.
    let r = runPy(['--index', indexPath, 'build']);
    assert.equal(r.status, 0, 'build (sans fragment) doit réussir : ' + r.stderr);
    assert.equal(sha256(Buffer.from(r.stdout, 'utf8')), sha256(readFileSync(indexPath)),
        'build sans fragment doit reproduire index.html à l\'octet près (identité)');
    r = runPy(['--index', indexPath, 'check']);
    assert.equal(r.status, 0, 'check (sans fragment) doit sortir 0');
    console.log('OK dépôt : état pré-extraction — build = identité octet pour octet');
} else {
    // État post-extraction : build(partials) reproduit la page d'avant
    // extraction à l'octet près (preuve par sha256 avant/après).
    let r = runPy(['--index', indexPath, 'build']);
    assert.equal(r.status, 0, 'build (avec fragments) doit réussir : ' + r.stderr);
    const assembled = r.stdout;
    assert.equal(sha256(Buffer.from(assembled, 'utf8')), SHA256_AVANT_EXTRACTION,
        'la page assemblée doit reproduire à l\'octet près la page d\'avant extraction (sha256 épinglé)');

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
    assert.ok(assembled.includes(partial),
        'la page assemblée doit inclure partials/audit.html verbatim');

    // Cohérence squelette + partials.
    r = runPy(['--index', indexPath, 'check']);
    assert.equal(r.status, 0, 'check (avec fragments) doit sortir 0 : ' + r.stderr);
    console.log('OK dépôt : état post-extraction — sha256 avant/après identique, marqueurs adjacents, check = 0');
}

console.log('test_index_fragments : tout est vert.');
