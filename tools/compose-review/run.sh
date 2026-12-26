#!/usr/bin/env bash
# One review on the docker compose deployment, from its real images: sets it up as
# docs/compose.md says, sends one signed webhook, and checks what GitHub received, the spend
# ledger, and that nothing is left behind. GitHub and the model command are stand-ins, so it needs
# no credential and costs nothing. CI runs it (.github/workflows/compose-review.yml).
#
# To run it yourself: tools/compose-review/run.sh, on a machine with no compose deployment. It uses
# the deployment's names, and removes its containers and database at the end.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
cd "$here/../../deploy/compose"
if [ -e .env ] || [ -e secrets ] || [ -e lgtmoose.config.json ]; then
  echo "deploy/compose is already set up here; this would overwrite it." >&2
  exit 1
fi
# One set up in another checkout has the same project name, so the clean-up would delete its data.
project=label=com.docker.compose.project=lgtmoose
existing=$(docker ps --all --quiet --filter "$project" && docker volume ls --quiet --filter "$project")
if [ -n "$existing" ]; then
  echo "This machine has an LGTMoose compose deployment; this would delete it." >&2
  exit 1
fi

STANDIN_TLS=$(mktemp -d)
export STANDIN_TLS COMPOSE_FILE="compose.yaml:$here/override.yaml"
limit=${REVIEW_LIMIT_SECONDS:-240}

# The logs, without the secrets made below, though they're thrown away with the stack.
finish() {
  status=$?
  if [ "$status" != 0 ]; then
    docker compose ps --all || true
    docker compose logs --no-color --timestamps 2>&1 | sed -f "$STANDIN_TLS/redact.sed" || true
  fi
  docker ps --all --quiet --filter label=lgtmoose.sandbox | xargs --no-run-if-empty docker rm --force
  docker compose down --volumes || true
  sudo rm -rf secrets "$STANDIN_TLS"
  rm -f .env lgtmoose.config.json
  exit "$status"
}
trap finish EXIT
touch "$STANDIN_TLS/redact.sed"
# Leaves a value, a line at a time, out of the logs.
redact() { sed 's/.*/s|&|***|g/' <<<"$1" >>"$STANDIN_TLS/redact.sed"; }

echo "== Set up, as docs/compose.md says"
cp .env.example .env
cp lgtmoose.config.example.json lgtmoose.config.json
set_env() { sed -i "s|^$1=.*|$1=$2|" .env; }
webhook_secret=$(openssl rand -hex 24)
set_env GITHUB_WEBHOOK_SECRET "$webhook_secret"
redact "$webhook_secret"
for name in POSTGRES_PASSWORD GATEWAY_DB_PASSWORD; do
  value=$(openssl rand -hex 24)
  set_env "$name" "$value"
  redact "$value"
done
set_env ALLOWED_ORGS acme
set_env DOCKER_GID "$(stat -c %g /var/run/docker.sock)"
sed -i 's/your-org/acme/; s/"shadow": true/"shadow": false/' lgtmoose.config.json

mkdir secrets
app_key=$(openssl genrsa 2048 2>/dev/null)
redact "$app_key"
token=stand-in-$(openssl rand -hex 24)
redact "$token"
jq -n --arg privateKey "$app_key" '{ appId: 4242, $privateKey }' >secrets/lgtmoose__github-app
printf '%s' "$token" >secrets/lgtmoose__provider__claude
find secrets -type d -exec chmod 700 {} +
find secrets -type f -exec chmod 600 {} +
sudo chown -R 10001 secrets

# The stand-in GitHub's certificate. Its containers run as uid 10001, so they must be able to read it.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=stand-in \
  -addext "subjectAltName=DNS:github.com,DNS:api.github.com" \
  -keyout "$STANDIN_TLS/tls.key" -out "$STANDIN_TLS/tls.crt" 2>/dev/null
redact "$(cat "$STANDIN_TLS/tls.key")"
chmod 755 "$STANDIN_TLS"
chmod 644 "$STANDIN_TLS"/tls.*

