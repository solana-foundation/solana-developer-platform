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

/** Keep the public reasons independent of Zod's messages and internal issue metadata. */
function fieldReason(issue: z.core.$ZodIssue): FieldErrorReason {
  switch (issue.code) {
    case "too_small":
    case "too_big":
    case "invalid_format":
    case "invalid_type":
      return issue.code;
    case "custom":
      return issue.params?.reason === "invalid_address" ? "invalid_address" : "invalid_value";
    default:
      return "invalid_value";
  }
}

function fieldIssues(issue: z.core.$ZodIssue) {
  const path = issue.path.join(".") || "$";
  if (issue.code === "unrecognized_keys") {
    return issue.keys.map((key) => ({
      path: [...issue.path, key].join("."),
      reason: "unrecognized_key",
      message: "Unknown field",
    }));
  }
  return [{ path, reason: fieldReason(issue), message: issue.message }];
}

/** A short summary for people and every field failure for clients. */
export function invalidFields(error: z.ZodError): AppError {
  const errors = error.issues.flatMap(fieldIssues);
  const first = errors[0];
  const message = first
    ? `Invalid ${first.path === "$" ? "request" : first.path}. ${first.message}`
    : "Invalid request";
  return badRequest(message, { errors });
}

/** Checks that need resolved resources use the same contract as schema failures. */
export function invalidField(path: string, reason: FieldErrorReason, message: string): AppError {
  return badRequest(message, { errors: [{ path, reason, message }] });
}
