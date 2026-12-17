import { createHash } from "node:crypto";
import { z } from "zod";
import {
  postSlackMessage,
  SLACK_COLORS,
  slackMessage,
  webhookUrlSchema,
} from "@/services/slack-webhook";
import type { Env } from "@/types/env";
import type { RedemptionReleaseRecoveryInput } from "./redemption-release-recovery";

const repository = "solana-foundation/solana-developer-platform";
const actor = z.object({
  id: z.number().int().positive(),
  login: z.string().min(1),
  type: z.literal("User"),
});

/** Bind every reviewed field to the workflow run. The parser fixes field order. */
export function recoveryReviewRequest(input: RedemptionReleaseRecoveryInput) {
  const request = JSON.stringify(input);
  return { request, digest: createHash("sha256").update(request).digest("hex") };
}

/** Verify the executor's own GitHub credential and the independent environment review. */
export async function verifyRecoveryApproval(
  input: RedemptionReleaseRecoveryInput,
  runId: string,
  token: string
) {
  if (!/^\d+$/.test(runId) || !token.trim())
    throw new Error("Missing GitHub recovery approval credentials");
  const read = async (path: string): Promise<unknown> => {
    const response = await fetch(`https://api.github.com/${path}`, {
      headers: {
        authorization: `Bearer ${token.trim()}`,
        accept: "application/vnd.github+json",
      },
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    if (!response.ok)
      throw new Error(`GitHub recovery approval lookup returned ${response.status}`);
    return response.json();
  };
  const path = `repos/${repository}/actions/runs/${runId}`;
  const [user, record, history] = await Promise.all([
    read("user"),
    read(path),
    read(`${path}/approvals`),
  ]);
  const operator = actor.parse(user);
  const run = z
    .object({
      actor,
      triggering_actor: actor,
      event: z.literal("workflow_dispatch"),
      head_branch: z.literal("main"),
      head_repository: z.object({ full_name: z.literal(repository) }),
      run_attempt: z.literal(1),
      path: z.literal(".github/workflows/approve-earn-redemption-recovery.yml"),
      status: z.literal("completed"),
      conclusion: z.literal("success"),
      display_title: z.string(),
      head_sha: z.string().regex(/^[0-9a-f]{40}$/),
      created_at: z.iso.datetime(),
    })
    .parse(record);
  const age = Date.now() - Date.parse(run.created_at);
  if (
    operator.id !== run.actor.id ||
    operator.id !== run.triggering_actor.id ||
    age < 0 ||
    age > 86_400_000 ||
    run.display_title !== `Earn redemption recovery ${recoveryReviewRequest(input).digest}`
  )
    throw new Error("Approval must cover this operator and exact recovery within the last day");
  // A tag called main can share head_branch; only trust workflow code in main's history.
  z.object({ status: z.enum(["ahead", "identical"]) }).parse(
    await read(`repos/${repository}/compare/${run.head_sha}...main`)
  );
  const reviews = z
    .array(
      z.object({
        state: z.string(),
        user: actor,
        environments: z.array(z.object({ name: z.string() })),
      })
    )
    .parse(history);
  const review = reviews.find(
    (r) =>
      r.state === "approved" &&
      r.user.id !== operator.id &&
      r.environments.some((e) => e.name === "release-production")
  );
  if (!review)
    throw new Error("A different release-production reviewer must approve this recovery");
  return {
    operator: operator.login,
    operatorId: operator.id,
    approver: review.user.login,
    approverId: review.user.id,
    approvalRun: runId,
  };
}

/** Delivery gates the privileged write, including runs from an operator shell. */
export async function alertRecoveryUse(
  env: Env,
  input: RedemptionReleaseRecoveryInput,
  approval: Awaited<ReturnType<typeof verifyRecoveryApproval>> | null
) {
  const url = webhookUrlSchema.safeParse(env.SLACK_ALERT_WEBHOOK_URL);
  if (!url.success) throw new Error("The on-call recovery alert webhook is unavailable");
  const review = approval
    ? `Operator ${approval.operator}, reviewer ${approval.approver}. https://github.com/${repository}/actions/runs/${approval.approvalRun}`
    : "Identity or approval verification failed.";
  const message = `Earn redemption recovery in ${input.environment} for ${input.operationId}. ${review}`;
  await postSlackMessage(
    url.data,
    slackMessage(message, SLACK_COLORS.reset, [
      { type: "section", text: { type: "plain_text", text: message } },
    ])
  );
}
