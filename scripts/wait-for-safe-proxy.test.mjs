import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parse } from "yaml";
import {
  buildShaOf,
  decide,
  requiredCommit,
  SAFE_PROXY_PATHS,
  safeProxyImagePrefix,
  servingRevisionOf,
  waitForSafeProxy,
} from "./ci/wait-for-safe-proxy.mjs";

const REQUIRED = "1".repeat(40);
const SERVING = "2".repeat(40);
const TIMEOUT_MS = 1_500_000;
const WAIT_SCRIPT = "node scripts/ci/wait-for-safe-proxy.mjs";
const SDP_API_WORKFLOWS = {
  dev: "deploy-sdp-api-gcp.yml",
  stage: "deploy-sdp-api-gcp-stage.yml",
  beta: "deploy-sdp-api-gcp-beta.yml",
  prod: "deploy-sdp-api-gcp-prod.yml",
};

const workflow = (file) =>
  parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"));
const deploySteps = (environment) => workflow(SDP_API_WORKFLOWS[environment]).jobs.deploy.steps;
const notYet = { kind: "serving", serving: SERVING, includesRequired: false };
const includes = { kind: "serving", serving: SERVING, includesRequired: true };

test("decide passes, waits, and fails on the serving commit and the clock", () => {
  const at = (observation, elapsedMs) =>
    decide({ required: REQUIRED, observation, elapsedMs, timeoutMs: TIMEOUT_MS });

  assert.equal(at(includes, TIMEOUT_MS + 1).action, "pass");
  assert.equal(at(notYet, 0).action, "wait");
  assert.equal(at(notYet, TIMEOUT_MS - 1).action, "wait");
  for (const elapsedMs of [TIMEOUT_MS, TIMEOUT_MS + 30_000]) {
    const late = at(notYet, elapsedMs);
    assert.equal(late.action, "fail");
    assert.match(late.message, new RegExp(`${SERVING}.*${REQUIRED}`));
    assert.match(late.message, /after 25 minutes/);
  }
  const unreadable = at({ kind: "unreadable", reason: "no image digest" }, 0);
  assert.equal(unreadable.action, "fail");
  assert.match(unreadable.message, /no image digest/);
});

function fakeClock(observations) {
  const clock = { t: 0, sleeps: [], observed: 0, logged: [] };
  clock.run = () =>
    waitForSafeProxy({
      required: REQUIRED,
      observe: () => observations[Math.min(clock.observed++, observations.length - 1)],
      now: () => clock.t,
      sleep: async (ms) => {
        clock.sleeps.push(ms);
        clock.t += ms;
      },
      log: ({ action }) => clock.logged.push(action),
    });
  return clock;
}

test("the wait polls every 30 seconds until Safe Proxy serves the required commit", async () => {
  const clock = fakeClock([notYet, notYet, includes]);
  assert.equal((await clock.run()).action, "pass");
  assert.deepEqual(clock.sleeps, [30_000, 30_000]);
  assert.deepEqual(clock.logged, ["wait", "wait", "pass"]);
});

test("the wait gives up after 25 minutes of polling", async () => {
  const clock = fakeClock([notYet]);
  assert.equal((await clock.run()).action, "fail");
  assert.equal(clock.observed, 51);
  assert.deepEqual(clock.sleeps, Array(50).fill(30_000));
  assert.equal(clock.t, 1_500_000);
});

test("the wait stops at the first unreadable read", async () => {
  const clock = fakeClock([notYet, { kind: "unreadable", reason: "traffic is split" }, includes]);
  assert.equal((await clock.run()).action, "fail");
  assert.equal(clock.observed, 2);
  assert.deepEqual(clock.sleeps, [30_000]);
});

test("the serving revision is the one revision that takes traffic", () => {
  const of = (traffic) => servingRevisionOf({ status: { traffic } });
  assert.equal(of([]).ok, false);
  assert.equal(servingRevisionOf({}).ok, false);
  assert.equal(
    of([
      { revisionName: "sdp-a", percent: 50 },
      { revisionName: "sdp-b", percent: 50 },
    ]).ok,
    false
  );
  assert.equal(of([{ latestRevision: true, percent: 100 }]).ok, false);
  assert.deepEqual(
    of([
      { revisionName: "sdp-b", percent: 0 },
      { revisionName: "sdp-a", percent: 100 },
      { revisionName: "sdp-c", tag: "candidate" },
    ]),
    { ok: true, revision: "sdp-a" }
  );
});

test("the build commit comes only from a full SDP_BUILD_SHA", () => {
  const of = (Env) => buildShaOf({ config: { Env } });
  assert.equal(of(["PATH=/usr/bin", `SDP_BUILD_SHA=${SERVING}`]), SERVING);
  assert.equal(of(["PATH=/usr/bin"]), null);
  assert.equal(buildShaOf({}), null);
  assert.equal(of(["SDP_BUILD_SHA="]), null);
  assert.equal(of(["SDP_BUILD_SHA=2222222"]), null);
  assert.equal(of([`SDP_BUILD_SHA=${"A".repeat(40)}`]), null);
});

