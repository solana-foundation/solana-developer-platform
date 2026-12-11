import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { BREAKING_DIRECTIVE, SQL_DIR } from "./check-migration-compat.mjs";

// A pull request with a breaking migration merges only once prod serves the
// commit its squash will sit on, so the prod deploy can order the migration
// after that commit. Pull request heads are read as git data, never run.

export const STATUS_CONTEXT = "Breaking migration merge guard";
const MAIN = "main";
const HEALTH_URL = "https://sdp-api.solana.com/health/ready";
const SHA = /^[0-9a-f]{40}$/;
const DESCRIPTION_LIMIT = 140;

const git = (args) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const isAncestor = (ancestor, descendant) => {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
      stdio: "ignore",
    });
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
};

const short = (sha) => sha.slice(0, 7);

async function github(path, { method = "GET", body } = {}) {
  const response = await fetch(
    `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${path}`,
    {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }
  );
  if (!response.ok) {
    throw new Error(`GitHub ${method} ${path} failed: ${response.status} ${await response.text()}`);
  }
  return response.json();
}

async function openPullRequestsIntoMain() {
  const pulls = [];
  for (let page = 1; ; page++) {
    const batch = await github(`/pulls?state=open&base=${MAIN}&per_page=100&page=${page}`);
    pulls.push(...batch.map((pull) => pull.number));
    if (batch.length < 100) return pulls;
  }
}

// Fetches main and the pull request head as data and returns the head commit
// that was fetched, so the status lands on exactly the commit evaluated.
function fetchPullRequest(number) {
  git([
    "fetch",
    "--no-tags",
    "--quiet",
    "origin",
    `+refs/heads/${MAIN}:refs/remotes/origin/${MAIN}`,
    `+refs/pull/${number}/head:refs/guard/pull/${number}`,
  ]);
  return {
    head: git(["rev-parse", `refs/guard/pull/${number}^{commit}`]),
    mainTip: git(["rev-parse", `refs/remotes/origin/${MAIN}^{commit}`]),
  };
}

// The same rule the prod deploy applies: a migration file this change adds or
// edits that carries the breaking directive.
function breakingMigrations(mainTip, head) {
  const mergeBase = git(["merge-base", mainTip, head]);
  const changed = git([
    "diff",
    "--name-only",
    "--no-renames",
    "--diff-filter=AM",
    mergeBase,
    head,
    "--",
    SQL_DIR,
  ])
    .split("\n")
    .filter(Boolean);
  return changed.filter((file) => BREAKING_DIRECTIVE.test(git(["show", `${head}:${file}`])));
}

// Reads the commit prod serves from the endpoint the prod deploy orders
// breaking migrations against. Unreadable means no answer, never a pass.
async function readServingCommit() {
  const failures = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { commit } = await response.json();
      if (typeof commit !== "string" || !SHA.test(commit)) {
        throw new Error(`no 40-character commit in the response (${String(commit)})`);
      }
      git(["cat-file", "-e", `${commit}^{commit}`]);
      return { kind: "read", commit };
    } catch (error) {
      failures.push(`attempt ${attempt}: ${error.message}`);
    }
    if (attempt < 3) await sleep(10_000);
  }
  return { kind: "unreadable", reason: failures.join("; ") };
}

export async function evaluate(pull, { head, mainTip }, serving) {
  const { number } = pull;
  const migrations = breakingMigrations(mainTip, head);
  if (migrations.length === 0) return { state: "not-applicable", number, head };
  if (pull.base.ref !== MAIN) {
    return { state: "off-main", number, head, migrations, base: pull.base.ref };
  }
  if (!isAncestor(mainTip, head)) {
    return { state: "behind", number, head, migrations, required: mainTip };
  }
  const prod = await serving();
  if (prod.kind === "unreadable") {
    return { state: "error", number, head, migrations, required: mainTip, reason: prod.reason };
  }
  return isAncestor(mainTip, prod.commit)
    ? { state: "ready", number, head, migrations, required: mainTip, serving: prod.commit }
    : { state: "waiting", number, head, migrations, required: mainTip, serving: prod.commit };
}