echo "== Build and start"
docker compose --profile build build
docker build --tag lgtmoose-sandbox:stand-in --file "$here/sandbox.Dockerfile" "$here"
hosts=$(docker compose run --rm --no-deps --entrypoint node runner /app/dist/local/egress-hosts.js)
grep -qx "LGTMOOSE_EGRESS_HOSTS=$hosts" .env
docker compose up --detach

# Polls until a command succeeds. Every wait shares the one limit, which starts here.
SECONDS=0
wait_for() {
  what=$1
  shift
  until "$@"; do
    if [ "$SECONDS" -ge "$limit" ]; then
      echo "Not within $limit s: $what" >&2
      return 1
    fi
    sleep 2
  done
  echo "after $SECONDS s: $what"
}
github() { curl --silent --fail "http://127.0.0.1:8080$1"; }
query() { docker compose exec -T postgres psql -U lgtmoose -d lgtmoose -Atc "$1" 2>/dev/null; }

gateway_up() { curl --silent --fail --output /dev/null http://127.0.0.1:3000/health; }
github_up() { github /state >/dev/null; }
runner_up() { [ "$(query "select count(*) from local_runners")" = 1 ]; }
wait_for "the gateway answers" gateway_up
wait_for "the stand-in GitHub answers" github_up
wait_for "the runner beats" runner_up

echo "== One signed webhook"
github /repos/acme/shop/pulls/1 | jq -c '{
  action: "opened", pull_request: ., repository: .base.repo, installation: { id: 7 }, sender: .user
} | .repository.owner = { login: "acme" }' >"$STANDIN_TLS/webhook.json"
signature=$(openssl dgst -sha256 -hmac "$webhook_secret" -r "$STANDIN_TLS/webhook.json" | cut -d' ' -f1)
curl --silent --show-error --fail --data-binary "@$STANDIN_TLS/webhook.json" \
  -H "content-type: application/json" -H "x-github-event: pull_request" \
  -H "x-github-delivery: compose-review-1" -H "x-hub-signature-256: sha256=$signature" \
  http://127.0.0.1:3000/webhooks/github
echo

check_closed() { github /state | jq -e '.checks | length > 0 and all(.status == "completed")' >/dev/null; }
wait_for "the check is closed" check_closed

echo "== What GitHub received"
github /state | jq '{ reviews, reviewComments, checks: [.checks[] | del(.output.text)] }' \
  >"$STANDIN_TLS/state.json"
jq . "$STANDIN_TLS/state.json"
jq -e '
  (.reviews | length == 1) and (.reviews[0].state == "COMMENTED")
  and (.reviewComments | length == 1) and (.reviewComments[0] | .path == "src/divide.js" and .line == 1)
  and (.checks | length == 1) and (.checks[0].conclusion == "neutral")
' "$STANDIN_TLS/state.json" >/dev/null

echo "== What it left"
# One settled run at what the stand-in model reported, not at the estimate a lost batch counts at.
is_one() { [ "$(query "$1")" = 1 ]; }
wait_for "the spend is recorded" is_one "select count(*) from spend_ledger s
  where settled and cost_usd > 0
    and cost_usd = (select sum(cost_usd) from provider_usage u where u.run_id = s.run_id)"
wait_for "the review's row ended well" is_one \
  "select count(*) from local_executions where status = 'SUCCEEDED'"
no_sandbox() { [ -z "$(docker ps --all --quiet --filter label=lgtmoose.sandbox)" ]; }
wait_for "no sandbox container is left" no_sandbox
is_none() { [ "$(query "$1")" = 0 ]; }
wait_for "no credential slot is held" is_none \
  "select count(*) from artifacts where key like 'credentials/leases/%'"
wait_for "no job or schedule is locked" is_none \
  "select (select count(*) from job_queue where done_at is null)
    + (select count(*) from pg_locks where locktype = 'advisory')"
echo "One review ran and left nothing behind."
