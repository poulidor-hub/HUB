// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

/**
 * Hub Application - Shared frontend helpers
 */

/**
 * Parse une date ISO renvoyee par l'API (stockee en UTC sans suffixe Z).
 * Si la chaine n'a pas d'indicateur de timezone, on ajoute 'Z' pour que
 * le navigateur l'interprete correctement comme UTC avant conversion locale.
 */
function parseUTCDate(isoString) {
    if (!isoString) return null;
    if (typeof isoString === 'string' && !isoString.endsWith('Z') && !isoString.includes('+') && !/[-]\d{2}:\d{2}$/.test(isoString)) {
        return new Date(isoString + 'Z');
    }
    return new Date(isoString);
}

/**
 * Valide qu'une URL de callback est sure (meme origine ou app connue).
 * Bloque les redirections vers des domaines externes.
 */
function isValidCallbackUrl(url) {
    try {
        const parsed = new URL(url, window.location.origin);
        if (parsed.origin === window.location.origin) {
            return true;
        }

        const hostname = parsed.hostname;
        if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') {
            return true;
        }

        const parts = hostname.split('.');
        if (parts.length === 4 && parts.every(p => !isNaN(p))) {
            const first = parseInt(parts[0]);
            const second = parseInt(parts[1]);
            if (first === 10) return true;
            if (first === 172 && second >= 16 && second <= 31) return true;
            if (first === 192 && second === 168) return true;
        }

        if (!hostname.includes('.') || hostname.endsWith('.local') || hostname.endsWith('.lan')) {
            return true;
        }

        console.warn('SSO callback bloque - origine non autorisee:', parsed.origin);
        return false;
    } catch (e) {
        console.warn('SSO callback invalide:', url, e);
        return false;
    }
}

function normalizeUserProfileIds(profileIds) {
    return [...new Set(
        (profileIds || [])
            .map(profileId => parseInt(profileId, 10))
            .filter(profileId => Number.isInteger(profileId))
    )].sort((leftId, rightId) => leftId - rightId);
}

function escapeHtml(text) {
    if (!text) return '';
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

/**
 * Échappement pour CONTEXTES D'ATTRIBUT HTML (value="…", title="…", href="…",
 * data-arg1="…") : escapeHtml ne neutralise ni les guillemets ni l'apostrophe,
 * or les usernames/slug libres peuvent contenir `" onpointerover=… ` → XSS
 * stockée par attribut. À utiliser partout où la valeur est placée ENTRE
 * guillemets doubles d'un attribut ; escapeHtml reste pour le contenu texte.
 */
function escapeAttr(text) {
    if (text === null || text === undefined) return '';
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatAppVersionLabel(version) {
    if (version === null || version === undefined) return '';
    const raw = String(version).trim();
    if (!raw) return '';

    const normalized = raw.replace(/^[vV]\s*/, '');
    return normalized ? `v${normalized}` : '';
}

/**
 * Formate une date ISO en format lisible.
 */
function formatDate(isoDate) {
    if (!isoDate) return '-';
    const date = parseUTCDate(isoDate);
    return date.toLocaleDateString('fr-FR', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
    });
}

function normalizeProfileAppSearchText(value) {
    return String(value || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
}

/**
 * Formate une duree en secondes en chaine courte (ex: "1m 23s", "45s", "2h 5m").
 */
function formatBackupDuration(seconds) {
    if (seconds === null || seconds === undefined || isNaN(seconds)) return '-';
    const total = Math.max(0, Math.floor(Number(seconds)));
    if (total < 60) return `${total}s`;
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return s > 0 ? `${h}h ${m}m ${s}s` : `${h}h ${m}m`;
    return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

/**
 * Formate une taille de fichier.
 */
function formatFileSize(bytes) {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

/**
 * Parse un CSV cote client pour extraire les mots de passe.
 */
function parseCsvLocally(text) {
    const lines = text.split(/\r?\n/);
    if (lines.length < 2) return [];

    const sep = lines[0].includes(';') ? ';' : ',';

    const results = [];
    for (let i = 1; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line || line.startsWith('#')) continue;

        const parts = line.split(sep);
        results.push({
            username: (parts[0] || '').trim(),
            password: (parts[1] || '').trim(),
            profile: (parts[2] || '').trim()
        });
    }
    return results;
}

// =============================================================================
// ===== GLOBALES POUR LA DÉLÉGATION data-action =====
// =============================================================================

/**
 * data-action="noop" — bloque la propagation vers le data-action du parent
 * (closest() s'arrête ici) sans autre effet.
 * Remplace les anciens handlers stopPropagation inline.
 */
function noop() {}

/**
 * data-action="closeWindow" — ferme l'onglet/fenêtre courant (ouvert par script)
 */
function closeWindow() {
    window.close();
}

/**
 * copyToClipboard — fonction canonique UNIQUE (vague 1, 23/12/2026).
 *
 * Historique : définie deux fois avec des signatures différentes —
 * admin-service-accounts.js signature (elementId), admin-docker-scanner.js
 * signature (text) — la dernière chargée écrasait la première : la modale
 * des identifiants service account (index.html, data-args="saClientId" /
 * "saClientSecret") copiait la chaîne littérale « saClientId » au lieu de
 * la valeur du champ.
 *
 * Signature canonique (target) acceptant les deux usages historiques :
 *  - id d'un champ de formulaire présent dans le DOM (input/textarea) →
 *    copie de sa VALEUR (modale credentials service account) ;
 *  - texte direct → copie tel quel (scanner docker, data-arg1 brut pouvant
 *    contenir retours à la ligne et caractères spéciaux).
 *
 * Ambiguïté tranchée : une chaîne qui désigne un champ existant copie la
 * valeur de ce champ ; sinon elle est traitée comme texte direct.
 * Clipboard API asynchrone avec repli execCommand (contextes non sécurisés,
 * permission refusée — comportement de l'ancienne version scanner conservé).
 * showToast (toasts-modals.js) est résolu au moment de l'appel.
 */
async function copyToClipboard(target) {
    const field = (typeof target === 'string')
        ? document.getElementById(target)
        : null;
    const isField = !!(field && typeof HTMLInputElement !== 'undefined'
        && (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement));
    const text = isField ? String(field.value ?? '') : String(target ?? '');

    try {
        if (typeof navigator !== 'undefined' && navigator.clipboard
                && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(text);
        } else {
            copyToClipboardFallback(text);
        }
        showToast('Copié', 'Valeur copiée dans le presse-papier', 'success');
    } catch (error) {
        // Clipboard API refusée/indisponible : repli execCommand (ancien
        // comportement). En cas d'échec du repli aussi, feedback visible.
        try {
            copyToClipboardFallback(text);
            showToast('Copié', 'Valeur copiée dans le presse-papier', 'success');
        } catch (fallbackError) {
            console.error('copyToClipboard : copie impossible', fallbackError);
            showToast('Erreur', 'Copie impossible dans le presse-papier', 'danger');
        }
    }
}

/**
 * Repli de copyToClipboard : textarea hors écran + execCommand('copy')
 * (technique de l'ancienne version scanner, conservée).
 */
function copyToClipboardFallback(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
}

// =============================================================================
// ===== Formatage FR des débits/tailles & deltas de compteurs réseau ==========
// ===== (panneaux admin « Connexions » / « Firewall », tâche 11) ==============
// =============================================================================

// Formatters Intl fr-FR en cache (Node >= 13 et navigateurs : ICU complet).
// Présentation de la maquette validée : débits à 3 chiffres significatifs
// (« 512 o/s », « 38,8 Ko/s », « 1,10 Mo/s », « 1,20 Go/s »), tailles à
// 1 décimale maximum (« 1,8 Go ») — virgule décimale française partout.
const _FR_FMT_O = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 0 });
const _FR_FMT_RATE = new Intl.NumberFormat('fr-FR', { minimumSignificantDigits: 3, maximumSignificantDigits: 3 });
const _FR_FMT_BYTES = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 });

