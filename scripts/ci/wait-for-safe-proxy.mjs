// An sdp-api deploy waits here, before it changes anything, until Safe Proxy in the same
// environment serves a commit that contains the latest commit that changed Safe Proxy.
// Runs on a bare runner with no installed dependencies: node built-ins, git, gcloud and crane.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Exactly the push path filter of deploy-safe-proxy-gcp-stage.yml (and dev's, which matches),
// minus the workflow file itself. The script tests fail when the two drift apart.
export const SAFE_PROXY_PATHS = Object.freeze([
  "apps/sdp-safe-proxy/**",
  "packages/sdp-metadata-server/**",
  "packages/sdp-redaction/**",
  "packages/sdp-types/**",
  "patches/**",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json",
]);

// Safe Proxy's deploy job times out at 20 minutes, so a deploy that is under way lands inside this.
export const WAIT_TIMEOUT_MS = 25 * 60 * 1000;
export const POLL_INTERVAL_MS = 30 * 1000;
export const MAINLINE_REF = "origin/main";

const COMMIT_SHA = /^[0-9a-f]{40}$/;

// Glob magic gives "**" the same meaning it has in a GitHub Actions path filter.
export function pathspecsOf(paths) {
  return paths.map((path) => `:(glob)${path}`);
}

export function safeProxyImagePrefix({ region, projectId, repo }) {
  return `${region}-docker.pkg.dev/${projectId}/${repo}/sdp-safe-proxy@`;
}

export function servingRevisionOf(service) {
  const serving = (service?.status?.traffic ?? []).filter((target) => (target.percent ?? 0) > 0);
  if (serving.length !== 1) {
    return { ok: false, reason: `traffic is on ${serving.length} revisions, not exactly one` };
  }
  const revision = serving[0].revisionName ?? "";
  if (revision === "") {
    return { ok: false, reason: "the serving traffic target has no resolved revisionName" };
  }
  return { ok: true, revision };
}

export function buildShaOf(imageConfig) {
  const entry = (imageConfig?.config?.Env ?? []).find((variable) =>
    variable.startsWith("SDP_BUILD_SHA=")
  );
  const sha = entry?.slice("SDP_BUILD_SHA=".length).trim() ?? "";
  return COMMIT_SHA.test(sha) ? sha : null;
}

// observation: { kind: "serving", serving, includesRequired } | { kind: "unreadable", reason }
export function decide({ required, onMainline, observation, elapsedMs, timeoutMs }) {
  if (!onMainline) {
    return {
      action: "fail",
      message: `${required}, the latest commit that changed Safe Proxy, is not on ${MAINLINE_REF}, and Safe Proxy deploys only from main. Merge it to main and deploy Safe Proxy first.`,
    };
  }
  switch (observation.kind) {
    case "unreadable":
      return {
        action: "fail",
        message: `Could not read the commit Safe Proxy serves, so this deploy cannot be ordered after ${required}: ${observation.reason}`,
      };
    case "serving":
      if (observation.includesRequired) {
        return {
          action: "pass",
          message: `Safe Proxy serves ${observation.serving}, which contains ${required}, the latest commit that changed Safe Proxy.`,
        };
      }
      if (elapsedMs >= timeoutMs) {
        return {
          action: "fail",
          message: `Safe Proxy still serves ${observation.serving}, which does not contain ${required}, the latest commit that changed Safe Proxy, after ${Math.round(timeoutMs / 60000)} minutes. Deploy Safe Proxy to this environment, then re-run this deploy.`,
        };
      }
      return {
        action: "wait",
        message: `Safe Proxy serves ${observation.serving}, which does not contain ${required} yet; checking again.`,
      };
    default:
      throw new Error(`unknown observation ${JSON.stringify(observation)}`);
  }
}

export async function waitForSafeProxy({
  required,
  onMainline,
  observe,
  now,
  sleep,
  log,
  timeoutMs = WAIT_TIMEOUT_MS,
  intervalMs = POLL_INTERVAL_MS,
}) {
  const startedAt = now();
  for (;;) {
    const observation = onMainline ? observe() : null;
    const decision = decide({
      required,
      onMainline,
      observation,
      elapsedMs: now() - startedAt,
      timeoutMs,
    });
    log(decision);
    if (decision.action !== "wait") {
      return decision;
    }
    await sleep(intervalMs);
  }
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (result.error) {
    throw new Error(`${command} could not start: ${result.error.message}`);
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr.trim() };
}

