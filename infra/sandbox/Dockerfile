# The image sandbox tasks run the model in. The Workflow stack (NIC-810) builds it from the
# repository root, so apps/sandbox and the workspace packages it uses are in the build context;
# .dockerignore keeps node_modules, build output and git data out. It holds no GitHub token. The
# control plane hands each task one model credential.
#
# Claude Code, the Codex CLI and the Grok Build CLI are pinned to exact versions, because the
# harness's flags, tool rules and output parsing were checked against them. Change each together
# with CLAUDE_CODE_VERSION, CODEX_VERSION or GROK_BUILD_VERSION in
# packages/harness/src/version.ts (a test checks they match), and check the flags again.
FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build

RUN corepack enable
WORKDIR /repo
COPY . .
# The deploy step installs prod dependencies from the lockfile. A filtered install
# leaves some of those packages out of the store, and the deploy then resolves them
# again. minimumReleaseAge rejects a locked package that is still inside that window.
RUN pnpm install --frozen-lockfile \
  && pnpm --filter "@lgtmoose/sandbox..." run build \
  && pnpm --filter @lgtmoose/sandbox --frozen-lockfile deploy --legacy --prod /out

# The Grok Build CLI, installed only when the Workflow stack passes INSTALL_GROK_BUILD=1 (some
# provider uses grok-build), with GROK_BUILD_VERSION and the target platform's
# GROK_BUILD_SHA256 from packages/harness/src/version.ts. It isn't on npm: this is the build
# its installer (https://cursor.com/install) downloads, fetched directly so the version is pinned
# and the final image needs no curl. Without a checksum the build fails, since an unverified
# binary would run with a model key, unless ALLOW_UNVERIFIED_GROK_BUILD=1 is passed too. Without
# INSTALL_GROK_BUILD this stage leaves an empty directory and downloads nothing.
# Since it became Grok Build, that installer still downloads from downloads.cursor.com and installs
# agent and cursor-agent, and the CLI still reads CURSOR_API_KEY (checked against 2026.12.10-bbb5732).
FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS grok-build

ARG INSTALL_GROK_BUILD=
ARG GROK_BUILD_VERSION=
ARG GROK_BUILD_SHA256=
ARG ALLOW_UNVERIFIED_GROK_BUILD=
ARG TARGETARCH
RUN set -eu; \
  mkdir -p /opt/grok-build; \
  if [ "${INSTALL_GROK_BUILD}" != "1" ]; then exit 0; fi; \
  if [ -z "${GROK_BUILD_VERSION}" ]; then \
    echo "INSTALL_GROK_BUILD=1 needs GROK_BUILD_VERSION" >&2; \
    exit 1; \
  fi; \
  apt-get update; \
  apt-get install -y --no-install-recommends curl ca-certificates; \
  rm -rf /var/lib/apt/lists/*; \
  case "${TARGETARCH:-amd64}" in \
    amd64) arch=x64 ;; \
    arm64) arch=arm64 ;; \
    *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
  esac; \
  curl -fsSL --proto '=https' --tlsv1.2 -o /tmp/agent.tar.gz \
    "https://downloads.cursor.com/lab/${GROK_BUILD_VERSION}/linux/${arch}/agent-cli-package.tar.gz"; \
  if [ -n "${GROK_BUILD_SHA256}" ]; then \
    echo "${GROK_BUILD_SHA256}  /tmp/agent.tar.gz" | sha256sum -c -; \
  elif [ "${ALLOW_UNVERIFIED_GROK_BUILD}" = "1" ]; then \
    echo "warning: the Grok Build CLI tarball is not verified (ALLOW_UNVERIFIED_GROK_BUILD=1)" >&2; \
  else \
    echo "GROK_BUILD_SHA256 is not set; set it, or ALLOW_UNVERIFIED_GROK_BUILD=1 to skip" >&2; \
    exit 1; \
  fi; \
  tar -xzf /tmp/agent.tar.gz -C /opt/grok-build --strip-components=1 --no-same-owner; \
  chmod -R go-w /opt/grok-build; \
  test -x /opt/grok-build/cursor-agent

FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

ARG CLAUDE_CODE_VERSION=2.1.332
ARG CODEX_VERSION=0.166.0

# The base image can lag Debian's security fixes, so apply what's pending (the image scans
# fail on HIGH findings that have a fix).
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends git ca-certificates tini \
  && rm -rf /var/lib/apt/lists/*

# The postinstall step puts the native binary in place. `claude --version` checks that it did.
RUN npm install --global "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
  && npm cache clean --force \
  && claude --version

# The package ships a native binary per platform; `codex --version` checks this one runs.
RUN npm install --global "@openai/codex@${CODEX_VERSION}" \
  && npm cache clean --force \
  && codex --version

# Empty unless the grok-build stage installed the CLI. On the read-only root filesystem it can't
# update itself. `agent --version` checks it runs.
ARG INSTALL_GROK_BUILD=
COPY --from=grok-build /opt/grok-build /opt/grok-build
RUN if [ "${INSTALL_GROK_BUILD}" = "1" ]; then \
    ln -s /opt/grok-build/cursor-agent /usr/local/bin/agent \
    && ln -s /opt/grok-build/cursor-agent /usr/local/bin/cursor-agent \
    && HOME=/tmp agent --version; \
  fi

ENV DISABLE_AUTOUPDATER=1 \
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1

# npm installed the CLIs above; nothing runs it after that (the CLIs don't update themselves:
# auto-update is off and the root filesystem is read-only). Removing npm, npx, corepack and
# yarn takes their bundled packages, and those packages' advisories, out of the image. The
# CLIs, installed globally next to npm, stay, and must still run.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
  /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn \
  /usr/local/bin/yarnpkg \
  && claude --version \
  && codex --version

RUN groupadd --gid 10001 lgtmoose \
  && useradd --uid 10001 --gid 10001 --home-dir /tmp --no-create-home --shell /usr/sbin/nologin lgtmoose \
  && test -x /usr/bin/setpriv \
  && test -x /usr/bin/tini
COPY --from=build --chown=root:root /out /app
COPY infra/task-entrypoint.sh /usr/local/bin/lgtmoose-entrypoint
RUN chmod 755 /usr/local/bin/lgtmoose-entrypoint
# Local runs keep the image user. Fargate sets user 0 so the entrypoint can open
# the mounted volumes, then it becomes uid 10001.
USER lgtmoose
ENV HOME=/tmp
# The root filesystem is read-only in the task; /work and /tmp are writable volumes.
WORKDIR /work
ENTRYPOINT ["/usr/local/bin/lgtmoose-entrypoint"]
