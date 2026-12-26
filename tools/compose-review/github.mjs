// A stand-in for GitHub, for the compose review job (run.sh): one repository, acme/shop, with one
// open pull request. HTTPS on 443 as api.github.com and github.com, for the runner; HTTP on 8080
// for the job, where GET /state returns what was posted. It runs in the control image, for its git.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";

const APP = { id: 4242, slug: "lgtmoose-test" };
const BOT = { login: `${APP.slug}[bot]`, id: 999, type: "Bot" };
const NOW = "2026-01-01T00:00:00Z";

// The repository, with the line the stand-in model reports on.
const GIT_ENV = {
  PATH: process.env.PATH,
  HOME: "/tmp",
  GIT_AUTHOR_NAME: "dev",
  GIT_AUTHOR_EMAIL: "dev@example.com",
  GIT_COMMITTER_NAME: "dev",
  GIT_COMMITTER_EMAIL: "dev@example.com",
};
const DIR = "/work/repos/acme/shop.git";
const git = (...args) =>
  execFileSync("git", ["-C", DIR, ...args], { env: GIT_ENV, encoding: "utf8" }).trim();
mkdirSync(`${DIR}/src`, { recursive: true });
git("init", "-q", "-b", "main");
git("config", "uploadpack.allowFilter", "true");
git("config", "uploadpack.allowAnySHA1InWant", "true");
const commit = (file, content) => {
  writeFileSync(`${DIR}/${file}`, content);
  git("add", "-A");
  git("commit", "-qm", `Add ${file}`);
  return git("rev-parse", "HEAD");
};
const base = commit("README.md", "# shop\n");
git("checkout", "-qb", "divide");
const head = commit("src/divide.js", "export const divide = (a, b) => a / b; // BUG\n");

const repo = { id: 77, full_name: "acme/shop", private: true, default_branch: "main", size: 10 };
const pull = {
  number: 1,
  id: 5001,
  title: "Add divide",
  body: "",
  state: "open",
  draft: false,
  merged: false,
  user: { login: "dev", id: 42, type: "User" },
  author_association: "MEMBER",
  head: { sha: head, ref: "divide", repo },
  base: { sha: base, ref: "main", repo },
  labels: [],
  additions: 1,
  deletions: 0,
  changed_files: 1,
  created_at: NOW,
  updated_at: NOW,
  html_url: "https://github.com/acme/shop/pull/1",
};

const state = { reviews: [], reviewComments: [], comments: [], checks: [] };
let nextId = 1000;
const add = (list, fields) => {
  const item = { id: (nextId += 1), user: BOT, created_at: NOW, updated_at: NOW, ...fields };
  item.html_url = `${pull.html_url}#${item.id}`;
  list.push(item);
  return [201, item];
};
const updateCheck = (body, id) => {
  const check = state.checks.find((one) => one.id === Number(id));
  return check === undefined ? undefined : [200, Object.assign(check, body)];
};
const REVIEW_STATES = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED" };
const addReview = ({ event, comments = [], ...review }) => {
  const reply = add(state.reviews, { ...review, state: REVIEW_STATES[event] ?? "COMMENTED" });
  for (const comment of comments) {
    add(state.reviewComments, { ...comment, pull_request_review_id: reply[1].id });
  }
  return [200, reply[1]];
};
const addCheck = (body) =>
  add(state.checks, { app: { id: APP.id }, status: "queued", conclusion: null, ...body });
const threads = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };

// What the runner asks for in a review. Anything else is a 404, which the log shows.
const R = "/repos/acme/shop";
const ROUTES = [
  ["GET /app", () => [200, APP]],
  ["GET /app/installations", () => [200, [{ id: 7, account: { login: "acme" } }]]],
  [
    "POST /app/installations/7/access_tokens",
    () => [201, { token: "ghs_standin", expires_at: new Date(Date.now() + 3_600_000) }],
  ],
  ["GET /installation/repositories", () => [200, { total_count: 1, repositories: [repo] }]],
  [
    "POST /graphql",
    () => [200, { data: { repository: { pullRequest: { reviewThreads: threads } } } }],
  ],
  [`GET ${R}/labels`, () => [200, []]],
  [`GET ${R}/pulls`, () => [200, [pull]]],
  [`GET ${R}/pulls/1`, () => [200, pull]],
  [`GET ${R}/pulls/1/reviews`, () => [200, state.reviews]],
  [`POST ${R}/pulls/1/reviews`, addReview],
  [`GET ${R}/pulls/1/comments`, () => [200, state.reviewComments]],
  [`GET ${R}/issues/1/labels`, () => [200, []]],
  [`GET ${R}/issues/1/comments`, () => [200, state.comments]],
  [`POST ${R}/issues/1/comments`, (body) => add(state.comments, body)],
  [`POST ${R}/check-runs`, addCheck],
  [`PATCH ${R}/check-runs/(\\d+)`, updateCheck],
  [
    `GET ${R}/commits/${head}/check-runs`,
    () => [200, { total_count: state.checks.length, check_runs: state.checks }],
  ],
].map(([route, answer]) => ({ pattern: new RegExp(`^${route}$`), answer }));

/** A clone or fetch, through git's own CGI program. */
const serveGit = (url, request, body, response) => {
  const cgi = spawn("git", ["http-backend"], {
    env: {
      ...GIT_ENV,
      GIT_PROJECT_ROOT: "/work/repos",
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers["content-type"] ?? "",
      HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
      GIT_PROTOCOL: request.headers["git-protocol"] ?? "",
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const chunks = [];
  cgi.stdout.on("data", (chunk) => chunks.push(chunk));
  cgi.on("close", () => {
    const output = Buffer.concat(chunks);
    const end = output.indexOf("\r\n\r\n");
    const headers = output
      .subarray(0, end)
      .toString()
      .split("\r\n")
      .map((line) => line.split(": "));
    const status = headers.find(([name]) => name === "Status")?.[1] ?? "200";
    response.writeHead(Number.parseInt(status, 10), Object.fromEntries(headers));
    response.end(output.subarray(end + 4));
  });
  cgi.stdin.end(body);
};

const handle = (request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const url = new URL(request.url, "https://api.github.com");
    const body = Buffer.concat(chunks);
    if (url.pathname.startsWith("/acme/shop.git/")) return serveGit(url, request, body, response);
    const asked = `${request.method} ${url.pathname}`;
    let reply = asked === "GET /state" ? [200, state] : undefined;
    for (const { pattern, answer } of ROUTES) {
      const match = pattern.exec(asked);
      if (match !== null) reply = answer(body.length > 0 ? JSON.parse(body) : {}, match[1]);
    }
    const [status, answer] = reply ?? [404, { message: "Not Found" }];
    if (asked !== "GET /state") console.log(status, asked);
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(answer));
  });
};

const tls = { key: readFileSync("/standin/tls.key"), cert: readFileSync("/standin/tls.crt") };
https.createServer(tls, handle).listen(443);
http.createServer(handle).listen(8080);