test("only an image from the environment's Safe Proxy repository counts as a Safe Proxy build", () => {
  const prefix = safeProxyImagePrefix({
    region: "us-central1",
    projectId: "solana-developer-platform-stg",
    repo: "sdp-stage-safe-proxy",
  });
  const digest = `@sha256:${"3".repeat(64)}`;
  const built = `us-central1-docker.pkg.dev/solana-developer-platform-stg/sdp-stage-safe-proxy/sdp-safe-proxy${digest}`;
  assert.ok(built.startsWith(prefix));
  for (const image of [
    `us-docker.pkg.dev/cloudrun/container/hello${digest}`,
    `us-central1-docker.pkg.dev/solana-developer-platform-stg/sdp-stage/sdp-api-public${digest}`,
    `us-central1-docker.pkg.dev/solana-developer-platform-dev/sdp-dev-safe-proxy/sdp-safe-proxy${digest}`,
  ]) {
    assert.ok(!image.startsWith(prefix), image);
  }
});

test("the required commit is the latest main commit that changes what Safe Proxy builds from", () => {
  const repo = mkdtempSync(path.join(tmpdir(), "safe-proxy-required-"));
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=fixture",
        "-c",
        "user.email=fixture@example.com",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: repo, encoding: "utf8" }
    ).trim();
  const commit = (file) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), `${file}\n`);
    git("add", file);
    git("commit", "-q", "-m", file);
    return git("rev-parse", "HEAD");
  };
  const cwd = process.cwd();
  try {
    git("init", "-q", "-b", "main");
    const proxy = commit("apps/sdp-safe-proxy/src/index.ts");
    const workflowOnly = commit(".github/workflows/deploy-safe-proxy-gcp-stage.yml");
    const appPackage = commit("apps/x/package.json");
    const rootPackage = commit("package.json");
    git("checkout", "-q", "-b", "pr");
    commit("packages/sdp-types/x.ts");
    git("checkout", "-q", "main");
    const mainTip = commit("apps/sdp-api/src/y.ts");
    git("checkout", "-q", "--detach", mainTip);
    git("merge", "-q", "--no-ff", "-m", "merge pr", "pr");
    const prMerge = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", mainTip);
    process.chdir(repo);

    assert.equal(requiredCommit(workflowOnly), proxy);
    assert.equal(requiredCommit(appPackage), proxy);
    assert.equal(requiredCommit(rootPackage), rootPackage);
    assert.equal(requiredCommit(prMerge), rootPackage);
  } finally {
    process.chdir(cwd);
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the Safe Proxy paths match what starts a Safe Proxy deploy", () => {
  for (const environment of ["dev", "stage"]) {
    const file = `deploy-safe-proxy-gcp-${environment}.yml`;
    const paths = workflow(file).on.push.paths.filter(
      (entry) => entry !== `.github/workflows/${file}`
    );
    assert.deepEqual(paths, [...SAFE_PROXY_PATHS], file);
  }
});

test("each sdp-api deploy waits on its own environment's Safe Proxy", () => {
  for (const environment of Object.keys(SDP_API_WORKFLOWS)) {
    const wait = deploySteps(environment).find((step) => step.run === WAIT_SCRIPT);
    assert.ok(wait, environment);
    const { PROJECT_ID, REGION, SERVICE, REPO } = workflow(
      `deploy-safe-proxy-gcp-${environment}.yml`
    ).jobs.deploy.env;
    assert.deepEqual(
      {
        SAFE_PROXY_PROJECT_ID: wait.env.SAFE_PROXY_PROJECT_ID,
        SAFE_PROXY_REGION: wait.env.SAFE_PROXY_REGION,
        SAFE_PROXY_SERVICE: wait.env.SAFE_PROXY_SERVICE,
        SAFE_PROXY_REPO: wait.env.SAFE_PROXY_REPO,
      },
      {
        SAFE_PROXY_PROJECT_ID: PROJECT_ID,
        SAFE_PROXY_REGION: REGION,
        SAFE_PROXY_SERVICE: SERVICE,
        SAFE_PROXY_REPO: REPO,
      },
      environment
    );
  }
});

test("each sdp-api deploy finishes the wait before it migrates or changes a service", () => {
  const changesCloudRun = /gcloud run (jobs (update|execute)|services update|deploy)\b/;
  for (const environment of Object.keys(SDP_API_WORKFLOWS)) {
    const steps = deploySteps(environment);
    const wait = steps.findIndex((step) => step.run === WAIT_SCRIPT);
    const firstChange = steps.findIndex((step) => "run" in step && changesCloudRun.test(step.run));
    assert.ok(wait !== -1 && firstChange !== -1 && wait < firstChange, environment);
    if (steps[wait]["continue-on-error"] === true) {
      assert.equal(steps[wait + 1].if, `steps.${steps[wait].id}.outcome == 'success'`, environment);
    }
    const before = steps.slice(0, wait);
    assert.ok(
      before.some(
        (step) => step.uses?.startsWith("actions/checkout@") && step.with?.["fetch-depth"] === 0
      ),
      `${environment} checks out full history before the wait`
    );
    assert.ok(
      before.some((step) => step.uses?.startsWith("imjasonh/setup-crane@")),
      `${environment} installs crane before the wait`
    );
  }
});
