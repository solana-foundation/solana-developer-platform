import { afterEach, describe, expect, it, vi } from "vitest";
import { recoveryReviewRequest, verifyRecoveryApproval } from "./redemption-release-approval";
import type { RedemptionReleaseRecoveryInput } from "./redemption-release-recovery";

const input: RedemptionReleaseRecoveryInput = {
  organizationId: "org",
  projectId: "project",
  environment: "sandbox",
  operationId: "operation",
  transactionId: "build",
  attemptId: "attempt",
  signature: "signature",
  reason: "verified",
  ticket: "ticket",
  evidence: "https://example.test/evidence",
  attestation: "verified_current_redemption_release",
};
const operator = { id: 11, login: "requester", type: "User" };
const reviewer = { id: 12, login: "reviewer", type: "User" };
function setup(
  change: {
    user?: typeof operator;
    approver?: typeof operator;
    environment?: string;
    title?: string;
    ancestry?: string;
    age?: number;
  } = {}
) {
  vi.stubGlobal("fetch", async (url: string) => {
    let result: unknown;
    if (url.endsWith("/user")) result = change.user ?? operator;
    else if (url.includes("/compare/")) result = { status: change.ancestry ?? "ahead" };
    else if (url.endsWith("/approvals"))
      result = [
        {
          state: "approved",
          user: change.approver ?? reviewer,
          environments: [{ name: change.environment ?? "release-production" }],
        },
      ];
    else
      result = {
        actor: operator,
        triggering_actor: operator,
        event: "workflow_dispatch",
        head_branch: "main",
        head_repository: { full_name: "solana-foundation/solana-developer-platform" },
        run_attempt: 1,
        path: ".github/workflows/approve-earn-redemption-recovery.yml",
        status: "completed",
        conclusion: "success",
        display_title:
          change.title ?? `Earn redemption recovery ${recoveryReviewRequest(input).digest}`,
        head_sha: "a".repeat(40),
        created_at: new Date(Date.now() - (change.age ?? 1000)).toISOString(),
      };
    return Response.json(result);
  });
}
afterEach(() => vi.unstubAllGlobals());
describe("recovery approval", () => {
  it("binds the authenticated dispatcher and independent environment reviewer to the reviewed fields", async () => {
    setup();
    expect(await verifyRecoveryApproval(input, "123", "fixture")).toEqual({
      operator: "requester",
      operatorId: 11,
      approver: "reviewer",
      approverId: 12,
      approvalRun: "123",
    });
    await expect(
      verifyRecoveryApproval({ ...input, attemptId: "different" }, "123", "fixture")
    ).rejects.toThrow();
  });
  it.each([
    { user: reviewer },
    { approver: operator },
    { environment: "dev" },
    { ancestry: "diverged" },
    { age: 86_401_000 },
  ])("refuses an untrusted review %j", async (change) => {
    setup(change);
    await expect(verifyRecoveryApproval(input, "123", "fixture")).rejects.toThrow();
  });
});
