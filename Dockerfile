FROM caddy:2-alpine
COPY Caddyfile /etc/caddy/Caddyfile
COPY index.html sw.js manifest.webmanifest /srv/
COPY fonts /srv/fonts
COPY icons /srv/icons
