#!/bin/sh
# The verify runner's entrypoint, as infra/task-entrypoint.sh is the control and sandbox tasks':
# Fargate mounts /tmp and /work owned by root, mode 755. Started as root, this opens them and
# becomes uid 10001 with no capabilities. tini is then pid 1 and reaps the app's processes.
# A container that is already uid 10001 (the image default) skips the drop.
set -eu
# Started by the verify workflow (NIC-1357), with presigned URLs: fetch the checkout and the
# input, run, and upload the result. Otherwise the runner itself, on the arguments given.
MAIN=/app/dist/main.js
if [ -n "${LGTMOOSE_VERIFY_URLS:-}" ]; then MAIN=/app/dist/task.js; fi
if [ "$(id -u)" = 0 ]; then
  chmod 1777 /tmp /work
  exec /usr/bin/setpriv --reuid=10001 --regid=10001 --clear-groups \
    --inh-caps=-all --bounding-set=-all --no-new-privs \
    -- /usr/bin/tini -g -- /usr/local/bin/node "$MAIN" "$@"
fi
exec /usr/bin/tini -g -- /usr/local/bin/node "$MAIN" "$@"
