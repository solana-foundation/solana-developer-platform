import type {
  PaymentSubscription,
  PaymentSubscriptionCollectionAttempt,
  PaymentSubscriptionPlan,
} from "@sdp/types/payments";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import {
  buildCreateSubscriptionPlanBody,
  fetchSubscriptionPlans,
  latestCollectionAttempt,
  parseCollectionAttemptsPage,
  parseSubscriptionsListParams,
  type SubscriptionCounterpartyAccountView,
  type SubscriptionPlanDraftFields,
  subscriptionMerchantActions,
  subscriptionPlanActions,
  subscriptionPlanDestinationView,
} from "./subscriptions.data";

const USDC_MINT = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const NOW = Date.parse("2026-11-17T12:00:00.000Z");
const PAST = "2026-11-17T11:00:00.000Z";
const FUTURE = "2026-11-18T12:00:00.000Z";

function plan(overrides: Partial<PaymentSubscriptionPlan> = {}): PaymentSubscriptionPlan {
  return {
    id: "psp_1",
    organizationId: "org_1",
    projectId: "prj_1",
    ownerWalletId: "w_owner",
    ownerAddress: "OwnerAddress1111111111111111111111111111111",
    token: USDC_MINT,
    amount: "25",
    periodHours: 720,
    programPlanId: "1",
    planPda: null,
    destinationAddress: null,
    pullerWalletId: "w_owner",
    pullerAddress: "OwnerAddress1111111111111111111111111111111",
    metadataUri: null,
    status: "draft",
    destination: null,
    activatedAt: null,
    createdBy: null,
    createdAt: PAST,
    updatedAt: PAST,
    ...overrides,
  };
}

function subscription(overrides: Partial<PaymentSubscription> = {}): PaymentSubscription {
  return {
    id: "psub_1",
    organizationId: "org_1",
    projectId: "prj_1",
    planId: "psp_1",
    counterpartyId: "cp_1",
    subscriberAddress: "Subscriber111111111111111111111111111111111",
    subscriberTokenAccount: null,
    subscriptionPda: null,
    subscriptionAuthorityAddress: null,
    authorizationSignature: null,
    status: "active",
    currentPeriodStartAt: PAST,
    nextCollectionDueAt: FUTURE,
    cancelAt: null,
    canceledAt: null,
    pausedReason: null,
    createdBy: null,
    createdAt: PAST,
    updatedAt: PAST,
    ...overrides,
  };
}

const ACCOUNT: SubscriptionCounterpartyAccountView = {
  counterpartyId: "cp_9",
  counterpartyAccountId: "cpa_9",
  name: "Northwind",
  address: "NorthwindAddress11111111111111111111111111",
  label: "Treasury",
};

describe("parseSubscriptionsListParams", () => {
  it("reads the page, a capped page size and a known status", () => {
    expect(parseSubscriptionsListParams({ page: "3", pageSize: "500", status: "paused" })).toEqual({
      page: 3,
      pageSize: 100,
      status: "paused",
    });
  });

  it("falls back on anything it does not recognize", () => {
    expect(parseSubscriptionsListParams({ page: "-1", status: "bogus" })).toEqual({
      page: 1,
      pageSize: 25,
      status: null,
    });
  });
});

describe("subscriptionMerchantActions", () => {
  const ACTIVE_PLAN = { status: "active" } as const;

  it("offers only cancel once the plan is not active", () => {
    for (const status of ["draft", "archived"] as const) {
      for (const subscriptionStatus of ["active", "canceling", "paused"] as const) {
        expect(
          subscriptionMerchantActions(
            subscription({ status: subscriptionStatus, nextCollectionDueAt: PAST }),
            { status },
            NOW
          )
        ).toEqual(["cancel"]);
      }
    }
  });

  it("still offers cancel when the plan could not be read", () => {
    for (const subscriptionStatus of ["active", "canceling", "paused"] as const) {
      expect(
        subscriptionMerchantActions(
          subscription({ status: subscriptionStatus, nextCollectionDueAt: PAST }),
          null,
          NOW
        )
      ).toEqual(["cancel"]);
    }
    expect(subscriptionMerchantActions(subscription({ status: "canceled" }), null, NOW)).toEqual(
      []
    );
  });

  it("offers collect only once a period is due", () => {
    expect(subscriptionMerchantActions(subscription(), ACTIVE_PLAN, NOW)).toEqual(["cancel"]);
    expect(
      subscriptionMerchantActions(subscription({ nextCollectionDueAt: PAST }), ACTIVE_PLAN, NOW)
    ).toEqual(["collect", "cancel"]);
  });

  it("still collects the last period of a subscription the customer is ending", () => {
    expect(
      subscriptionMerchantActions(
        subscription({ status: "canceling", nextCollectionDueAt: PAST }),
        ACTIVE_PLAN,
        NOW
      )
    ).toEqual(["collect", "cancel"]);
  });

  it("offers unpause on a paused subscription and never collects it", () => {
    expect(
      subscriptionMerchantActions(
        subscription({ status: "paused", nextCollectionDueAt: PAST }),
        ACTIVE_PLAN,
        NOW
      )
    ).toEqual(["unpause", "cancel"]);
  });

  it("offers nothing once a subscription is over", () => {
    for (const status of ["canceled", "expired"] as const) {
      expect(
        subscriptionMerchantActions(
          subscription({ status, nextCollectionDueAt: PAST }),
          ACTIVE_PLAN,
          NOW
        )
      ).toEqual([]);
    }
  });

  it("lets the merchant stop a subscription still awaiting authorization", () => {
    expect(
      subscriptionMerchantActions(
        subscription({ status: "pending_authorization", nextCollectionDueAt: null }),
        ACTIVE_PLAN,
        NOW
      )
    ).toEqual(["cancel"]);
  });
});

