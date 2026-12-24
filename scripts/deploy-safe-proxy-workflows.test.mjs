import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const workflowsDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.github/workflows"
);
const ENVIRONMENTS = ["dev", "stage", "beta", "prod"];
const fileOf = (environment) => `deploy-safe-proxy-gcp-${environment}.yml`;
const textOf = (environment) =>
  fs.readFileSync(path.join(workflowsDir, fileOf(environment)), "utf8");
const workflowOf = (environment) => parse(textOf(environment));
const identityOf = (environment) => `SAFE_PROXY_${environment.toUpperCase()}_DEPLOY`;
const expression = (body) => ["$", "{{ ", body, " }}"].join("");
const stepsOf = (workflow) =>
  Object.entries(workflow.jobs).flatMap(([job, { steps }]) => steps.map((step) => ({ job, step })));
const runs = (step, pattern) => typeof step.run === "string" && pattern.test(step.run);

function clauses(condition) {
  assert.doesNotMatch(condition, /\|\|/, `condition has an alternative: ${condition}`);
  return condition.split("&&").map((clause) => clause.trim());
}

test("each Safe Proxy deploy signs in only as its own environment's deploy account", () => {
  for (const environment of ENVIRONMENTS) {
    const workflow = workflowOf(environment);
    const signIns = stepsOf(workflow).filter(
      ({ step }) =>
        typeof step.uses === "string" && step.uses.startsWith("google-github-actions/auth@")
    );
    assert.deepEqual(
      signIns.map(({ job, step }) => ({ job, with: step.with })),
      [
        {
          job: "deploy",
          with: {
            workload_identity_provider: expression(`vars.${identityOf(environment)}_WIF_PROVIDER`),
            service_account: expression(`vars.${identityOf(environment)}_SA`),
          },
        },
      ],
      environment
    );
    assert.doesNotMatch(textOf(environment), /(?<![A-Z_])(?:[A-Z]+_)?DEPLOY_(?:WIF_PROVIDER|SA)\b/);
    for (const other of ENVIRONMENTS.filter((name) => name !== environment)) {
      assert.ok(
        !JSON.stringify(workflow.jobs.deploy).includes(identityOf(other)),
        `${environment} names ${other}`
      );
    }
  }
});

test("no Safe Proxy deploy can be called from another workflow", () => {
  for (const environment of ENVIRONMENTS) {
    assert.equal("workflow_call" in workflowOf(environment).on, false, environment);
  }
  const workflowFiles = fs.readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name));
  // An empty scan cannot tell "covered" from "scanned nothing".
  assert.ok(workflowFiles.length > 20, `scanned only ${workflowFiles.length} workflow files`);
  for (const file of workflowFiles) {
    const text = fs.readFileSync(path.join(workflowsDir, file), "utf8");
    assert.doesNotMatch(text, /uses:\s*["']?[^\s"']*deploy-safe-proxy-gcp-/, file);
  }
});

test("each deploy runs only on main in this repository, and prod's in the production environment", () => {
  for (const environment of ENVIRONMENTS) {
    const deploy = workflowOf(environment).jobs.deploy;
    const gate = clauses(deploy.if);
    assert.ok(
      gate.includes("github.repository == 'solana-foundation/solana-developer-platform'"),
      environment
    );
    assert.ok(gate.includes("github.ref == 'refs/heads/main'"), environment);
  }
  assert.equal(workflowOf("prod").jobs.deploy.environment, "production");
});

test("each deploy changes only the service's image, to the digest it pushed", () => {
  for (const environment of ENVIRONMENTS) {
    assert.doesNotMatch(
      textOf(environment),
      /gcloud run (?:deploy|services replace)\b/,
      environment
    );
    const steps = workflowOf(environment).jobs.deploy.steps;
    const updates = steps.filter((step) => runs(step, /gcloud run services update(?=\s)/));
    assert.equal(updates.length, 1, environment);
    const command = updates[0].run
      .replace(/\\\n/g, " ")
      .split("\n")
      .find((line) => line.includes("gcloud run services update"))
      .trim()
      .split(/\s+/);
    assert.deepEqual(command.filter((token) => token.startsWith("--")).sort(), [
      "--image",
      "--project",
      "--region",
    ]);
    assert.match(command[command.indexOf("--image") + 1], /^"\$\{IMAGE\}"$/);

    const lines = steps.flatMap((step) =>
      typeof step.run === "string" ? step.run.split("\n") : []
    );
    const assignments = lines.filter((line) => /^\s*IMAGE=/.test(line));
    assert.equal(assignments.length, 1, environment);
    assert.match(assignments[0], /\.RepoDigests\b/);
    assert.ok(
      lines.some((line) => /^\s*echo "IMAGE=\$\{IMAGE\}" >> "\$\{GITHUB_ENV\}"$/.test(line)),
      environment
    );
  }
});

test("stage dispatches beta, and prod only under continuous prod deploy, after it deploys on a push", () => {
  const promote = workflowOf("stage").jobs.promote;
  assert.deepEqual([promote.needs].flat(), ["deploy"]);
  assert.ok(clauses(promote.if).includes("github.event_name == 'push'"));

  const dispatches = ENVIRONMENTS.flatMap((environment) =>
    stepsOf(workflowOf(environment))
      .filter(({ step }) => runs(step, /gh workflow run deploy-safe-proxy-gcp-/))
      .map(({ job, step }) => ({
        environment,
        job,
        target: step.run.match(/gcp-(\w+)\.yml/)[1],
        step,
      }))
  );
  assert.deepEqual(
    dispatches.map(({ environment, job, target }) => [environment, job, target]),
    [
      ["stage", "promote", "beta"],
      ["stage", "promote", "prod"],
    ]
  );
  for (const { step } of dispatches) {
    assert.match(step.run, /\s--ref main(?:\s|$)/);
    assert.match(step.run, /\s-f sha="\$\{GITHUB_SHA\}"(?:\s|$)/);
  }
  assert.ok(clauses(dispatches[1].step.if).includes("vars.CONTINUOUS_PROD_DEPLOY == 'true'"));
});

test("beta and prod check that the sha is a full commit on main before they build", () => {
  for (const environment of ["beta", "prod"]) {
    const workflow = workflowOf(environment);
    assert.equal(workflow.on.workflow_dispatch.inputs.sha.required, true);
    const deploy = workflow.jobs.deploy;
    assert.equal(deploy.env.DEPLOY_SHA, expression("inputs.sha"));
    const onMain = /^git merge-base --is-ancestor "\$\{DEPLOY_SHA\}" origin\/main$/m;
    const check = deploy.steps.findIndex((step) => runs(step, onMain));
    const build = deploy.steps.findIndex((step) => runs(step, /docker build/));
    assert.ok(check !== -1 && check < build, environment);
    const script = deploy.steps[check].run;
    assert.match(script, /^set -euo pipefail\n/);
    assert.match(script, /^\[\[ "\$\{DEPLOY_SHA\}" =~ \^\[0-9a-f\]\{40\}\$ \]\]$/m);
  }
});
