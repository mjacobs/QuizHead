#!/bin/sh
# Starts the sign-in service, again if it ever stops, then Caddy in front of it. The game itself is
# only files, so it keeps working whatever happens to the service.
(while :; do
  su -s /bin/sh quizhead -c 'exec python3 /opt/quizhead_server.py'
  sleep 2
done) &
exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
