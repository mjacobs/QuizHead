FROM caddy:2-alpine
# For the optional sign-in. py3-psycopg needs libpq but doesn't pull it in; google-auth fetches Google's keys with requests.
RUN apk add --no-cache python3 py3-psycopg libpq py3-google-auth py3-requests && adduser -S -D -H quizhead
COPY Caddyfile /etc/caddy/Caddyfile
COPY server/quizhead_server.py /opt/quizhead_server.py
COPY start.sh /start.sh
COPY index.html account.js card-maker.js privacy.html terms.html sw.js manifest.webmanifest /srv/
COPY fonts /srv/fonts
COPY icons /srv/icons
CMD ["/bin/sh", "/start.sh"]
