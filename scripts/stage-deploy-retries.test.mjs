import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parse } from "yaml";

const workflow = parse(
  readFileSync(
    new URL("../.github/workflows/deploy-sdp-api-gcp-stage.yml", import.meta.url),
    "utf8"
  )
);
const steps = workflow.jobs.deploy.steps;
const build = steps.find((step) => step.name === "Build image");
const push = steps.find((step) => step.name === "Push image");

test("auth retries keep the stage identity and fail after the final attempt", () => {
  const auth = steps.filter((step) => step.uses?.startsWith("google-github-actions/auth@"));
  assert.equal(auth.length, 3);
  assert.equal(auth[0].if, undefined);
  for (const [index, attempt] of auth.entries()) {
    assert.equal(attempt.uses, auth[0].uses);
    assert.deepEqual(attempt.with, {
      workload_identity_provider: "$" + "{{ vars.STAGE_DEPLOY_WIF_PROVIDER }}",
      service_account: "$" + "{{ vars.STAGE_DEPLOY_SA }}",
    });
    assert.equal(attempt["timeout-minutes"], 2);
    assert.equal(attempt["continue-on-error"] === true, index < 2);
    if (index > 0) {
      const condition = `steps.${auth[index - 1].id}.outcome == 'failure'`;
      assert.equal(attempt.if, condition);
      const wait = steps[steps.indexOf(attempt) - 1];
      assert.equal(wait.if, condition);
      assert.equal(wait.run, `sleep ${index * 5}`);
    }
  }
  assert.equal(push["timeout-minutes"], 10);
  assert.equal(steps.indexOf(push), steps.indexOf(build) + 1);
  assert.ok(
    steps.indexOf(push) < steps.findIndex((step) => step.name === "Run database migrations")
  );
  assert.equal(push["continue-on-error"], undefined);
  assert.equal(push.if, undefined);
});

function runPublish({ failures, buildExit }) {
  const dir = mkdtempSync(path.join(tmpdir(), "stage-push-retry-"));
  try {
    writeFileSync(path.join(dir, "count"), "0");
    writeFileSync(path.join(dir, "calls"), "");
    writeFileSync(path.join(dir, "delays"), "");
    writeFileSync(
      path.join(dir, "docker"),
      `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "$FIXTURE_DIR/calls"
if [ "$1" = build ]; then
  exit "$BUILD_EXIT"
fi
count=$(( $(cat "$FIXTURE_DIR/count") + 1 ))
echo "$count" > "$FIXTURE_DIR/count"
if [ "$count" -le "$PUSH_FAILURES" ]; then
  echo 'Unable to retrieve Identity Pool subject token: upstream request timeout' >&2
  exit 1
fi
`,
      { mode: 0o755 }
    );
    writeFileSync(
      path.join(dir, "sleep"),
      '#!/usr/bin/env bash\necho "$1" >> "$FIXTURE_DIR/delays"\n',
      { mode: 0o755 }
    );
    const result = spawnSync(
      "bash",
      ["-e", "-o", "pipefail", "-c", `${build.run}\nsource "$GITHUB_ENV"\n${push.run}`],
      {
        encoding: "utf8",
        timeout: 5000,
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          FIXTURE_DIR: dir,
          PUSH_FAILURES: String(failures),
          BUILD_EXIT: String(buildExit),
          GITHUB_ENV: path.join(dir, "github-env"),
          GITHUB_SHA: "a".repeat(40),
          REGION: "us-central1",
          PROJECT_ID: "stage-fixture",
          REPO: "sdp-stage",
        },
      }
    );
    assert.ifError(result.error);
    return {
      status: result.status,
      stderr: result.stderr,
      calls: readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n"),
      delays: readFileSync(path.join(dir, "delays"), "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const failures of [0, 1, 2, 3]) {
  test(`image publishing handles ${failures} failed pushes without rebuilding`, () => {
    const result = runPublish({ failures, buildExit: 0 });
    assert.equal(result.status, failures === 3 ? 1 : 0, result.stderr);
    assert.equal(result.calls.filter((call) => call.startsWith("build ")).length, 1);
    const image = `us-central1-docker.pkg.dev/stage-fixture/sdp-stage/sdp-api-public:${"a".repeat(40)}`;
    assert.deepEqual(result.calls.slice(1), Array(Math.min(failures + 1, 3)).fill(`push ${image}`));
    assert.equal(result.delays, ["5\n", "10\n"].slice(0, failures).join(""));
    if (failures === 3) {
      assert.match(result.stderr, /::error::Image push failed after 3 attempts/);
    }
  });
}

test("a failed build is not retried and never reaches image push", () => {
  const result = runPublish({ failures: 0, buildExit: 2 });
  assert.equal(result.status, 2);
  assert.equal(result.calls.length, 1);
  assert.match(result.calls[0], /^build /);
  assert.equal(result.delays, "");
});