describe("subscriptionPlanActions", () => {
  it("activates drafts and archives anything settled and not archived", () => {
    expect(subscriptionPlanActions({ status: "draft" })).toEqual({ activate: true, archive: true });
    // An activation in flight is the reconciler's to settle: nothing is offered meanwhile.
    expect(subscriptionPlanActions({ status: "activating" })).toEqual({
      activate: false,
      archive: false,
    });
    expect(subscriptionPlanActions({ status: "activation_sent" })).toEqual({
      activate: false,
      archive: false,
    });
    expect(subscriptionPlanActions({ status: "active" })).toEqual({
      activate: false,
      archive: true,
    });
    expect(subscriptionPlanActions({ status: "archived" })).toEqual({
      activate: false,
      archive: false,
    });
  });
});

describe("parseCollectionAttemptsPage", () => {
  it("reads the history page from the URL, and page 1 for anything else", () => {
    expect(parseCollectionAttemptsPage({ attempts: "3" })).toBe(3);
    expect(parseCollectionAttemptsPage({})).toBe(1);
    expect(parseCollectionAttemptsPage({ attempts: "0" })).toBe(1);
    expect(parseCollectionAttemptsPage({ attempts: "two" })).toBe(1);
  });
});

describe("subscriptionPlanDestinationView", () => {
  const wallets = [{ walletId: "w_1", publicKey: "WalletKey111111111111111111", label: "Ops" }];

  it("names a wallet destination by its label", () => {
    expect(
      subscriptionPlanDestinationView(
        plan({ destination: { type: "wallet", walletId: "w_1" }, destinationAddress: "X" }),
        wallets,
        []
      )
    ).toEqual({ kind: "wallet", label: "Ops", address: "WalletKey111111111111111111" });
  });

  it("names a contact account by its contact and label", () => {
    expect(
      subscriptionPlanDestinationView(
        plan({
          destination: { type: "counterparty_account", counterpartyAccountId: "cpa_9" },
          destinationAddress: ACCOUNT.address,
        }),
        wallets,
        [ACCOUNT]
      )
    ).toEqual({
      kind: "counterparty_account",
      label: "Northwind · Treasury",
      address: ACCOUNT.address,
    });
  });

  it("falls back to the stored address when the entry is not loaded", () => {
    expect(
      subscriptionPlanDestinationView(
        plan({
          destination: { type: "counterparty_account", counterpartyAccountId: "cpa_gone" },
          destinationAddress: "GoneAddress1111111111111111",
        }),
        wallets,
        []
      )
    ).toMatchObject({ kind: "counterparty_account", address: "GoneAddress1111111111111111" });
  });

  it("says when a draft has no destination", () => {
    expect(subscriptionPlanDestinationView(plan(), wallets, [])).toEqual({ kind: "none" });
  });
});