export function report(result) {
  switch (result.state) {
    case "closed":
      return null;
    case "not-applicable":
      return {
        state: "success",
        description: "No breaking migration",
        detail: "No breaking migration.",
      };
    case "ready":
      return {
        state: "success",
        description: `Prod serves ${short(result.required)}, the commit this merge sits on`,
        detail: `${result.migrations.join(", ")}: prod serves ${result.serving}, which includes ${result.required}.`,
      };
    case "off-main":
      return {
        state: "failure",
        description: `Breaking migration targets ${result.base}; it merges into ${MAIN} once prod serves ${MAIN}`,
        detail: `${result.migrations.join(", ")} is marked breaking and this pull request targets ${result.base}. Once it targets ${MAIN}, it merges when prod serves the ${MAIN} commit it sits on.`,
      };
    case "behind":
      return {
        state: "failure",
        description: `Rebase onto ${MAIN} (${short(result.required)}): ${result.migrations.join(", ")}`,
        detail: `${result.migrations.join(", ")} is marked breaking, so this pull request must sit on the current ${MAIN} tip ${result.required} before it can merge. Rebase it onto ${MAIN}.`,
      };
    case "waiting":
      return {
        state: "failure",
        description: `Waits for prod to serve ${short(result.required)} (serves ${short(result.serving)}): ${result.migrations.join(", ")}`,
        detail: `${result.migrations.join(", ")} is marked breaking, so it merges only once prod serves ${result.required}, the ${MAIN} commit its squash sits on. Prod serves ${result.serving}. Deploy ${result.required} to prod first; this check re-runs when a prod deploy completes.`,
      };
    case "error":
      return {
        state: "error",
        description: `Cannot read the commit prod serves: ${result.migrations.join(", ")}`,
        detail: `${result.migrations.join(", ")} is marked breaking, and the commit prod serves could not be read (${result.reason}), so this pull request waits. Re-run this check once prod answers.`,
      };
    default:
      throw new Error(`unknown guard state ${JSON.stringify(result)}`);
  }
}

async function publish(result) {
  const outcome = report(result);
  if (outcome === null) {
    console.log(`#${result.number} is no longer open.`);
    return;
  }
  const line = `#${result.number} (${result.head}): ${outcome.state} — ${outcome.detail}`;
  console.log(line);
  await github(`/statuses/${result.head}`, {
    method: "POST",
    body: {
      state: outcome.state,
      context: STATUS_CONTEXT,
      description: outcome.description.slice(0, DESCRIPTION_LIMIT),
      target_url: `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`,
    },
  });
}

async function evaluatePullRequest(number, serving, { onFetched }) {
  const pull = await github(`/pulls/${number}`);
  if (pull.state !== "open") return { state: "closed", number };
  const fetched = fetchPullRequest(number);
  await onFetched(fetched.head);
  return evaluate(pull, fetched, serving);
}

// A pending status is one a run posted and never finished, so only a success
// counts as settled.
export function guardSucceeded(combinedStatus) {
  return combinedStatus.statuses.some(
    (status) => status.context === STATUS_CONTEXT && status.state === "success"
  );
}

async function hasGuardSuccess(head) {
  return guardSucceeded(await github(`/commits/${head}/status`));
}

const markPending = (head) =>
  github(`/statuses/${head}`, {
    method: "POST",
    body: {
      state: "pending",
      context: STATUS_CONTEXT,
      description: "Checking for a breaking migration",
    },
  });

// Prod is read once per run and shared, so every pull request in a sweep is
// judged against the same serving commit.
function servingOnce() {
  let read;
  return () => {
    read ??= readServingCommit();
    return read;
  };
}

async function main([mode, argument]) {
  switch (mode) {
    case "pull-request": {
      if (!/^[1-9]\d*$/.test(argument ?? "")) throw new Error("usage: pull-request <number>");
      const result = await evaluatePullRequest(Number(argument), servingOnce(), {
        onFetched: markPending,
      });
      await publish(result);
      return;
    }
    case "open": {
      // Pull requests without a breaking migration keep a success their own
      // run posted, and get one whenever they have none yet; a failure on one
      // pull request does not stop the sweep.
      const serving = servingOnce();
      const failures = [];
      for (const number of await openPullRequestsIntoMain()) {
        try {
          const result = await evaluatePullRequest(number, serving, { onFetched: async () => {} });
          if (result.state !== "not-applicable" || !(await hasGuardSuccess(result.head))) {
            await publish(result);
          }
        } catch (error) {
          failures.push(`#${number}: ${error.message}`);
        }
      }
      if (failures.length > 0) throw new Error(`could not re-evaluate:\n${failures.join("\n")}`);
      return;
    }
    default:
      throw new Error("usage: check-breaking-migration-merge.mjs pull-request <number> | open");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
