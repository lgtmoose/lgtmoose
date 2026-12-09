#!/bin/sh
# The verify runner's entrypoint, as infra/task-entrypoint.sh is the control and sandbox tasks':
# Fargate mounts /tmp and /work owned by root, mode 755. Started as root, this opens them and
# becomes uid 10001 with no capabilities. tini is then pid 1 and reaps the app's processes.
# A container that is already uid 10001 (the image default) skips the drop.
set -eu
if [ "$(id -u)" = 0 ]; then
  chmod 1777 /tmp /work
  exec /usr/bin/setpriv --reuid=10001 --regid=10001 --clear-groups \
    --inh-caps=-all --bounding-set=-all --no-new-privs \
    -- /usr/bin/tini -g -- /usr/local/bin/node /app/dist/main.js "$@"
fi
exec /usr/bin/tini -g -- /usr/local/bin/node /app/dist/main.js "$@"
