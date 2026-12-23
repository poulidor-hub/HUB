#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Test autonome (Node >= 18, aucune dépendance) des tokens HUBCSS
 * vendorisés et des alias posés dans css/style.css (chantier T5 : niveau A
 * puis niveau B — les variables Hub adoptent les valeurs des tokens,
 * écran par écran selon la carte de migration).
 *
 * Couvert :
 *  - css/tokens.css vendorisé : sha256 épinglé (copie verbatim de
 *    HUBCSS 0.5.0 — les strong 0.4.0 + les teintes purple,
 *    purple-soft et muted-light 0.5.0) et, quand le checkout HUBCSS
 *    voisin expose un dist/tokens.css à jour, identité octet pour octet
 *    avec sa source (cmp via fs) ;
 *  - les alias de style.css pointent vers le bon token --hub-color-*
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
 *  - le point JS du centre de mises à jour (UC_DOT_COLOR, pastille
 *    navbar) lit --hub-color-warning-strong avec le repli orange
 *    d'origine (niveau B lot 3) ;
 *  - les deux exclusions sélectives AA (fix round 1) : --hub-alert-bg et
 *    le fond du badge VPN all-on restent en littéral, couples fg×bg
 *    verrouillés >= 4,5:1 par calcul WCAG dans le test ;
 *  - les 3 couples préexistants sous l'AA (carte §3.1, review R2 Mineur 3)
 *    corrigés par token existant — .hub-status-badge et
 *    .vpn-user-last-seen -> accent, .vpn-user-avatar (texte normal)
 *    -> primary-strong — token ET ratio exact (±0,01) verrouillés ;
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
 * sha256 de la copie vendorisée de css/tokens.css (HUBCSS 0.5.0, merge
 * 993ca09 — 0.4.0 + les 6 déclarations purple/purple-soft/muted-light :
 * 3 claires + 3 surcharges sombres, aucune valeur de token existant
 * modifiée ; 3 012 octets). Mise à jour : vendorisez la nouvelle
 * version (cp HUBCSS/dist/tokens.css frontend/public/css/tokens.css —
 * build `npm run build` dans un clone scratch, JAMAIS dans le checkout
 * principal), vérifiez les valeurs avec le mainteneur du design system
 * (tout écart de valeur change le rendu des alias), puis remplacez la
 * constante.
 */
const SHA256_TOKENS_HUBCSS =
    'aa7dccb28dad217bc41871607895e37f6ccce3b3f6d64738b4bd3cfd2977f2bf';

// ===== 1) Le fichier vendorisé est bien la source HUBCSS =====

assert.equal(sha256(tokensCss), SHA256_TOKENS_HUBCSS,
    'css/tokens.css doit être la copie verbatim de HUBCSS 0.5.0 (sha256 épinglé)');

// Identité avec la source quand le checkout HUBCSS voisin est présent ET à
// jour (dist/ est un produit de build non suivi : s'il est resté à une
// version antérieure, on saute le cmp au lieu de faire échouer le test à
// tort — le sha256 épinglé reste la preuve).
let hubcssSource = null;
for (let dir = repoRoot, i = 0; i < 8; i++, dir = dirname(dir)) {
    const candidate = join(dir, 'HUBCSS', 'dist', 'tokens.css');
    if (existsSync(candidate)) { hubcssSource = candidate; break; }
}
if (hubcssSource && sha256(readFileSync(hubcssSource, 'utf8')) === SHA256_TOKENS_HUBCSS) {
    assert.equal(tokensCss, readFileSync(hubcssSource, 'utf8'),
        'css/tokens.css doit être identique octet pour octet à la source HUBCSS (cmp)');
    console.log('OK vendorisé : css/tokens.css ≡ source HUBCSS 0.5.0 (cmp) — ' + hubcssSource);
} else if (hubcssSource) {
    console.log('OK vendorisé : sha256 épinglé (cmp sauté : dist/ voisin pas encore régénéré en 0.5.0)');
} else {
    console.log('OK vendorisé : sha256 épinglé (checkout HUBCSS voisin absent, cmp sauté)');
}