/**
 * Formate un débit en octets/seconde à la française (échelle binaire
 * o/Ko/Mo/Go, virgule décimale). Valeur absente → « — » (pas encore de
 * relevé) ; négative ou non finie (NaN, compteur incohérent) → « 0 o/s ».
 *
 * @param {number|null|undefined} bytesPerSec - débit en octets/s.
 * @returns {string} ex. « 512 o/s », « 38,8 Ko/s », « 1,10 Mo/s », « 1,20 Go/s ».
 */
function formatRateFr(bytesPerSec) {
    if (bytesPerSec === null || bytesPerSec === undefined) return '—';
    if (!Number.isFinite(bytesPerSec) || bytesPerSec < 0) return '0 o/s';
    if (bytesPerSec < 1024) return `${_FR_FMT_O.format(bytesPerSec)} o/s`;
    if (bytesPerSec < 1048576) return `${_FR_FMT_RATE.format(bytesPerSec / 1024)} Ko/s`;
    if (bytesPerSec < 1073741824) return `${_FR_FMT_RATE.format(bytesPerSec / 1048576)} Mo/s`;
    return `${_FR_FMT_RATE.format(bytesPerSec / 1073741824)} Go/s`;
}

/**
 * Formate une taille en octets à la française — même échelle que
 * formatRateFr sans le suffixe /s (1 décimale maximum : « 1,8 Go »).
 *
 * @param {number|null|undefined} bytes - taille en octets.
 * @returns {string} ex. « 512 o », « 38,8 Ko », « 1,10 Mo », « 1,8 Go ».
 */
function formatBytesFr(bytes) {
    if (bytes === null || bytes === undefined) return '—';
    if (!Number.isFinite(bytes) || bytes < 0) return '0 o';
    if (bytes < 1024) return `${_FR_FMT_O.format(bytes)} o`;
    if (bytes < 1048576) return `${_FR_FMT_BYTES.format(bytes / 1024)} Ko`;
    if (bytes < 1073741824) return `${_FR_FMT_BYTES.format(bytes / 1048576)} Mo`;
    return `${_FR_FMT_BYTES.format(bytes / 1073741824)} Go`;
}

/**
 * Débit entre deux relevés de compteurs réseau CUMULÉS (prev et cur :
 * { rx, tx } en octets ; dtMs : écart de relevé en millisecondes).
 * Cas dégradés → débits null (l'appelant affiche « — ») : prev absent
 * (premier relevé), dtMs <= 0 (horloge non avancée / mêmes horodatages),
 * compteur remis à zéro (valeur courante inférieure à la précédente :
 * reboot de l'hôte ou réinitialisation du compteur d'interface).
 *
 * @param {{rx: number, tx: number}|null|undefined} prev - relevé précédent.
 * @param {{rx: number, tx: number}|null|undefined} cur - relevé courant.
 * @param {number} dtMs - écart entre relevés, en ms.
 * @returns {{rx_bps: number|null, tx_bps: number|null}} débits en octets/s.
 */
function rateDelta(prev, cur, dtMs) {
    const none = { rx_bps: null, tx_bps: null };
    if (!prev || !cur || !Number.isFinite(dtMs) || dtMs <= 0) return none;
    const dRx = cur.rx - prev.rx;
    const dTx = cur.tx - prev.tx;
    if (!Number.isFinite(dRx) || !Number.isFinite(dTx) || dRx < 0 || dTx < 0) return none;
    const seconds = dtMs / 1000;
    return { rx_bps: dRx / seconds, tx_bps: dTx / seconds };
}