describe("buildCreateSubscriptionPlanBody", () => {
  const fields: SubscriptionPlanDraftFields = {
    ownerWalletId: "w_owner",
    pullerWalletId: "w_collector",
    token: USDC_MINT,
    amount: "25.50",
    periodHours: "720",
    destinationKind: "wallet",
    destinationWalletId: "w_dest",
    destinationCounterpartyAccountId: "",
  };

  it("builds a wallet destination with its own collecting wallet", () => {
    expect(buildCreateSubscriptionPlanBody(fields, [])).toEqual({
      ok: true,
      body: {
        ownerWalletId: "w_owner",
        token: fields.token,
        amount: "25.5",
        periodHours: 720,
        destination: { type: "wallet", walletId: "w_dest" },
        pullerWalletId: "w_collector",
      },
    });
  });

  it("builds a contact account destination from the picked account", () => {
    const result = buildCreateSubscriptionPlanBody(
      {
        ...fields,
        pullerWalletId: "w_collector",
        destinationKind: "counterparty_account",
        destinationCounterpartyAccountId: "cpa_9",
      },
      [ACCOUNT]
    );
    expect(result).toMatchObject({
      ok: true,
      body: {
        destination: {
          type: "counterparty_account",
          counterpartyId: "cp_9",
          counterpartyAccountId: "cpa_9",
        },
        pullerWalletId: "w_collector",
      },
    });
  });

  it.each([
    [{ ownerWalletId: "" }, "ownerWallet"],
    [{ pullerWalletId: "" }, "pullerWallet"],
    [{ pullerWalletId: "w_owner" }, "pullerWallet"],
    [{ token: "" }, "token"],
    [{ amount: "0" }, "amount"],
    [{ amount: "1.0000000001" }, "amount"],
    [{ periodHours: "0" }, "periodHours"],
    [{ periodHours: "8761" }, "periodHours"],
    [{ periodHours: "1.5" }, "periodHours"],
    [{ destinationWalletId: "" }, "destination"],
    [{ destinationKind: "counterparty_account" as const }, "destination"],
  ])("refuses %o as %s", (overrides, error) => {
    expect(buildCreateSubscriptionPlanBody({ ...fields, ...overrides }, [ACCOUNT])).toEqual({
      ok: false,
      error,
    });
  });
});

describe("latestCollectionAttempt", () => {
  const attempt = (
    id: string,
    dueAt: string,
    createdAt: string
  ): PaymentSubscriptionCollectionAttempt => ({
    id,
    organizationId: "org_1",
    projectId: "prj_1",
    subscriptionId: "psub_1",
    transferId: null,
    token: "mint",
    amount: "1",
    dueAt,
    attemptedAt: null,
    status: "failed",
    signature: null,
    error: null,
    metadata: { source: "manual", direct: true, initiatedByKeyId: null },
    createdAt,
    updatedAt: createdAt,
  });

  it("picks the latest due period, then the latest write", () => {
    expect(
      latestCollectionAttempt([
        attempt("old", "2026-10-01T00:00:00.000Z", "2026-10-01T00:00:00.000Z"),
        attempt("retry", "2026-11-01T00:00:00.000Z", "2026-11-02T00:00:00.000Z"),
        attempt("first", "2026-11-01T00:00:00.000Z", "2026-11-01T00:00:00.000Z"),
      ])?.id
    ).toBe("retry");
    expect(latestCollectionAttempt([])).toBeNull();
  });

  it("compares times as instants, whatever their precision or offset", () => {
    expect(
      latestCollectionAttempt([
        attempt("offset", "2026-11-01T05:30:00+05:30", "2026-11-01T00:00:00Z"),
        attempt("later", "2026-11-01T00:00:00.000Z", "2026-11-01T00:00:00.001Z"),
        attempt("unreadable", "not a time", "not a time"),
      ])?.id
    ).toBe("later");
  });
});

describe("fetchSubscriptionPlans", () => {
  const t = (key: string) => key;
  const planPage = (ids: string[], total: number) =>
    Response.json({
      data: {
        subscriptionPlans: ids.map((id) => plan({ id })),
        total,
        page: 1,
        pageSize: 100,
      },
    });

  it("reads every page and keeps the API's total", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => `psp_${index}`);
    const paths: string[] = [];
    const request = async (path: string) => {
      paths.push(path);
      if (path.includes("page=1&")) return planPage(firstPage, 102);
      // The second read repeats the last plan of the first, as an offset page can.
      return planPage(["psp_99", "psp_100", "psp_101"], 102);
    };
    const result = await fetchSubscriptionPlans(request, t);
    expect(paths).toEqual([
      "/v1/payments/subscription-plans?page=1&pageSize=100",
      "/v1/payments/subscription-plans?page=2&pageSize=100",
    ]);
    expect(result.ok && result.data.total).toBe(102);
    expect(result.ok && result.data.subscriptionPlans.map((entry) => entry.id)).toEqual([
      ...firstPage,
      "psp_100",
      "psp_101",
    ]);
  });

  it("fails the read when a later page fails", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => `psp_${index}`);
    const request = async (path: string) =>
      path.includes("page=1&")
        ? planPage(firstPage, 150)
        : new Response(JSON.stringify({ error: "boom" }), { status: 500 });
    const result = await fetchSubscriptionPlans(request, t);
    expect(result).toMatchObject({ ok: false, status: 500 });
  });
});