// En-tête de licence SPDX MIT conservé (copie verbatim, compat AGPL/MIT).
assert.match(tokensCss, /^\/\* SPDX-License-Identifier: MIT \*\//,
    'l\'en-tête SPDX MIT doit être conservé dans la copie vendorisée');

// ===== 2) Valeurs des tokens (bloc :root clair de tokens.css) =====

// Valeur claire d'un token, telle que publiée par HUBCSS 0.4.0.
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

/**
 * T5 niveau B — variables adoptées (carte de migration §2, lot par lot,
 * ordre §4) : le token DIFFÈRE du repli par construction (c'est l'objet
 * du niveau B, l'adoption des valeurs) ; le repli reste la valeur
 * d'origine de la variable, pour un rendu sûr si tokens.css manque.
 */
const ALIAS_NIVEAU_B = {
    // lot 1 — vue Applications (5 pts, ΔE00 ≤ 2,4)
    '--hub-muted-fg': ['--hub-color-muted', '#666f77'],
    '--hub-head-bg': ['--hub-color-page', '#f8f9fb'],
    '--hub-muted-bg': ['--hub-color-surface-muted', '#eef0f3'],
    // lot 2 — administration / cockpit Hub (35 pts) : fonds et filets,
    // accent (AA gagné 4,06 -> 4,50:1 sur blanc), *-fg sur les strong 0.4.0
    // (warn 4,48 -> 5,47:1 sur blanc ; badge warn 4,05 -> 5,19:1 et
    // badge ok 4,59 -> 5,69:1 — couples avant → après, fonds adoptés ;
    // err identique, 5,30:1 maintenu)
    '--hub-row-border': ['--hub-color-border', '#eef0f3'],
    '--hub-ok-bg': ['--hub-color-success-soft', '#e7f5ee'],
    '--hub-warn-bg': ['--hub-color-warning-soft', '#fdf2e2'],
    // --hub-alert-bg : NON adoptée (exclusion sélective AA, fix round 1 —
    // voir EXCLUSIONS_AA plus bas).
    '--hub-accent': ['--hub-color-primary', '#3b82c4'],
    '--hub-ok-fg': ['--hub-color-success-strong', '#1a7d4a'],
    '--hub-warn-fg': ['--hub-color-warning-strong', '#a8690a'],
    '--hub-err-fg': ['--hub-color-danger-strong', '#b02a37'],
    // lot 4 — serveur VPN (56 pts ; les 6 manquants — purple, purple-bg
    // et gray-light ×4 — sont aliasés sur les tokens 0.5.0, voir
    // ALIAS_TOKENS_050 plus bas) : 12 variables ;
    // changement de palette assumé (bleu ΔE00 4,4, fonds 0,6–7,9, vert
    // 11,1, « en ligne » 30,4). vpn-green -> success (option carte §2.1 ;
    // la variante vive n'a pas de strong dédié en 0.4.0) : sur green-bg
    // adopté 2,91 -> 4,00:1, texte .rx sur blanc 3,30 -> 4,53:1.
    // vpn-online -> success-strong : pastille 2,18 -> 6,12:1.
    '--vpn-blue': ['--hub-color-primary', '#2563eb'],
    '--vpn-blue-bg': ['--hub-color-primary-soft', '#dbeafe'],
    '--vpn-border': ['--hub-color-border', '#e2e8f0'],
    '--vpn-gray': ['--hub-color-muted', '#6b7280'],
    '--vpn-gray-bg': ['--hub-color-surface-muted', '#f1f5f9'],
    '--vpn-surface': ['--hub-color-page', '#f8fafc'],
    '--vpn-offline': ['--hub-color-border', '#d1d5db'],
    '--vpn-amber': ['--hub-color-warning-strong', '#d97706'],
    '--vpn-amber-bg': ['--hub-color-warning-soft', '#fef3c7'],
    '--vpn-green': ['--hub-color-success', '#16a34a'],
    '--vpn-green-bg': ['--hub-color-success-soft', '#dcfce7'],
    '--vpn-online': ['--hub-color-success-strong', '#22c55e'],
};

