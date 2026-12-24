# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

FROM nginx:alpine

# Copier les templates de configuration nginx (HTTP-only, dual-stack)
# + le snippet factorisé des headers de sécurité (inclus par les confs, cf.
# security-headers.conf — jamais dans conf.d/*.conf : auto-inclusion http).
COPY nginx.conf nginx-ssl.conf security-headers.conf /etc/nginx/templates/

# Copier le script d'entrypoint
COPY docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh

# Copier les fichiers statiques
COPY public/ /usr/share/nginx/html/

# Valeurs par défaut de branding sur installation fraîche (audit : les
# fichiers référencés par index.html/init.js sont gitignorés, produits par
# scripts/build-branding.sh qu'aucun Makefile n'appelle — sans ce RUN, le
# repli SPA nginx répondait 200 text/html (index.html) pour tout
# /branding/* absent et le favicon était perdu). Idempotent (gardes
# [ -f … ] ||, placeholders IDENTIQUES à build-branding.sh) : n'écrase
# jamais les artefacts d'un client copiés par l'entrypoint/le volume.
# logo.svg et branding.json n'ont PAS de valeur par défaut : ils doivent
# répondre 404 (cas nominal sondé silencieusement par init.js).
RUN cd /usr/share/nginx/html && mkdir -p branding \
 && { [ -f css/tokens.client.css ] || printf '/* calque client — vide */\n' > css/tokens.client.css; } \
 && { [ -f branding/favicon.svg ] || cp favicon.svg branding/favicon.svg; }

# Assurer que nginx peut écrire dans ses répertoires de cache
RUN chown -R nginx:nginx /var/cache/nginx /var/log/nginx /etc/nginx/conf.d /etc/nginx/templates && \
    touch /var/run/nginx.pid && chown nginx:nginx /var/run/nginx.pid

EXPOSE 80 443

USER nginx

ENTRYPOINT ["/docker-entrypoint.sh"]
