#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) des tokens HUBCSS
 * vendorisés et des alias posés dans css/style.css (chantier T5 niveau A,
 * décision mainteneur du 23/12/2026 : alias avec repli littéral, rendu
 * inchangé par construction).
 *
 * Couvert :
 *  - css/tokens.css vendorisé : sha256 épinglé (copie verbatim de
 *    HUBCSS 0.3.9, commit 8d41e3a) et, quand le checkout HUBCSS voisin
 *    existe, identité octet pour octet avec sa source (cmp via fs) ;
 *  - les 6 alias de style.css pointent vers le bon token --hub-color-*
 *    avec le bon repli littéral (= valeur d'origine de la variable) ;
 *  - inversion de noms verrouillée : --primary-color (gris #495057)
 *    ↔ --hub-color-accent et --accent-color (bleu #0d6efd)
 *    ↔ --hub-color-primary ; la valeur du token dans tokens.css doit
 *    rester égale au repli littéral — tout écart (mise à jour HUBCSS,
 *    échange des deux tokens) fait échouer le test au lieu de changer
 *    le rendu du Hub en silence ;
 *  - --dark-bg et --success (0 usage) supprimées ; --text-secondary
 *    (variable fantôme) renommée : 0 occurrence restante côté CSS comme
 *    côté JS (lecture ECharts d'audit-charts.js) ;
 *  - index.html lie css/tokens.css (avec ?v=) AVANT css/style.css ;
 *  - style.css ne redéfinit aucun token --hub-color-* ; aucun
 *    data-theme posé par le Hub (le thème sombre des tokens ne doit pas
 *    s'activer, décision T5 : niveau A sans changement de rendu).
 *
 * Usage : node frontend/tests/test_css_tokens.mjs
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url)); // frontend/tests
const repoRoot = resolve(here, '..', '..');
const read = p => readFileSync(join(repoRoot, p), 'utf8');

const styleCss = read('frontend/public/css/style.css');
const tokensCss = read('frontend/public/css/tokens.css');
const indexHtml = read('frontend/public/index.html');
const auditChartsJs = read('frontend/public/js/modules/audit-charts.js');

const sha256 = s => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');

/**
 * sha256 de la copie vendorisée de css/tokens.css (HUBCSS 0.3.9, commit
 * 8d41e3a, fichier de 2 574 octets). Mise à jour : vendorisez la nouvelle
 * version (cp HUBCSS/dist/tokens.css frontend/public/css/tokens.css),
 * vérifiez les valeurs avec le mainteneur du design system (tout écart de
 * valeur change le rendu des alias), puis remplacez la constante.
 */
const SHA256_TOKENS_HUBCSS_039 =
    'c87a45833b395b369dc3e5ee7736dc2ec8031dd27b166b3d827282e58231cb9c';

// ===== 1) Le fichier vendorisé est bien la source HUBCSS =====

assert.equal(sha256(tokensCss), SHA256_TOKENS_HUBCSS_039,
    'css/tokens.css doit être la copie verbatim de HUBCSS 0.3.9 (sha256 épinglé)');

// Identité avec la source quand le checkout HUBCSS voisin est présent
// (HUB_base vit dans le méta-dépôt POULIDOR, le worktree agent aussi :
// on remonte les ancêtres pour trouver le frère HUBCSS/dist/tokens.css).
let hubcssSource = null;
for (let dir = repoRoot, i = 0; i < 8; i++, dir = dirname(dir)) {
    const candidate = join(dir, 'HUBCSS', 'dist', 'tokens.css');
    if (existsSync(candidate)) { hubcssSource = candidate; break; }
}
if (hubcssSource) {
    assert.equal(tokensCss, readFileSync(hubcssSource, 'utf8'),
        'css/tokens.css doit être identique octet pour octet à la source HUBCSS (cmp)');
    console.log('OK vendorisé : css/tokens.css ≡ source HUBCSS (cmp) — ' + hubcssSource);
} else {
    console.log('OK vendorisé : sha256 épinglé (checkout HUBCSS voisin absent, cmp sauté)');
}

// En-tête de licence SPDX MIT conservé (copie verbatim, compat AGPL/MIT).
assert.match(tokensCss, /^\/\* SPDX-License-Identifier: MIT \*\//,
    'l\'en-tête SPDX MIT doit être conservé dans la copie vendorisée');

// ===== 2) Valeurs des tokens (bloc :root clair de tokens.css) =====

// Valeur claire d'un token, telle que publiée par HUBCSS 0.3.9.
function tokenValue(name) {
    const m = tokensCss.match(new RegExp('^  ' + name + ': ([^;]+);', 'm'));
    assert.ok(m, 'token ' + name + ' introuvable dans le :root de css/tokens.css');
    return m[1].trim();
}

// ===== 3) Les 6 alias : bon token, bon repli, rendu inchangé =====

/**
 * Correspondance validée (analyse T5, §3/§5 — 8 variables identiques à un
 * token, moins --dark-bg et --success supprimées car sans usage).
 * ⚠️ L'inversion des noms est VOLONTAIRE : --primary-color est le gris
 * Bootstrap et correspond à --hub-color-accent ; --accent-color est le
 * bleu et correspond à --hub-color-primary.
 */
const ALIAS = {
    '--primary-color': ['--hub-color-accent', '#495057'],
    '--accent-color': ['--hub-color-primary', '#0d6efd'],
    '--card-bg': ['--hub-color-surface', '#ffffff'],
    '--text-muted': ['--hub-color-muted', '#6c757d'],
    '--border-color': ['--hub-color-border', '#dee2e6'],
    '--error': ['--hub-color-danger', '#dc3545'],
};

for (const [hubVar, [token, literal]] of Object.entries(ALIAS)) {
    const m = styleCss.match(new RegExp('^    ' + hubVar + ':\\s*var\\(([^,]+),\\s*([^)]+)\\);', 'm'));
    assert.ok(m, `l'alias ${hubVar} doit exister dans style.css sous la forme var(--hub-color-…, repli)`);
    assert.equal(m[1].trim(), token,
        `${hubVar} doit pointer vers ${token} (inversion de noms : ne pas « corriger »)`);
    assert.equal(m[2].trim(), literal,
        `le repli littéral de ${hubVar} doit rester la valeur d'origine ${literal}`);
    // Rendu inchangé par construction : le token vaut exactement le repli.
    assert.equal(tokenValue(token), literal,
        `le token ${token} doit valoir ${literal} dans tokens.css (sinon le rendu du Hub change)`);
}
assert.equal((styleCss.match(/var\(--hub-color-/g) || []).length, 6,
    'style.css doit porter exactement les 6 alias (aucun autre var(--hub-color-*)');
console.log('OK alias : 6 alias posés, replis = valeurs d\'origine, tokens = replis (rendu inchangé)');

// Inversion de noms verrouillée en plus des valeurs : le gris ne doit
// JAMAIS rencontrer le token bleu (et réciproquement) — un rapprochement
// par nom échangerait gris et bleu sur 13 usages.
assert.equal(tokenValue('--hub-color-accent'), '#495057',
    '--hub-color-accent doit rester le gris #495057 (inversion de noms)');
assert.equal(tokenValue('--hub-color-primary'), '#0d6efd',
    '--hub-color-primary doit rester le bleu #0d6efd (inversion de noms)');
console.log('OK inversion : --primary-color (gris) ↔ --hub-color-accent, --accent-color (bleu) ↔ --hub-color-primary');

// ===== 4) Suppressions et renommage =====

assert.ok(!/^    --dark-bg:/m.test(styleCss), '--dark-bg (0 usage) doit être supprimée de style.css');
assert.ok(!/var\(--dark-bg[),]/.test(styleCss), 'aucun usage résiduel de --dark-bg attendu');
assert.ok(!/^    --success:/m.test(styleCss), '--success (0 usage) doit être supprimée de style.css');
assert.ok(!/var\(--success[),]/.test(styleCss), 'aucun usage résiduel de --success attendu');

assert.ok(!styleCss.includes('--text-secondary'),
    '--text-secondary (variable fantôme) doit avoir disparu de style.css (renommée --text-muted)');
assert.ok(!auditChartsJs.includes('--text-secondary'),
    'audit-charts.js ne doit plus lire --text-secondary');
assert.ok(auditChartsJs.includes("getPropertyValue('--text-muted'"),
    'audit-charts.js doit lire --text-muted (couleur des libellés des graphiques d\'audit)');
console.log('OK nettoyage : --dark-bg/--success supprimées (0 usage), --text-secondary renommée en CSS et JS');

// ===== 5) Câblage de la feuille dans index.html =====

const tokensLink = indexHtml.match(/<link href="css\/tokens\.css\?v=\d+\.\d+\.\d+" rel="stylesheet">/);
const styleLink = indexHtml.match(/<link href="css\/style\.css\?v=\d+\.\d+\.\d+" rel="stylesheet">/);
assert.ok(tokensLink, 'index.html doit lier css/tokens.css avec le cache-busting ?v=');
assert.ok(styleLink, 'index.html doit lier css/style.css avec le cache-busting ?v=');
assert.ok(indexHtml.indexOf(tokensLink[0]) < indexHtml.indexOf(styleLink[0]),
    'css/tokens.css doit être liée AVANT css/style.css (les alias consomment les tokens)');
console.log('OK câblage : tokens.css liée avant style.css, avec ?v=');

// ===== 6) Garde-fous T5 : pas de redéfinition, pas de thème sombre =====

assert.ok(!/^\s*--hub-color-[a-z0-9-]+\s*:/m.test(styleCss),
    'style.css ne doit redéfinir aucun token --hub-color-* (source unique : css/tokens.css)');
assert.ok(!/data-theme/.test(indexHtml) && !/data-theme/.test(styleCss),
    'le Hub ne doit pas poser data-theme (le niveau A ne doit pas activer le thème sombre des tokens)');
console.log('OK garde-fous : aucun token redéfini, aucun data-theme posé');

console.log('test_css_tokens : tout est vert.');
