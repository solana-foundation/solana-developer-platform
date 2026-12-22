import type { z } from "zod";
import { type AppError, badRequest } from "@/lib/errors";

export const FIELD_ERROR_REASONS = [
  "invalid_address",
  "invalid_signing_address",
  "invalid_format",
  "invalid_type",
  "invalid_value",
  "too_big",
  "too_small",
  "too_precise",
  "out_of_range",
  "unrecognized_key",
] as const;
type FieldErrorReason = (typeof FIELD_ERROR_REASONS)[number];
interface FieldIssue {
  path: string;
  reason: FieldErrorReason;
  message: string;
}

/** Keep the public reasons independent of Zod's messages and internal issue metadata. */
const ISSUE_REASONS = {
  too_small: "too_small",
  too_big: "too_big",
  invalid_format: "invalid_format",
  invalid_type: "invalid_type",
  invalid_value: "invalid_value",
  invalid_key: "invalid_value",
  invalid_element: "invalid_value",
  invalid_union: "invalid_value",
  not_multiple_of: "invalid_value",
  custom: "invalid_value",
} as const satisfies Record<
  Exclude<z.core.$ZodIssue["code"], "unrecognized_keys">,
  FieldErrorReason
>;

/**
 * Strict object alternatives report the supplied keys they don't recognize.
 * Only expand a branch when its nested failures identify one of those keys.
 * An empty or ambiguous choice keeps the union's own guidance.
 */
function matchingBranch(issue: z.core.$ZodIssueInvalidUnion) {
  const supplied = new Set<PropertyKey>();
  for (const branch of issue.errors) {
    for (const child of branch) {
      if (child.code === "unrecognized_keys" && child.path.length === 0) {
        for (const key of child.keys) supplied.add(key);
      }
    }
  }
  const matches = issue.errors.filter((branch) => branch.some(({ path }) => supplied.has(path[0])));
  return matches.length === 1 ? matches[0] : undefined;
}

function fieldIssues(issue: z.core.$ZodIssue): FieldIssue[] {
  if (issue.code === "invalid_union") {
    const branch = matchingBranch(issue);
    if (branch) {
      return branch.flatMap((child) =>
        fieldIssues({ ...child, path: [...issue.path, ...child.path] })
      );
    }
  }
  if (issue.code === "unrecognized_keys") {
    return issue.keys.map((key) => ({
      path: [...issue.path, key].join("."),
      reason: "unrecognized_key",
      message: "Unknown field",
    }));
  }
  const path = issue.path.length === 0 ? "$" : issue.path.join(".");
  const reason =
    issue.code === "custom" && issue.params?.reason === "invalid_address"
      ? "invalid_address"
      : ISSUE_REASONS[issue.code];
  return [{ path, reason, message: issue.message }];
}

/** A short summary for people and every field failure for clients. */
export function invalidFields(error: z.ZodError): AppError {
  const errors = error.issues.flatMap(fieldIssues);
  const [first] = errors;
  if (!first) throw new Error("Expected at least one validation issue");
  const message = `Invalid ${first.path === "$" ? "request" : first.path}. ${first.message}`;
  return badRequest(message, { errors });
}

/** Checks that need resolved resources use the same contract as schema failures. */
export function invalidField(path: string, reason: FieldErrorReason, message: string): AppError {
  return badRequest(message, { errors: [{ path, reason, message }] });
}