// lot 4/5 — les 3 variables restées en littéral au niveau B (ruling de
// l'époque : les tokens violets et la nuance grise claire n'existaient
// pas en 0.4.0) adoptent enfin leurs teintes avec HUBCSS 0.5.0 — voir
// ALIAS_TOKENS_050 plus bas.

// ===== 3 quater) Exclusions sélectives AA — fix round 1 =====

// Deux couples fg×bg absents de la table §2 de la carte passaient sous
// l'AA texte (4,5:1) par effet de l'adoption (relecture R2, constats
// Important 1 et 2 ; ruling : non-adoption sélective). Le verrou calcule
// le contraste réel des couples — toute future adoption qui les refait
// passer sous 4,5:1 fera échouer le test.

// Contraste WCAG 2.x (luminance relative), sans dépendance.
const srgbLin = c => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const wcagLum = hex => {
    const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
    return 0.2126 * srgbLin(r) + 0.7152 * srgbLin(g) + 0.0722 * srgbLin(b);
};
const wcagContrast = (fg, bg) => {
    const [l1, l2] = [wcagLum(fg), wcagLum(bg)].sort((x, y) => y - x);
    return (l1 + 0.05) / (l2 + 0.05);
};

// Valeur résolue d'une variable Hub : le token si alias, sinon le littéral.
function resolvedValue(hubVar) {
    const m = styleCss.match(new RegExp('^    ' + hubVar + ':\\s*([^;]+);', 'm'));
    assert.ok(m, 'variable ' + hubVar + ' introuvable dans style.css');
    const def = m[1].trim();
    const alias = def.match(/^var\((--[a-z0-9-]+),\s*([^)]+)\)$/);
    return alias ? tokenValue(alias[1]) : def;
}

// I1 — panneau d'alertes cockpit (.cockpit-alert.muted) : l'adoption de
// --hub-alert-bg (#fffdf7 -> #fff9e6) couplée au muted-fg adopté (#6c757d)
// donnait 4,45:1. La variable n'a qu'un usage : retour au littéral.
const alertBgDef = resolvedValue('--hub-alert-bg');
assert.equal(alertBgDef, '#fffdf7',
    '--hub-alert-bg doit rester au littéral #fffdf7 (exclusion AA I1 : couple muted 4,45:1 si adoptée)');
const mutedAlertRatio = wcagContrast(resolvedValue('--hub-muted-fg'), alertBgDef);
assert.ok(mutedAlertRatio >= 4.5,
    `.cockpit-alert.muted doit tenir l'AA texte (>= 4,5:1) — calculé : ${mutedAlertRatio.toFixed(2)}:1`);
assert.ok(Math.abs(mutedAlertRatio - 4.61) < 0.01,
    `ratio attendu 4,61:1 pour #6c757d/#fffdf7 — calculé : ${mutedAlertRatio.toFixed(2)}:1`);

