# The verify runner (NIC-1321): starts a pull request's own app and tests it in headless
# Chromium. The Workflow stack builds it from the repository root, only with verify runs on, so
# the workspace packages it uses are in the build context; .dockerignore keeps node_modules,
# build output and git data out. It holds no GitHub token, model credential or database access.
FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build

RUN corepack enable
WORKDIR /repo
COPY . .
# As for the control and sandbox images: install everything, so the deploy step doesn't resolve
# a locked package again.
RUN pnpm install --frozen-lockfile \
  && pnpm --filter "@lgtmoose/verify-runner..." run build \
  && pnpm --filter @lgtmoose/verify-runner --frozen-lockfile deploy --legacy --prod /out

FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

# Debian's pending security fixes first: the image scans fail on HIGH findings that have a fix.
# git and ca-certificates are for the app's own commands; tini reaps the app's processes.
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends git ca-certificates tini \
  && rm -rf /var/lib/apt/lists/*

COPY --from=build --chown=root:root /out /app

# Playwright's pinned Chromium headless shell and the system libraries it needs, in a path the
# read-only root filesystem keeps.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN node /app/node_modules/playwright/cli.js install --with-deps --only-shell chromium \
  && rm -rf /var/lib/apt/lists/* \
  && chmod -R a+rX /ms-playwright

# npm, npx, corepack and yarn come with the base image. As in the other images, they're removed,
# with their bundled packages and those packages' advisories: the runner runs only node. How an
# app's own install commands get a package manager comes with starting runs (`verify.image`, or
# a cache by lockfile hash), not with this image.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
  /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn \
  /usr/local/bin/yarnpkg \
  && node --version

RUN groupadd --gid 10001 lgtmoose \
  && useradd --uid 10001 --gid 10001 --home-dir /tmp --no-create-home --shell /usr/sbin/nologin lgtmoose \
  && test -x /usr/bin/setpriv \
  && test -x /usr/bin/tini
COPY apps/verify-runner/entrypoint.sh /usr/local/bin/lgtmoose-verify-entrypoint
RUN chmod 755 /usr/local/bin/lgtmoose-verify-entrypoint
# Local runs keep the image user. Fargate sets user 0 so the entrypoint can open the mounted
# volumes, then it becomes uid 10001.
USER lgtmoose
ENV HOME=/tmp
# The root filesystem is read-only in the task; /work and /tmp are writable volumes that go
# with the task.
WORKDIR /work
ENTRYPOINT ["/usr/local/bin/lgtmoose-verify-entrypoint"]