function output(command, args) {
  const result = run(command, args);
  if (result.status !== 0) {
    throw new Error(`${command} ${args[0]} ${args[1] ?? ""} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function isAncestor(ancestor, descendant) {
  const result = run("git", ["merge-base", "--is-ancestor", ancestor, descendant]);
  if (result.status === 0 || result.status === 1) {
    return result.status === 0;
  }
  throw new Error(`git merge-base failed for ${ancestor} and ${descendant}: ${result.stderr}`);
}

function hasCommit(sha) {
  return run("git", ["cat-file", "-e", `${sha}^{commit}`]).status === 0;
}

function readInputs(env) {
  const names = [
    "DEPLOY_SHA",
    "SAFE_PROXY_PROJECT_ID",
    "SAFE_PROXY_REGION",
    "SAFE_PROXY_SERVICE",
    "SAFE_PROXY_REPO",
  ];
  const missing = names.filter((name) => (env[name] ?? "") === "");
  if (missing.length > 0) {
    throw new Error(`missing inputs: ${missing.join(", ")}`);
  }
  if (!COMMIT_SHA.test(env.DEPLOY_SHA)) {
    throw new Error("DEPLOY_SHA must be a lowercase 40-character Git SHA.");
  }
  return {
    deploySha: env.DEPLOY_SHA,
    projectId: env.SAFE_PROXY_PROJECT_ID,
    region: env.SAFE_PROXY_REGION,
    service: env.SAFE_PROXY_SERVICE,
    repo: env.SAFE_PROXY_REPO,
  };
}

function requiredCommit(deploySha) {
  if (output("git", ["rev-parse", "--is-shallow-repository"]) !== "false") {
    throw new Error("the checkout is shallow; check out with fetch-depth: 0.");
  }
  if (!hasCommit(deploySha)) {
    throw new Error(`${deploySha} is not in this checkout's history.`);
  }
  const required = output("git", [
    "log",
    "-1",
    "--format=%H",
    deploySha,
    "--",
    ...pathspecsOf(SAFE_PROXY_PATHS),
  ]);
  if (!COMMIT_SHA.test(required)) {
    throw new Error(`no commit in ${deploySha}'s history changed Safe Proxy.`);
  }
  return required;
}

function observeSafeProxy({ projectId, region, service, repo }, required) {
  const where = ["--region", region, "--project", projectId];
  try {
    const revision = servingRevisionOf(
      JSON.parse(
        output("gcloud", ["run", "services", "describe", service, ...where, "--format=json"])
      )
    );
    if (!revision.ok) {
      return { kind: "unreadable", reason: `${service}: ${revision.reason}.` };
    }
    const image = output("gcloud", [
      "run",
      "revisions",
      "describe",
      revision.revision,
      ...where,
      "--format=value(status.imageDigest)",
    ]);
    if (image === "") {
      return { kind: "unreadable", reason: `${revision.revision} records no image digest.` };
    }
    if (!image.startsWith(safeProxyImagePrefix({ region, projectId, repo }))) {
      return {
        kind: "unreadable",
        reason: `${service} serves ${image} from outside ${repo}, so no Safe Proxy build serves there yet. Deploy Safe Proxy to this environment first.`,
      };
    }
    const serving = buildShaOf(JSON.parse(output("crane", ["config", image])));
    if (serving === null) {
      return { kind: "unreadable", reason: `${image} records no SDP_BUILD_SHA.` };
    }
    if (!hasCommit(serving)) {
      // Safe Proxy can serve a main commit pushed after this job checked out.
      run("git", ["fetch", "--quiet", "--no-tags", "origin", serving]);
    }
    if (!hasCommit(serving)) {
      return {
        kind: "unreadable",
        reason: `${serving}, which ${image} was built from, is not in history.`,
      };
    }
    return { kind: "serving", serving, includesRequired: isAncestor(required, serving) };
  } catch (error) {
    return { kind: "unreadable", reason: error.message };
  }
}

async function main() {
  const { env } = process;
  const inputs = readInputs(env);
  const required = requiredCommit(inputs.deploySha);
  const decision = await waitForSafeProxy({
    required,
    onMainline: isAncestor(required, MAINLINE_REF),
    observe: () => observeSafeProxy(inputs, required),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: ({ message }) => console.log(message),
  });
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${decision.message}\n`);
  }
  if (decision.action === "fail") {
    console.log(`::error::${decision.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