// I2 — badge VPN « all-on » : le fg en dur #15803d (chantier hex §3.1,
// hors T5) sur le green-bg adopté (#e6f4ed) donnait 4,43:1. Le fond du
// badge revient au littéral d'origine ; l'alias global reste posé
// (autre usage conforme : KPI connected, icône 4,00:1).
const badgeAllOn = styleCss.match(/^#vpnPanel \.vpn-user-badge\.all-on\s*\{([^}]*)\}\s*$/m);
assert.ok(badgeAllOn, 'la règle .vpn-user-badge.all-on doit exister dans style.css');
assert.ok(!badgeAllOn[1].includes('var(--vpn-green-bg)'),
    'le badge all-on ne doit plus consommer --vpn-green-bg (exclusion AA I2 : couple 4,43:1 si adopté)');
assert.ok(badgeAllOn[1].includes('background:#dcfce7') && badgeAllOn[1].includes('border-color:#dcfce7'),
    'fond et liseré du badge all-on = littéral d\'origine #dcfce7');
const badgeAllOnRatio = wcagContrast('#15803d', '#dcfce7');
assert.ok(badgeAllOnRatio >= 4.5,
    `badge all-on (#15803d) doit tenir l'AA texte (>= 4,5:1) — calculé : ${badgeAllOnRatio.toFixed(2)}:1`);
assert.ok(Math.abs(badgeAllOnRatio - 4.57) < 0.01,
    `ratio attendu 4,57:1 pour #15803d/#dcfce7 — calculé : ${badgeAllOnRatio.toFixed(2)}:1`);
console.log('OK exclusions AA : .cockpit-alert.muted 4,61:1, badge all-on 4,57:1 (>= 4,5, verrou calculé)');

// ===== 3 sexies) Chantier AA §3.1 — les 3 couples préexistants sous l'AA =====

// Relecture R2 (constat Mineur 3) : trois couples de texte étaient
// PRÉEXISTANTS sous l'AA texte 4,5:1 après l'adoption niveau B (dégradés,
// non disclosés) — consignés au chantier hex/couples (carte §3.1), corrigés
// ici par token existant (aucune valeur de token changée, aucun nouveau
// token). Chaque règle est verrouillée deux fois : le token attendu dans
// style.css ET le ratio calculé exact (±0,01) — toute retouche future qui
// repasse sous 4,5:1 (ou change le couple) fait échouer le test.

// Les 3 usages directs de tokens posés par ces corrections (hors alias) —
// comptés par le verrou « style.css ne porte que les alias répertoriés ».
const AA_DIRECT_USAGES = [
    '.hub-status-badge',      // color: var(--hub-color-accent)
    '.vpn-user-avatar',       // color: var(--hub-color-primary-strong)
    '.vpn-user-last-seen',    // color: var(--hub-color-accent)
];

// A — badge de statut neutre (.hub-status-badge base, .68rem/600 = texte
// normal) : muted (#6c757d) sur le fond muted adopté (#f1f3f5) = 4,22:1.
// Correction : fg -> token accent (#495057) = 7,35:1.
const badgeBase = styleCss.match(/^\.hub-status-badge \{([^}]*)\}/m);
assert.ok(badgeBase, 'la règle .hub-status-badge (base) doit exister dans style.css');
assert.ok(badgeBase[1].includes('color: var(--hub-color-accent)'),
    '.hub-status-badge : le fg doit lire le token --hub-color-accent (correction AA §3.1)');
const badgeBaseRatio = wcagContrast(tokenValue('--hub-color-accent'), resolvedValue('--hub-muted-bg'));
assert.ok(badgeBaseRatio >= 4.5,
    `.hub-status-badge doit tenir l'AA texte (>= 4,5:1) — calculé : ${badgeBaseRatio.toFixed(2)}:1`);
assert.ok(Math.abs(badgeBaseRatio - 7.35) < 0.01,
    `ratio attendu 7,35:1 pour #495057/#f1f3f5 — calculé : ${badgeBaseRatio.toFixed(2)}:1`);

