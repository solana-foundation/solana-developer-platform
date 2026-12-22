/**
 * Routine operator work run by the sdp-<env>-backoffice-ops Cloud Run job
 * (`scripts/backoffice-ops.ts`, dispatched by `.github/workflows/backoffice-mainnet-access.yml`),
 * kept apart from `incident-ops` so it never fires the incident page. Only what is allowlisted
 * here runs.
 *
 * Its output reaches the workflow's step summary, which is public (the repository is public), so
 * it returns only outcomes: never the requester, an email, the jurisdiction or the use case.
 */
import { parseArgs } from "node:util";
import { z } from "zod";
import { getDb } from "@/db/client";
import { adminAlertEmailsEnabled } from "@/services/admin-alerts/deliver";
import { runTermsNotice, termsNoticeOutcomeSchema } from "@/services/admin-alerts/enqueue";
import {
  changeEarnStrategyPause,
  earnPauseCommandSchema,
  earnPauseOutcomeSchema,
} from "@/services/earn/strategy-pause";
import {
  correctMainnetAccess,
  mainnetAccessCorrectionSchema,
  readMainnetAccessRow,
} from "@/services/mainnet-access.service";
import {
  paymentRequestExpiryOutcomeSchema,
  runPaymentRequestExpiryBackfill,
} from "@/services/payment-request-expiry-backfill";
import type { Env } from "@/types/env";

const USAGE = [
  "Usage: backoffice-ops mainnet-access <status|reset|set-country> --organization-id <id> [flags]",
  "       backoffice-ops payment-request-expiry <check|backfill>",
  "       backoffice-ops terms-notice <check|send>",
  "       backoffice-ops earn-strategy <pause|resume> --environment <env> --scope <id> [flags]",
].join("\n");

const mainnetAccessTool = z.literal("mainnet-access");
const commandSchema = z
  .discriminatedUnion("operation", [
    z.object({
      tool: mainnetAccessTool,
      operation: z.literal("status"),
      organizationId: z.string().trim().min(1),
    }),
    ...mainnetAccessCorrectionSchema.options.map((schema) =>
      schema.extend({ tool: mainnetAccessTool })
    ),
    ...earnPauseCommandSchema.options.map((schema) =>
      schema.extend({ tool: z.literal("earn-strategy") })
    ),
    z.strictObject({
      tool: z.literal("payment-request-expiry"),
      operation: paymentRequestExpiryOutcomeSchema.shape.operation,
    }),
    z.strictObject({
      tool: z.literal("terms-notice"),
      operation: termsNoticeOutcomeSchema.shape.operation,
    }),
  ])
  .transform(({ tool: _tool, ...command }) => command);

/** An allowlisted command ready to run. */
export type BackofficeCommand = z.infer<typeof commandSchema>;

function parseCommand(input: unknown): BackofficeCommand {
  const parsed = commandSchema.safeParse(input);
  if (!parsed.success) throw new Error(`${USAGE}\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/**
 * The command from `argv` (tool, action, flags). Throws with the usage line on anything not
 * allowlisted, so the job never runs an unknown tool or action.
 */
export function parseBackofficeCommand(argv: readonly string[]): BackofficeCommand {
  if (argv[0] === "earn-strategy") {
    const { values } = parseArgs({
      args: argv.slice(2),
      options: {
        environment: { type: "string" },
        scope: { type: "string" },
        operator: { type: "string" },
        reason: { type: "string" },
        "run-id": { type: "string" },
        "pause-run-id": { type: "string" },
      },
    });
    const { "run-id": runId, "pause-run-id": pauseRunId, ...fields } = values;
    const command = { ...fields, tool: argv[0], operation: argv[1], runId };
    return parseCommand(pauseRunId === undefined ? command : { ...command, pauseRunId });
  }
  if (argv[0] === "payment-request-expiry") {
    if (argv.length !== 2) throw new Error(USAGE);
    return parseCommand({ tool: argv[0], operation: argv[1] });
  }
  if (argv[0] === "terms-notice") {
    if (argv.length !== 2) throw new Error(USAGE);
    return parseCommand({ tool: argv[0], operation: `terms-${argv[1]}` });
  }
  const { positionals, values } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      "organization-id": { type: "string" },
      country: { type: "string" },
      operator: { type: "string" },
      reason: { type: "string" },
      ticket: { type: "string" },
    },
  });
  const [tool, operation, ...rest] = positionals;
  if (tool !== "mainnet-access" || rest.length > 0) throw new Error(USAGE);
  return parseCommand({
    tool,
    operation,
    organizationId: values["organization-id"],
    countryCode: values.country,
    operator: values.operator,
    reason: values.reason,
    ticket: values.ticket,
  });
}

/**
 * What the run prints: outcomes only, safe for a public log. Strict, so a field that is not named
 * here (a requester, an email, a jurisdiction) fails the run instead of reaching the log.
 */
const backofficeOutcomeSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    organizationId: z.string(),
    operation: z.literal("status"),
    requested: z.boolean(),
    requestedAt: z.string().nullable(),
    notified: z.boolean().nullable(),
    termsVersion: z.string().nullable(),
  }),
  z.strictObject({
    organizationId: z.string(),
    operation: z.enum(["reset", "set-country"]),
    requested: z.boolean(),
    operatorEmail: z.enum(["sent", "not_configured"]),
  }),
  paymentRequestExpiryOutcomeSchema,
  termsNoticeOutcomeSchema,
  earnPauseOutcomeSchema,
]);

/** Validated result that a back-office job may print. */
export type BackofficeOutcome = z.infer<typeof backofficeOutcomeSchema>;

/** Runs one allowlisted command and returns what may be printed. */
export async function runBackofficeCommand(
  env: Env,
  command: BackofficeCommand
): Promise<BackofficeOutcome> {
  if ("scope" in command) {
    return backofficeOutcomeSchema.parse(await changeEarnStrategyPause(env, command));
  }
  if (command.operation === "terms-check" || command.operation === "terms-send") {
    if (command.operation === "terms-send" && !adminAlertEmailsEnabled(env)) {
      throw new Error("This deployment sends no email, so it has no one to notify");
    }
    return backofficeOutcomeSchema.parse(await runTermsNotice(env, command.operation));
  }
  if (!("organizationId" in command)) {
    return backofficeOutcomeSchema.parse(
      await runPaymentRequestExpiryBackfill(getDb(env), command.operation)
    );
  }
  if (command.operation === "status") {
    const row = await readMainnetAccessRow(getDb(env), command.organizationId);
    return backofficeOutcomeSchema.parse({
      organizationId: command.organizationId,
      operation: "status",
      requested: row !== null,
      requestedAt: row?.requested_at ?? null,
      notified: row ? row.notified_at !== null : null,
      termsVersion: row?.terms_version ?? null,
    });
  }
  const result = await correctMainnetAccess(env, command);
  return backofficeOutcomeSchema.parse({
    organizationId: command.organizationId,
    operation: command.operation,
    requested: result.request !== null,
    operatorEmail: result.operatorEmail,
  });
}
