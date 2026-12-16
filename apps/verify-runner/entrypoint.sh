#!/bin/sh
# The verify runner's entrypoint, as infra/task-entrypoint.sh is the control and sandbox tasks':
# Fargate mounts volumes owned by root, mode 755. Started as root, this opens the ones this
# container may write and becomes uid 10001 with no capabilities. tini is then pid 1 and reaps
# the app's processes. A container that is already uid 10001 (the image default) skips the drop.
set -eu
# A part of a verify run's task (NIC-1358), started by the verify workflow with presigned URLs:
# fetch or the executor, or in its setup task (NIC-1382) setup-fetch or the carrier (task.js).
# Otherwise the runner itself, on the arguments given.
MAIN=/app/dist/main.js
if [ -n "${LGTMOOSE_VERIFY_PART:-}" ]; then MAIN=/app/dist/task.js; fi
if [ "$(id -u)" = 0 ]; then
  # /work and /tmp, and in fetch also the app container's /tmp (/app-tmp) and the input's volume;
  # in setup-fetch, the setup container's /tmp as /app-tmp. A volume mounted read-only (the
  # executor's and the carrier's /work) is left as it is.
  for dir in /tmp /work /app-tmp /verify-input; do
    if [ -d "$dir" ] && [ -w "$dir" ]; then chmod 1777 "$dir"; fi
  done
  exec /usr/bin/setpriv --reuid=10001 --regid=10001 --clear-groups \
    --inh-caps=-all --bounding-set=-all --no-new-privs \
    -- /usr/bin/tini -g -- /usr/local/bin/node "$MAIN" "$@"
fi
exec /usr/bin/tini -g -- /usr/local/bin/node "$MAIN" "$@"
