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
