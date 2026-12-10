import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  evaluate,
  guardSucceeded,
  report,
  STATUS_CONTEXT,
} from "./check-breaking-migration-merge.mjs";
import { SQL_DIR } from "./check-migration-compat.mjs";

const git = (cwd, ...args) =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    { cwd, encoding: "utf8" }
  ).trim();

// before -> mainTip -> after on main; `breaking` and `plain` branch off mainTip.
// The guard reads git from its working directory, so the suite runs inside the repo.
const dir = mkdtempSync(join(tmpdir(), "merge-guard-"));
git(dir, "init", "-q");
const commit = (message, files) => {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
};
const before = commit("init", { [`${SQL_DIR}0001_init.sql`]: "CREATE TABLE legacy (id int);\n" });
const mainTip = commit("main tip", { "app.txt": "reads nothing\n" });
const after = commit("after", { "app.txt": "reads nothing, faster\n" });
git(dir, "checkout", "-q", "-b", "breaking", mainTip);
const breaking = commit("drop legacy", {
  [`${SQL_DIR}0002_drop.sql`]: "-- sdp:migration-compat: breaking\nDROP TABLE legacy;\n",
});
git(dir, "checkout", "-q", "-b", "plain", mainTip);
const plain = commit("add column", {
  [`${SQL_DIR}0002_add.sql`]: "ALTER TABLE legacy ADD COLUMN b TEXT;\n",
});
process.chdir(dir);

const pull = (number, ref = "main") => ({ number, base: { ref } });
const serves = (commit) => async () => ({ kind: "read", commit });
const prodNeverRead = async () => {
  throw new Error("prod was read");
};
const migrations = [`${SQL_DIR}0002_drop.sql`];

test("a pull request with no breaking migration is not applicable and never reads prod", async () => {
  const result = await evaluate(pull(1), { head: plain, mainTip }, prodNeverRead);
  assert.deepEqual(result, { state: "not-applicable", number: 1, head: plain });
  assert.equal(report(result).state, "success");
});

test("a breaking migration is ready only once prod serves main's tip or a descendant", async () => {
  const fetched = { head: breaking, mainTip };
  const base = { number: 2, head: breaking, migrations, required: mainTip };
  for (const serving of [mainTip, after]) {
    const result = await evaluate(pull(2), fetched, serves(serving));
    assert.deepEqual(result, { state: "ready", ...base, serving });
    assert.equal(report(result).state, "success");
  }
  const waiting = await evaluate(pull(2), fetched, serves(before));
  assert.deepEqual(waiting, { state: "waiting", ...base, serving: before });
  assert.equal(report(waiting).state, "failure");
});

test("an unreadable prod reports an error, never success", async () => {
  const result = await evaluate(pull(3), { head: breaking, mainTip }, async () => ({
    kind: "unreadable",
    reason: "attempt 1: HTTP 503",
  }));
  assert.deepEqual(result, {
    state: "error",
    number: 3,
    head: breaking,
    migrations,
    required: mainTip,
    reason: "attempt 1: HTTP 503",
  });
  assert.equal(report(result).state, "error");
});

test("a breaking migration targeting a branch other than main fails without reading prod", async () => {
  const result = await evaluate(pull(4, "feature"), { head: breaking, mainTip }, prodNeverRead);
  assert.deepEqual(result, {
    state: "off-main",
    number: 4,
    head: breaking,
    migrations,
    base: "feature",
  });
  assert.equal(report(result).state, "failure");
});

test("a breaking migration whose head lacks main's tip fails as behind without reading prod", async () => {
  // main moved on to `after` since `breaking` branched off `mainTip`.
  const result = await evaluate(pull(6), { head: breaking, mainTip: after }, prodNeverRead);
  assert.deepEqual(result, {
    state: "behind",
    number: 6,
    head: breaking,
    migrations,
    required: after,
  });
  assert.equal(report(result).state, "failure");
});

test("an unknown state is refused instead of reported", () => {
  assert.throws(() => report({ state: "merged", number: 5 }), /unknown guard state/);
});

test("a sweep settles only on the guard's success, so an interrupted run's pending is redone", () => {
  const combined = (state) => ({ statuses: [{ context: STATUS_CONTEXT, state }] });
  assert.equal(guardSucceeded(combined("pending")), false);
  assert.equal(guardSucceeded(combined("success")), true);
});
