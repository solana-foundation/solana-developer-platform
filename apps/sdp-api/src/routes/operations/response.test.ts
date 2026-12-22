import { OPERATION_FEATURES_HEADER } from "@sdp/types/operations";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { Env } from "@/types/env";
import { operationReplayBody } from "./response";

const STORED = JSON.stringify({
  data: {
    operation: {
      id: "op-1",
      intent: {
        kind: "earn.withdraw",
        positionId: "position-1",
        payoutMint: "usdt",
        payoutSlippageBps: 2,
      },
      terms: { estimate: null, payout: { swapInput: { mint: "usdc", value: "9.99999" } } },
      result: {
        settledAmount: null,
        settledPayout: { mint: "usdt", value: "9.98" },
        movementId: "payout-movement",
        requestAmount: { mint: "usdc", value: "10" },
      },
    },
  },
  meta: { requestId: "req-1", timestamp: "2026-12-16T00:00:00.000Z" },
});

/** Replay `STORED` for a dashboard session or an API key, with the given features header. */
async function replayed(
  auth: "clerk" | "api_key",
  features?: string,
  stored: string = STORED
): Promise<unknown> {
  const app = new Hono<{ Bindings: Env }>();
  app.get("/", (c) => {
    if (auth === "clerk")
      c.set("clerk", {
        userId: "user-1",
        organizationId: "org-1",
        role: "admin",
        clerkUserId: "user_clerk",
        clerkOrgId: "org_clerk",
        email: null,
        orgSlug: null,
      });
    else
      c.set("apiKey", {
        id: "key-1",
        organizationId: "org-1",
        projectId: "project-1",
        environment: "sandbox",
        walletAccess: { scope: "all" },
        grants: [],
      });
    return c.text(operationReplayBody(c, stored));
  });
  const response = await app.request(
    "/",
    features === undefined ? {} : { headers: { [OPERATION_FEATURES_HEADER]: features } }
  );
  return JSON.parse(await response.text());
}

describe("operationReplayBody", () => {
  it("drops the payout swap's fields for a dashboard retry that no longer asks for them", async () => {
    const body = await replayed("clerk", "custody-deadline");
    expect(body).toEqual({
      data: {
        operation: {
          id: "op-1",
          intent: { kind: "earn.withdraw", positionId: "position-1" },
          terms: { estimate: null },
          result: { settledAmount: null },
        },
      },
      meta: { requestId: "req-1", timestamp: "2026-12-16T00:00:00.000Z" },
    });
  });

  it("replays the stored body unchanged for a tab that reads every payout field, or an API key", async () => {
    const stored = JSON.parse(STORED);
    expect(
      await replayed("clerk", "custody-deadline, payout-terms, payout-movement, request-amount")
    ).toEqual(stored);
    expect(await replayed("api_key")).toEqual(stored);
  });

  it("omits the observed request amount for a tab that only understands payouts", async () => {
    const stored = JSON.parse(STORED);
    const { requestAmount: _, ...result } = stored.data.operation.result;
    expect(await replayed("clerk", "payout-terms, payout-movement")).toEqual({
      ...stored,
      data: { operation: { ...stored.data.operation, result } },
    });
  });

  // The previous dashboard already asks for payout terms, but its strict reader rejects
  // `movementId`.
  it("drops a queued payout's movement for a tab that asks only for payout terms", async () => {
    const stored = JSON.parse(STORED);
    const { movementId: _, requestAmount: _amount, ...result } = stored.data.operation.result;
    expect(await replayed("clerk", "custody-deadline, payout-terms")).toEqual({
      ...stored,
      data: { operation: { ...stored.data.operation, result } },
    });
  });

  it("drops them from every operation in a stored page", async () => {
    const one = JSON.parse(STORED).data.operation;
    const page = JSON.stringify({ data: { operations: [one, one], nextCursor: null } });
    const body = await replayed("clerk", undefined, page);
    expect(body).toMatchObject({ data: { nextCursor: null } });
    expect(JSON.stringify(body)).not.toMatch(/payout|settledPayout|movementId|requestAmount/i);
  });

  it("replays a body that isn't a stored operation response as it was", async () => {
    const error = JSON.stringify({ error: { code: "BAD_REQUEST", message: "nope" } });
    expect(await replayed("clerk", undefined, error)).toEqual(JSON.parse(error));
  });
});
