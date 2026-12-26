# The real sandbox image, with the model command replaced by a stand-in.
FROM lgtmoose-sandbox:local
COPY --chmod=755 claude.mjs /usr/local/lib/stand-in/claude.mjs
USER root
RUN ln -sf /usr/local/lib/stand-in/claude.mjs /usr/local/bin/claude
USER lgtmoose
