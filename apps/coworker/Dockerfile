# The coworker's chat and worker services under docker compose (NIC-1929): one image, two entry
# files. deploy/coworker/compose.yaml runs dist/local/start-chat.js and dist/local/start-worker.js.
# On AWS the coworker runs as Lambdas instead, and this image is not used.
#
# Built from the repository root, so the workspace packages it uses are in the build context.
# .dockerignore keeps node_modules, build output and git data out.
FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build

RUN corepack enable
WORKDIR /repo
COPY . .
# Install everything, as the control image does: a filtered install leaves packages out of the
# store that the deploy step then resolves again, which minimumReleaseAge can reject.
# The migrations go next to dist/, where the worker looks for them (MIGRATIONS_FOLDER).
RUN pnpm install --frozen-lockfile \
  && pnpm --filter "@lgtmoose/coworker..." run build \
  && pnpm --filter @lgtmoose/coworker --frozen-lockfile deploy --legacy --prod /out \
  && rm -rf /out/migrations \
  && cp -r apps/coworker/migrations /out/migrations

FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

# Debian's pending security fixes first: the base image can lag them, and the image scans fail
# on HIGH findings that have a fix. tini forwards docker's stop signal to node.
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends ca-certificates tini \
  && rm -rf /var/lib/apt/lists/*

# The services run only node: npm, npx, corepack and yarn come with the base image, and removing
# them takes their bundled packages, and those packages' advisories, out of the image.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
  /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn \
  /usr/local/bin/yarnpkg \
  && node --version

RUN groupadd --gid 10001 coworker \
  && useradd --uid 10001 --gid 10001 --home-dir /tmp --no-create-home --shell /usr/sbin/nologin coworker \
  && test -x /usr/bin/tini
COPY --from=build --chown=root:root /out /app
USER coworker
ENV HOME=/tmp NODE_ENV=production
WORKDIR /app
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/app/dist/local/start-chat.js"]
