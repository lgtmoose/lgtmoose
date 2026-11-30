# The egress proxy: the only way out of the sandbox subnets. No dependencies and no build step:
# Node runs the TypeScript sources directly (type stripping), so the image holds only src/.
FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

# The base image can lag Debian's security fixes, so apply what's pending (the image scans
# fail on HIGH findings that have a fix).
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY src/proxy.ts src/main.ts ./src/

# npm, npx, corepack and yarn come with the base image, but the proxy runs only node. Removing
# them takes their bundled packages, and those packages' advisories, out of the image.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
  /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn \
  /usr/local/bin/yarnpkg \
  && node --version

ENV NODE_ENV=production PORT=3128
EXPOSE 3128
# The image's unprivileged node user. The task runs with a read-only root filesystem.
USER node
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"]
