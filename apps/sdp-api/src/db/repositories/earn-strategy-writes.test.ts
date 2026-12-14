import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `earn_strategies` holds what Earn deposit admission reads (status, cluster,
 * TVL). Its writes are observation-stamped (migration 0278): each applies only
 * if no stored data was read later, so a slow provider read can never move a
 * row back to older data. That holds only while every write goes through the
 * guarded statements in `earn.repository.postgres.ts`.
 */
const SRC = path.resolve(import.meta.dirname, "../..");
const REPOSITORY = path.join(SRC, "db/repositories/earn.repository.postgres.ts");
const WRITE = /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+earn_strategies\b/i;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

/** Each write statement in the repository, from its verb to the end of its SQL. */
function writeStatements(source: string): string[] {
  const statements: string[] = [];
  const pattern =
    /UPDATE\s+earn_strategies\b|ON CONFLICT \(provider, provider_reference, environment\)/g;
  for (const match of source.matchAll(pattern)) {
    const start = match.index ?? 0;
    const rest = source.slice(start);
    const end = rest.search(/RETURNING|`;/);
    statements.push(end === -1 ? rest : rest.slice(0, end));
  }
  return statements;
}

describe("earn_strategies write path", () => {
  it("is written only by the Earn repository", () => {
    const writers = sourceFiles(SRC)
      .filter((file) => WRITE.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(SRC, file));
    expect(writers).toEqual([path.relative(SRC, REPOSITORY)]);
  });

  it("guards every figure write on metrics_observed_at and every status write on catalogue_observed_at", () => {
    const statements = writeStatements(readFileSync(REPOSITORY, "utf8"));
    expect(statements.length).toBeGreaterThanOrEqual(4);
    for (const statement of statements) {
      // A comparison against the stored stamp, not merely a mention of it.
      if (/\b(current_apy|risk_metadata)\s*=/.test(statement)) {
        expect(statement).toMatch(
          /metrics_observed_at\s+(IS NULL|<=)|\$\{CATALOGUE_FIGURES_FRESH_SQL\}/
        );
      }
      if (/\bstatus\s*=\s*(CASE|'deprecated')/.test(statement)) {
        expect(statement).toMatch(/catalogue_observed_at\s+(IS NULL|<=|>=)/);
      }
    }
  });
});
