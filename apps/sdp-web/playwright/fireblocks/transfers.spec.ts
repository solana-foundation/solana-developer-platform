import { expect, test } from "@playwright/test";
import { isFireblocksTransactionCancelled } from "@sdp/types/fireblocks";
import {
  ONCHAIN_TRANSFER_SETTLED_STATUSES,
  TRANSFER_CHAIN_VERDICT_STATUSES,
} from "@sdp/types/payments";
import { projectHref } from "@/lib/dashboard-project-path";
import { loadLiveFixture } from "./live-fixture";

test("Fireblocks users, approval keys, SDP wallet and RPC are ready @preflight", async () => {
  const { config, approvals, sdp } = await loadLiveFixture();
  await Promise.all([sdp.preflight(), approvals.verifyApprovers(config.initiatorId)]);
});

test("native SOL transfer reflects the decision of a 2-of-3 Fireblocks quorum @transfer", async ({
  browser,
}) => {
  const { config, approvals, sdp } = await loadLiveFixture();
  test.setTimeout(config.terminalTimeoutMs + 180_000);
  await Promise.all([sdp.preflight(), approvals.verifyApprovers(config.initiatorId)]);

  const context = await browser.newContext({
    baseURL: config.webOrigin,
    storageState: config.storageState,
  });
  try {
    const page = await context.newPage();
    // Verify the saved admin session before creating a live proposal.
    await page.goto(projectHref(config.projectId, "/dashboard/payments/transactions"));
    await expect(page.getByRole("heading", { name: "Transactions", exact: true })).toBeVisible();

    const submitted = await sdp.submit();
    const id = submitted.id;
    await expect
      .poll(async () => (await sdp.get(id)).fireblocks?.transactionId, {
        timeout: 45_000,
        intervals: [3_000, 10_000],
        message: `Find the Fireblocks ID for existing SDP transfer ${id}`,
      })
      .toBeTruthy();
    const fireblocksId = (await sdp.get(id)).fireblocks?.transactionId;
    if (!fireblocksId)
      throw new Error(
        `SDP has no Fireblocks ID for ${id} yet. Reconcile the receipt before continuing.`
      );
    const intent = {
      externalTxId: id,
      initiatorId: config.initiatorId,
      vaultId: config.vaultId,
      destination: config.destination,
      amount: config.amount,
      assetId: "SOL",
    };
    expect(submitted.status).toBe("processing");

    await page.goto(projectHref(config.projectId, `/dashboard/payments/transactions/${id}`));
    await expect(page.getByText(fireblocksId, { exact: true }).first()).toBeVisible({
      timeout: 35_000,
    });
    await expect(page.getByText("PENDING_AUTHORIZATION", { exact: true })).toBeVisible({
      timeout: 35_000,
    });

    const quorum = async () => (await approvals.find("A", fireblocksId))?.item.quorumStatus?.quorum;
    await expect.poll(quorum, { timeout: 20_000 }).toMatchObject({
      type: "SIMPLE",
      threshold: 2,
      currentApprovalCount: 0,
    });
    await expect
      .poll(
        async () =>
          Promise.all(
            ["B", "C"].map(
              async (actor) => (await approvals.find(actor, fireblocksId))?.item.userStatus
            )
          ),
        { timeout: 20_000 }
      )
      .toEqual(["USER_NOT_APPROVED", "USER_NOT_APPROVED"]);

    const assertPartialQuorum = async () => {
      await expect.poll(quorum, { timeout: 20_000 }).toMatchObject({
        type: "SIMPLE",
        threshold: 2,
        currentApprovalCount: 1,
      });
      const pending = await sdp.get(id);
      expect(pending).toMatchObject({
        status: "processing",
        signature: null,
        fireblocks: { status: "PENDING_AUTHORIZATION" },
      });
      expect((await approvals.transaction("A", intent)).txHash || null).toBeNull();
    };
    expect(await approvals.vote("A", intent, fireblocksId, "approve")).toBe("submitted");
    await assertPartialQuorum();
    expect(await approvals.vote("A", intent, fireblocksId, "approve")).toBe("already-approved");
    await assertPartialQuorum();

    const scenario = config.scenario;
    switch (scenario) {
      case "approve":
      case "reject":
        expect(await approvals.vote("B", intent, fireblocksId, scenario)).toBe("submitted");
        break;
      case "expire":
        // Leave the second vote outstanding until Fireblocks times out.
        break;
      default: {
        const unexpected: never = scenario;
        throw new Error(`Unexpected quorum scenario: ${unexpected}`);
      }
    }

    let settled = submitted;
    await expect
      .poll(
        async () => {
          settled = await sdp.get(id);
          return TRANSFER_CHAIN_VERDICT_STATUSES.some((status) => status === settled.status);
        },
        {
          timeout: config.terminalTimeoutMs,
          intervals: [5_000, 15_000],
        }
      )
      .toBe(true);

    if (scenario === "approve") {
      expect(ONCHAIN_TRANSFER_SETTLED_STATUSES).toContain(settled.status);
      if (!settled.signature) throw new Error("Confirmed SDP transfer has no signature");
      expect(settled.fireblocks).toMatchObject({
        transactionId: fireblocksId,
        status: "COMPLETED",
      });
      const provider = await approvals.transaction("A", intent);
      expect(provider.txHash).toBe(settled.signature);
      const signature = settled.signature;
      await expect.poll(() => sdp.settledOnChain(signature), { timeout: 40_000 }).toBe(true);
      await expect(page.getByText(/^COMPLETED(?: · [A-Z_]+)?$/)).toBeVisible({ timeout: 45_000 });
    } else {
      expect(settled.status).toBe("failed");
      const provider = await approvals.transaction("A", intent);
      if (scenario === "reject") {
        if (!isFireblocksTransactionCancelled(provider.status))
          expect(provider.status).toBe("REJECTED");
        expect(provider.subStatus).toBe("REJECTED_BY_USER");
      } else {
        expect(provider).toMatchObject({ status: "FAILED", subStatus: "TIMEOUT" });
      }
      expect(provider.txHash || null).toBeNull();
      expect(settled).toMatchObject({
        signature: null,
        fireblocks: {
          transactionId: fireblocksId,
          status: provider.status,
          subStatus: provider.subStatus,
        },
      });
      await expect(
        page.getByText(`${provider.status} · ${provider.subStatus}`, { exact: true })
      ).toBeVisible({ timeout: 45_000 });
    }
  } finally {
    await context.close();
  }
});