// B — initiales d'avatar VPN (.vpn-user-avatar) : .82rem/700 = 13,1 px
// gras, SOUS le seuil « texte large » (18,66 px gras) — la nature du
// couple est donc TEXTE NORMAL, seuil 4,5:1 (le verrou d'assertion
// font-size maintient ce raisonnement attaché à la réalité de la règle).
// vpn-blue adopté (#0d6efd) sur blue-bg adopté (#e6f0fd) = 3,91:1.
// Correction : fg -> token primary-strong (#0a58ca) = 5,59:1.
const avatarRule = styleCss.match(/^#vpnPanel \.vpn-user-avatar \{([^}]*)\}/m);
assert.ok(avatarRule, 'la règle .vpn-user-avatar doit exister dans style.css');
assert.ok(avatarRule[1].includes('font-size:.82rem'),
    '.vpn-user-avatar : la nature « texte normal » (.82rem < 18,66 px gras) doit rester vraie (seuil 4,5:1)');
assert.ok(avatarRule[1].includes('color:var(--hub-color-primary-strong)'),
    '.vpn-user-avatar : le fg doit lire le token --hub-color-primary-strong (correction AA §3.1)');
const avatarRatio = wcagContrast(tokenValue('--hub-color-primary-strong'), resolvedValue('--vpn-blue-bg'));
assert.ok(avatarRatio >= 4.5,
    `.vpn-user-avatar doit tenir l'AA texte normal (>= 4,5:1) — calculé : ${avatarRatio.toFixed(2)}:1`);
assert.ok(Math.abs(avatarRatio - 5.59) < 0.01,
    `ratio attendu 5,59:1 pour #0a58ca/#e6f0fd — calculé : ${avatarRatio.toFixed(2)}:1`);

// C — « vu » des cartes utilisateur VPN (.vpn-user-last-seen, .72rem =
// texte normal) sur l'en-tête de carte (vpn-gray-bg adopté, #f1f3f5) :
// vpn-gray adopté (#6c757d) = 4,22:1. Correction : fg -> token accent
// (#495057) = 7,35:1.
const lastSeenRule = styleCss.match(/^#vpnPanel \.vpn-user-last-seen \{([^}]*)\}/m);
assert.ok(lastSeenRule, 'la règle .vpn-user-last-seen doit exister dans style.css');
assert.ok(lastSeenRule[1].includes('color:var(--hub-color-accent)'),
    '.vpn-user-last-seen : le fg doit lire le token --hub-color-accent (correction AA §3.1)');
const lastSeenRatio = wcagContrast(tokenValue('--hub-color-accent'), resolvedValue('--vpn-gray-bg'));
assert.ok(lastSeenRatio >= 4.5,
    `.vpn-user-last-seen doit tenir l'AA texte (>= 4,5:1) — calculé : ${lastSeenRatio.toFixed(2)}:1`);
assert.ok(Math.abs(lastSeenRatio - 7.35) < 0.01,
    `ratio attendu 7,35:1 pour #495057/#f1f3f5 — calculé : ${lastSeenRatio.toFixed(2)}:1`);
console.log(`OK AA §3.1 : .hub-status-badge 4,22 -> ${badgeBaseRatio.toFixed(2)}:1, ` +
    `.vpn-user-avatar (texte normal .82rem/700) 3,91 -> ${avatarRatio.toFixed(2)}:1, ` +
    `.vpn-user-last-seen 4,22 -> ${lastSeenRatio.toFixed(2)}:1 (tokens, >= 4,5, verrous calculés)`);

// ===== 3 ter) lot 5 — vue Apps GitHub (6 pts, sauf violet) =====

// L'écran ne définit aucune variable : ses 6 points consomment les
// variables partagées. Les 4 non violets (integrated/archived) suivent
// les alias du lot 4 ; la tuile violette (available) se résout depuis
// les tokens 0.5.0 (purple/purple-soft = littéraux d'origine, rendu
// inchangé — voir ALIAS_TOKENS_050 plus bas).
const GH_TILES = [
    '.gh-icon-tile-available { background: var(--vpn-purple-bg); color: var(--vpn-purple); }',
    '.gh-icon-tile-integrated { background: var(--vpn-blue-bg); color: var(--vpn-blue); }',
    '.gh-icon-tile-archived { background: var(--vpn-gray-bg); color: var(--vpn-gray); }',
];
for (const tile of GH_TILES) {
    assert.ok(styleCss.includes(tile),
        `la tuile GitHub doit consommer les variables partagées — règle attendue : ${tile}`);
}
console.log('OK lot 5 : tuiles GitHub sur variables partagées — violette résolue via tokens 0.5.0');

/**
 * Vérifie un alias sous la forme `--var: var(--hub-token, repli);`.
 * Pour le niveau A, le token doit encore valoir exactement le repli
 * (rendu inchangé par construction) ; pour le niveau B, non.
 */
function assertAlias(hubVar, token, literal, renduInchange) {
    const m = styleCss.match(new RegExp('^    ' + hubVar + ':\\s*var\\(([^,]+),\\s*([^)]+)\\);', 'm'));
    assert.ok(m, `l'alias ${hubVar} doit exister dans style.css sous la forme var(--hub-color-…, repli)`);
    assert.equal(m[1].trim(), token,
        `${hubVar} doit pointer vers ${token} (correspondance T5 verrouillée ; inversion --primary/--accent : ne pas « corriger »)`);
    assert.equal(m[2].trim(), literal,
        `le repli littéral de ${hubVar} doit rester la valeur d'origine ${literal}`);
    if (renduInchange) {
        assert.equal(tokenValue(token), literal,
            `le token ${token} doit valoir ${literal} dans tokens.css (sinon le rendu du Hub change)`);
    }
}

for (const [hubVar, [token, literal]] of Object.entries(ALIAS)) {
    assertAlias(hubVar, token, literal, true);
}
for (const [hubVar, [token, literal]] of Object.entries(ALIAS_NIVEAU_B)) {
    assertAlias(hubVar, token, literal, false);
}

// ===== 3 quinquies) T5 suite — tokens 0.5.0 : les 3 dernières variables
// ===== sans token adoptent enfin leurs teintes (carte §2.2, lots 4-5)

// HUBCSS 0.5.0 (merge 993ca09) crée --hub-color-purple,
// --hub-color-purple-soft et --hub-color-muted-light avec des valeurs
// ÉGALES aux littéraux restés en place au niveau B : rendu inchangé à
// l'adoption (verrou token = repli, comme le niveau A). Les usages des
// écrans VPN et Apps GitHub consomment ces variables : aucun hex des
// zones VPN/GitHub ne double les valeurs (le seul 9ca3af « en dur »
// #9aa3af du lot VPN est une nuance distincte ; data-URI SVG mis à part,
// var() n'y est pas possible).
const ALIAS_TOKENS_050 = {
    '--vpn-purple': ['--hub-color-purple', '#9333ea'],
    '--vpn-purple-bg': ['--hub-color-purple-soft', '#f3e8ff'],
    '--vpn-gray-light': ['--hub-color-muted-light', '#9ca3af'],
};
for (const [hubVar, [token, literal]] of Object.entries(ALIAS_TOKENS_050)) {
    assertAlias(hubVar, token, literal, true);
    assert.equal(resolvedValue(hubVar), literal,
        `${hubVar} doit se résoudre à ${literal} (token 0.5.0 = littéral d'origine)`);
}
console.log('OK 0.5.0 : --vpn-purple/--vpn-purple-bg/--vpn-gray-light aliasées sur purple/purple-soft/muted-light, valeur résolue = littéral');

assert.equal((styleCss.match(/var\(--hub-color-/g) || []).length,
    Object.keys(ALIAS).length + Object.keys(ALIAS_NIVEAU_B).length
        + Object.keys(ALIAS_TOKENS_050).length + AA_DIRECT_USAGES.length,
    'style.css ne doit porter que les alias répertoriés et les 3 usages directs AA §3.1 (aucun autre var(--hub-color-*)');
console.log(`OK alias : ${Object.keys(ALIAS).length} alias niveau A (rendu inchangé) + ` +
    `${Object.keys(ALIAS_NIVEAU_B).length} adoptés niveau B + ` +
    `${Object.keys(ALIAS_TOKENS_050).length} sur tokens 0.5.0, replis = valeurs d'origine`);

// Inversion de noms verrouillée en plus des valeurs : le gris ne doit
// JAMAIS rencontrer le token bleu (et réciproquement) — un rapprochement
// par nom échangerait gris et bleu sur 13 usages.
assert.equal(tokenValue('--hub-color-accent'), '#495057',
    '--hub-color-accent doit rester le gris #495057 (inversion de noms)');
assert.equal(tokenValue('--hub-color-primary'), '#0d6efd',
    '--hub-color-primary doit rester le bleu #0d6efd (inversion de noms)');
console.log('OK inversion : --primary-color (gris) ↔ --hub-color-accent, --accent-color (bleu) ↔ --hub-color-primary');

// ===== 3 bis) Tokens « strong » 0.4.0 : les 3 bloqueurs WCAG levés =====

// Le niveau B adopte les *-fg des couples warn/ok/err seulement parce que
// ces variantes sombres existent (0.4.0) : sur blanc et sur les fonds
// « soft » adoptés, elles tiennent l'AA (≥ 4,5:1). Valeurs verrouillées :
// tout changement HUBCSS doit repasser par le mainteneur du design system
// (elles portent les ratios documentés de la carte de migration T5).
assert.equal(tokenValue('--hub-color-warning-strong'), '#8f6000',
    '--hub-color-warning-strong doit rester #8f6000 (AA : 5,47:1 sur blanc, ≥ 4,9:1 sur fonds soft)');
assert.equal(tokenValue('--hub-color-success-strong'), '#146c43',
    '--hub-color-success-strong doit rester #146c43 (AA tenu sur success-soft)');
assert.equal(tokenValue('--hub-color-danger-strong'), '#b02a37',
    '--hub-color-danger-strong doit rester #b02a37 (= valeur historique de --hub-err-fg)');
console.log('OK strong : warning-strong #8f6000, success-strong #146c43, danger-strong #b02a37');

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

// ===== 4 bis) Point JS — centre de mises à jour (lot 3) =====

// La constante UC_DOT_COLOR porte la couleur du point de notification
// navbar : l'ancien var(--vpn-amber) rendait 3,19:1 sur blanc (bloqueur
// WCAG de la carte) ; le niveau B lot 3 la fait passer au token
// warning-strong (5,47:1 sur blanc). Le repli #d97706 reste l'orange
// d'origine si tokens.css manque. Les 11 points CSS de l'écran sont
// couverts par les variables partagées déjà aliasées (lots 1-2).
const updatesCenterJs = read('frontend/public/js/modules/updates-center.js');
const ucDot = updatesCenterJs.match(/const UC_DOT_COLOR = 'var\(([^,]+),\s*([^)]+)\)';/);
assert.ok(ucDot, 'updates-center.js doit déclarer UC_DOT_COLOR = var(--hub-color-warning-strong, repli)');
assert.equal(ucDot[1].trim(), '--hub-color-warning-strong',
    'UC_DOT_COLOR doit lire le token --hub-color-warning-strong (point navbar, AA sur blanc)');
assert.equal(tokenValue('--hub-color-warning-strong'), '#8f6000',
    '--hub-color-warning-strong doit valoir #8f6000 dans tokens.css');
assert.equal(ucDot[2].trim(), '#d97706',
    'le repli de UC_DOT_COLOR doit rester l\'orange d\'origine #d97706');
assert.ok(!updatesCenterJs.includes('var(--vpn-amber'),
    'updates-center.js ne doit plus consommer var(--vpn-amber (couvert par le token strong)');
console.log('OK point JS : UC_DOT_COLOR -> --hub-color-warning-strong, repli #d97706 conservé');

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
