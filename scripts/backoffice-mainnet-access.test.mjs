import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const root = resolve(import.meta.dirname, "..");
const workflow = parse(
  readFileSync(join(root, ".github/workflows/backoffice-mainnet-access.yml"), "utf8")
);
const releaseSha = "a".repeat(40);
const otherSha = "b".repeat(40);
const imageBase = "us-central1-docker.pkg.dev/sdp-project/sdp-stage/sdp-api-public";
const pinnedImage = `${imageBase}@sha256:${"c".repeat(64)}`;

function compose(t, changes) {
  const dir = mkdtempSync(join(tmpdir(), "mainnet-access-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "output");
  const summary = join(dir, "summary");
  const result = spawnSync("bash", [join(root, "scripts/ci/compose-mainnet-access-control.sh")], {
    encoding: "utf8",
    env: {
      ...process.env,
      TARGET: "prod",
      ACTION: "reset",
      ORGANIZATION_ID: "org_drill",
      COUNTRY: "",
      OPERATOR: "oncall",
      REASON: "Customer asked to start over",
      TICKET: "HOO-2427",
      RELEASE_SHA: "",
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      ...changes,
    },
  });
  assert.ifError(result.error);
  return {
    ...result,
    output: result.status === 0 ? readFileSync(output, "utf8") : "",
    summary: result.status === 0 ? readFileSync(summary, "utf8") : "",
  };
}

const paymentExpiryInputs = {
  ORGANIZATION_ID: "",
  COUNTRY: "",
  REASON: "",
  TICKET: "",
  RELEASE_SHA: releaseSha,
};

const earnInputs = {
  ORGANIZATION_ID: "",
  TICKET: "",
  EARN_ENVIRONMENT: "sandbox",
  EARN_SCOPE: "veda",
  GITHUB_RUN_ID: "12345",
  PAUSE_RUN_ID: "",
};

for (const target of ["prod", "stage"]) {
  for (const action of ["pause", "resume"]) {
    test(`${target} Earn ${action} targets one catalogue scope`, (t) => {
      const reason = "PRO-2762 drill: _USDC_Vault_";
      const result = compose(t, {
        ...earnInputs,
        TARGET: target,
        ACTION: action,
        REASON: reason,
        PAUSE_RUN_ID: action === "resume" ? "100" : "",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        result.output,
        `args=earn-strategy|${action}|--environment|sandbox|--scope|veda|--operator|github:oncall|--reason|${reason}|--run-id|12345${action === "resume" ? "|--pause-run-id|100" : ""}\ngated=${target === "prod"}\nrelease_sha=\n`
      );
      assert.match(
        result.summary,
        /\n {4}backoffice-ops [^\n]+\n\n\*\*Reason:\*\* PRO-2762 drill: \\_USDC\\_Vault\\_\n\n/
      );
    });
  }
}

for (const changes of [
  { EARN_SCOPE: "" },
  { EARN_SCOPE: "veda|--run-id" },
  { EARN_ENVIRONMENT: "" },
  { REASON: "" },
  { ACTION: "resume" },
  { PAUSE_RUN_ID: "100" },
  { ORGANIZATION_ID: "org" },
  { ACTION: "status", ORGANIZATION_ID: "org" },
]) {
  test(`Earn rejects mismatched dispatch inputs ${JSON.stringify(changes)}`, (t) => {
    assert.equal(compose(t, { ...earnInputs, ACTION: "pause", ...changes }).status, 1);
  });
}

test("retrying a failed Earn notification cannot execute the control again", (t) => {
  const notify = workflow.jobs["notify-earn"];
  assert.deepEqual(notify.needs, ["run-prod", "run-stage"]);
  assert.match(
    notify.if,
    /needs.run-prod.result == 'success' \|\| needs.run-stage.result == 'success'/
  );
  const result = runPaymentExpiryJob(t, { ARGS: "earn-strategy|pause", GITHUB_RUN_ATTEMPT: "2" });
  assert.equal(result.status, 1);
  assert.equal(result.calls, "");
});

test("the Earn notification posts its scope and audit link and surfaces delivery errors", () => {
  const step = workflow.jobs["notify-earn"].steps.at(-1);
  const send = (status) =>
    spawnSync(
      "bash",
      [
        "-c",
        `
    doppler() { [[ "$*" == *"SLACK_ALERT_WEBHOOK_URL"* ]] && echo "fixture"; }
    curl() { [[ "$*" == *"--fail "* && "$*" == *" fixture" ]] || return 1; cat; return "$DELIVERY"; }
    ${step.run}`,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          TARGET: "stage",
          CATALOGUE: "sandbox",
          SCOPE: "veda",
          ACTION: "pause",
          REASON: "Stage drill",
          GITHUB_ACTOR: "oncall",
          GITHUB_SERVER_URL: "https://github.com",
          GITHUB_REPOSITORY: "test/sdp",
          GITHUB_RUN_ID: "12345",
          DELIVERY: String(status),
        },
      }
    );
  const delivered = send(0);
  assert.equal(delivered.status, 0, delivered.stderr);
  const payload = JSON.parse(delivered.stdout.slice(delivered.stdout.indexOf("{")));
  assert.equal(
    payload.text,
    "Earn deposit control: pause veda on stage/sandbox by oncall. Stage drill\nhttps://github.com/test/sdp/actions/runs/12345"
  );
  assert.equal(send(22).status, 22);
});

for (const target of ["prod", "stage"]) {
  for (const action of ["check", "backfill"]) {
    test(`${target} payment expiry ${action} composes a fixed command for the reviewed release`, (t) => {
      const result = compose(t, {
        ...paymentExpiryInputs,
        TARGET: target,
        ACTION: `payment-expiry-${action}`,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        result.output,
        `args=payment-request-expiry|${action}\ngated=${target === "prod"}\nrelease_sha=${releaseSha}\n`
      );
      assert.doesNotMatch(result.summary, /\*\*Reason:/);
    });
  }
}

for (const target of ["prod", "stage"]) {
  for (const action of ["check", "send"]) {
    test(`${target} terms notice ${action} needs approval only to send on prod`, (t) => {
      const result = compose(t, {
        TARGET: target,
        ACTION: `terms-notice-${action}`,
        ORGANIZATION_ID: "",
        REASON: "",
        TICKET: "",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        result.output,
        `args=terms-notice|${action}\ngated=${target === "prod" && action === "send"}\nrelease_sha=\n`
      );
    });
  }
}

test("the terms notice takes no other field", (t) => {
  assert.equal(compose(t, { ACTION: "terms-notice-send" }).status, 1);
});

for (const target of ["prod", "stage"]) {
  for (const action of ["status", "reset", "set-country"]) {
    test(`${target} ${action} composes a scoped command with the correct approval gate`, (t) => {
      const result = compose(t, {
        TARGET: target,
        ACTION: action,
        COUNTRY: action === "set-country" ? "GB" : "",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(
        result.output,
        new RegExp(`args=mainnet-access\\|${action}\\|--organization-id\\|org_drill`)
      );
      assert.match(result.output, new RegExp(`gated=${target === "prod" && action !== "status"}`));
      if (action === "status") {
        assert.doesNotMatch(result.output, /--operator|--country/);
        assert.doesNotMatch(result.summary, /\*\*Reason:/);
      } else {
        assert.match(
          result.output,
          /--operator\|github:oncall\|--reason\|Customer asked to start over\|--ticket\|HOO-2427/
        );
        assert.match(result.summary, /\n\n\*\*Reason:\*\* Customer asked to start over\n\n/);
      }
      if (action === "set-country") assert.match(result.output, /--country\|GB\|/);
    });
  }
}

for (const [label, changes] of [
  ["unknown target", { TARGET: "dev" }],
  ["unknown action", { ACTION: "approve" }],
  ["wrong organization format", { ORGANIZATION_ID: "org_other|--operator" }],
  ["forged operator", { OPERATOR: "oncall|other" }],
  ["missing reason", { REASON: "" }],
  ["argument delimiter", { REASON: "Reason|--ticket|HOO-1" }],
  ["shell substitution", { REASON: "Reason $(touch /tmp/not-executed)" }],
  ["an email in the reason", { REASON: "Asked by jane@example.com" }],
  ["newline", { REASON: "Reason\ngated=false" }],
  ["missing ticket", { TICKET: "" }],
  ["set-country without a country", { ACTION: "set-country" }],
  ["a malformed country", { ACTION: "set-country", COUNTRY: "GBR" }],
  ["a country on reset", { COUNTRY: "GB" }],
  ["a missing organization on status", { ACTION: "status", ORGANIZATION_ID: "" }],
  ["a release SHA on mainnet access", { RELEASE_SHA: releaseSha }],
]) {
  test(`rejects ${label} before dispatch`, (t) => assert.equal(compose(t, changes).status, 1));
}

for (const [label, changes] of [
  ["a missing release SHA", { RELEASE_SHA: "" }],
  ["a short release SHA", { RELEASE_SHA: "abcd" }],
  ["a forged release SHA", { RELEASE_SHA: `${releaseSha}\ngated=false` }],
  ["a mainnet access field", { ORGANIZATION_ID: "org_drill" }],
]) {
  test(`payment expiry rejects ${label} before dispatch`, (t) => {
    const result = compose(t, {
      ...paymentExpiryInputs,
      ACTION: "payment-expiry-check",
      ...changes,
    });
    assert.equal(result.status, 1);
  });
}

function runPaymentExpiryJob(t, changes = {}) {
  const dir = mkdtempSync(join(tmpdir(), "payment-expiry-job-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = join(dir, "gcloud-calls");
  writeFileSync(calls, "");
  writeFileSync(
    join(dir, "gcloud"),
    `#!/usr/bin/env bash
set -eu
printf '%s\n' "$*" >> "$CALLS"
case "$*" in
  "run jobs describe $MIGRATE_JOB"*sdp_schema_sha*) printf '%s' "$APPLIED_SHA" ;;
  "run jobs describe $MIGRATE_JOB"*sdp_prod_hold*) printf '%s' "$PROD_HOLD" ;;
  "run jobs describe $MIGRATE_JOB"*) printf '%s' "$MIGRATE_IMAGE" ;;
  "artifacts docker images describe "*) printf '%s' "$PINNED_IMAGE" ;;
  "run jobs describe $OPS_JOB"*'value(spec.template.spec.template.spec.maxRetries)'*)
    printf '%s' "$MAX_RETRIES"
    exit "$RETRY_LOOKUP_STATUS"
    ;;
  "run jobs describe $OPS_JOB"*) ;;
  "run jobs update $OPS_JOB"*|"run jobs execute $OPS_JOB"*) ;;
  *) exit 88 ;;
esac`,
    { mode: 0o755 }
  );
  writeFileSync(
    join(dir, "curl"),
    `#!/usr/bin/env bash
printf '{"status":"ready","commit":"%s"}' "$SERVING_SHA"`,
    { mode: 0o755 }
  );
  const result = spawnSync("bash", [join(root, "scripts/ci/run-incident-ops.sh")], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      CALLS: calls,
      PROJECT_ID: "sdp-project",
      REGION: "us-central1",
      OPS_JOB: "sdp-stage-backoffice-ops",
      MIGRATE_JOB: "sdp-stage-api-public-migrate",
      ARGS: "payment-request-expiry|backfill",
      API_READY_URL: "https://example.test/health/ready",
      RELEASE_SHA: releaseSha,
      APPLIED_SHA: "",
      PROD_HOLD: "",
      MIGRATE_IMAGE: `${imageBase}:${releaseSha}`,
      PINNED_IMAGE: pinnedImage,
      SERVING_SHA: releaseSha,
      MAX_RETRIES: "0",
      RETRY_LOOKUP_STATUS: "0",
      ...changes,
    },
  });
  assert.ifError(result.error);
  return { ...result, calls: readFileSync(calls, "utf8") };
}

test("payment expiry executes the reviewed migrated image by immutable digest", (t) => {
  const result = runPaymentExpiryJob(t);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.includes(`--image ${pinnedImage}`));
  assert.match(
    result.calls,
    /run jobs update.*\nrun jobs describe .*maxRetries\)\nrun jobs execute/
  );
  assert.match(result.calls, /--args \^\|\^payment-request-expiry\|backfill/);
});

test("prod payment expiry accepts the applied reviewed release", (t) => {
  const result = runPaymentExpiryJob(t, {
    OPS_JOB: "sdp-prod-backoffice-ops",
    APPLIED_SHA: releaseSha,
    MIGRATE_IMAGE: pinnedImage,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.calls, /run jobs execute sdp-prod-backoffice-ops/);
});

for (const [label, changes] of [
  ["stage backfill has retries enabled", { MAX_RETRIES: "3" }],
  ["stage backfill cannot read the configuration", { RETRY_LOOKUP_STATUS: "1" }],
  [
    "prod check omits the retry count",
    {
      OPS_JOB: "sdp-prod-backoffice-ops",
      APPLIED_SHA: releaseSha,
      MIGRATE_IMAGE: pinnedImage,
      ARGS: "payment-request-expiry|check",
      MAX_RETRIES: "",
    },
  ],
]) {
  test(`payment expiry refuses execution when ${label}`, (t) => {
    const result = runPaymentExpiryJob(t, changes);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /require maxRetries=0/);
    assert.doesNotMatch(result.calls, /run jobs execute/);
  });
}

for (const action of ["pause", "resume"]) {
  test(`Earn ${action} requires zero Cloud Run task retries`, (t) => {
    const args = { ARGS: `earn-strategy|${action}`, GITHUB_RUN_ATTEMPT: "1" };
    for (const retries of ["3", ""]) {
      const result = runPaymentExpiryJob(t, { ...args, MAX_RETRIES: retries });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /require maxRetries=0/);
      assert.doesNotMatch(result.calls, /run jobs execute/);
    }
    const result = runPaymentExpiryJob(t, { ...args, MAX_RETRIES: "0" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.calls, /run jobs execute/);
  });
}

test("mainnet access status can run with task retries enabled", (t) => {
  const result = runPaymentExpiryJob(t, {
    ARGS: "mainnet-access|status|--organization-id|org_drill",
    MAX_RETRIES: "3",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.calls, /maxRetries/);
  assert.match(result.calls, /run jobs execute/);
});

for (const [label, changes] of [
  ["a different serving release", { SERVING_SHA: otherSha }],
  ["a different migration tag", { MIGRATE_IMAGE: `${imageBase}:${otherSha}` }],
  ["a different migration digest", { MIGRATE_IMAGE: `${imageBase}@sha256:${"d".repeat(64)}` }],
  [
    "a different applied prod release",
    { OPS_JOB: "sdp-prod-backoffice-ops", APPLIED_SHA: otherSha },
  ],
  [
    "a prod deploy hold",
    { OPS_JOB: "sdp-prod-backoffice-ops", APPLIED_SHA: releaseSha, PROD_HOLD: releaseSha },
  ],
]) {
  test(`payment expiry rejects ${label} before updating the job`, (t) => {
    const result = runPaymentExpiryJob(t, changes);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.calls, /run jobs (update|execute)/);
  });
}

test("changes use production approval and the back-office job, never the incident one", () => {
  const { validate, approve, "run-prod": prod, "run-stage": stage } = workflow.jobs;
  assert.match(validate.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(validate.if, /github\.repository == 'solana-foundation\/solana-developer-platform'/);
  assert.equal(validate.permissions.statuses, "read");
  assert.equal(approve.environment, "release-production");
  assert.equal(approve.if, "needs.validate.outputs.gated == 'true'");
  assert.deepEqual(prod.needs, ["validate", "approve"]);
  assert.match(
    prod.if,
    /needs\.approve\.result == 'success' \|\|\s*\(needs\.validate\.outputs\.gated == 'false' && needs\.approve\.result == 'skipped'\)/
  );
  assert.equal(prod.environment, "production");
  assert.deepEqual(stage.needs, ["validate"]);
  assert.equal(prod.concurrency.group, `sdp-backoffice-ops-run-\${{ inputs.target }}`);
  assert.equal(prod.env.OPS_JOB, "sdp-prod-backoffice-ops");
  assert.equal(stage.env.OPS_JOB, "sdp-stage-backoffice-ops");
});

test("a production payment expiry rerun fails before authenticating to GCP", () => {
  const [guard] = workflow.jobs["run-prod"].steps;
  assert.equal(guard.name, "Require fresh payment expiry approval");
  assert.equal(guard.if, "needs.validate.outputs.release_sha != '' && github.run_attempt != 1");
  assert.equal(guard["continue-on-error"], undefined);
  const result = spawnSync("bash", ["-c", guard.run], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Dispatch a fresh payment expiry run/);
});
