import { EARN_CUSTOMER_VIEWS } from "@sdp/types/earn-core";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db/client";
import {
  EARN_CUSTOMER_VAULT,
  seedEarnAuthzTenant,
  seedEarnCustomerMovement,
  seedEarnCustomerPosition,
  seedEarnCustomerReference,
  seedEarnCustomerWatch,
  seedEarnVaultTitle,
} from "@/test/helpers/earn";
import { env } from "@/test/helpers/env";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";
import {
  type EarnCustomerPageQuery,
  listEarnCustomerMembership,
  listEarnCustomerPage,
} from "./earn-customer-page.repository";
import { listCustomerHistory } from "./earn-customer-routes.repository";
import type { OperationScope } from "./operations.repository";

const ALICE = "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi";
const BOB = "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR";
const CAROL = "CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8";
const DAVE = "GgBaCs3NCBuZN12kCJgAW63ydqohFkHEdfdEXBPzLHq";
const ERIN = "LbUiWL3xVV8hTFYBVdbTNrpDo41NKS6o3LHHuDzjfcY";

const CLOSED_AT = "2026-06-01T00:00:00.000Z";
const OTHER_VAULT = { ...EARN_CUSTOMER_VAULT, vaultAddress: "other-vault" };
const VAULT = { provider: "veda", providerReference: "customer-vault" };
const USDC = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
const USDG = WELL_KNOWN_TOKENS.USDG.mints.devnet.address;
const SIBLING_PROJECT_ID = "prj_customer_page_production";

let scope: OperationScope;

beforeEach(async () => {
  await seedTestDatabase(env);
  const { org, project } = await seedEarnAuthzTenant(env, "customer_page", {
    environment: "sandbox",
  });
  scope = { organizationId: org.id, projectId: project.id, environment: "sandbox" };
});

const open = (ownerAddress: string, overrides?: Parameters<typeof seedEarnCustomerPosition>[3]) =>
  seedEarnCustomerPosition(env, scope, ownerAddress, overrides);
const exited = (ownerAddress: string) => open(ownerAddress, { closedAt: CLOSED_AT });
const watch = (ownerAddress: string, overrides?: Parameters<typeof seedEarnCustomerWatch>[3]) =>
  seedEarnCustomerWatch(env, scope, ownerAddress, overrides);

const submitWithdrawal = (positionId: string) =>
  seedEarnCustomerMovement(env, positionId, {
    direction: "withdrawal",
    status: "submitted",
    amount: "4",
    payout: null,
  });

async function openWithdrawalRequest(positionId: string) {
  await getDb(env).execute(
    `INSERT INTO earn_vault_withdrawal_requests
       (id, organization_id, project_id, environment, provider, position_id, owner_address,
        vault_address, token_mint, share_mint, request_address, status, shares, quoted_assets,
        share_decimals, asset_decimals, discount_bps, maturity_timestamp, deadline_timestamp,
        client_request_id, idempotency_fingerprint)
     SELECT 'request', organization_id, project_id, environment, provider, id, owner_address,
            vault_address, token_mint, share_mint, 'request-address', 'pending', '4', '4', 6, 6, 0,
            10, 20, 'client-request', 'fingerprint'
       FROM earn_positions WHERE id = ?`,
    [positionId]
  );
}

function list(query: Partial<EarnCustomerPageQuery>) {
  return listEarnCustomerPage(getDb(env), scope, {
    view: "all",
    strategy: null,
    search: null,
    ownerAddress: null,
    after: null,
    limit: 25,
    ...query,
  });
}

async function owners(query: Partial<EarnCustomerPageQuery>) {
  const page = await list(query);
  return { total: page.total, owners: page.customers.map((customer) => customer.ownerAddress) };
}

async function walk(query: Partial<EarnCustomerPageQuery>) {
  const pages: Awaited<ReturnType<typeof owners>>[] = [];
  let after: EarnCustomerPageQuery["after"] = null;
  do {
    const page = await list({ ...query, after });
    pages.push({ total: page.total, owners: page.customers.map((row) => row.ownerAddress) });
    after = page.next;
  } while (after && pages.length < 10);
  return pages;
}

describe("listEarnCustomerPage", () => {
  it.each<{ way: string; label: string; seed: () => Promise<void> }>([
    {
      way: "an open tracked holding",
      label: "Customer holding",
      seed: async () => void (await open(ALICE)),
    },
    { way: "an active watch", label: "customer-vault", seed: () => watch(ALICE) },
    {
      way: "an unsettled movement on an exited position",
      label: "Customer holding",
      seed: async () => submitWithdrawal(await exited(ALICE)),
    },
    {
      way: "an open withdrawal request on an exited position",
      label: "Customer holding",
      seed: async () => openWithdrawalRequest(await exited(ALICE)),
    },
  ])("lists a wallet as active through $way alone and names its strategy", async (row) => {
    await row.seed();
    expect(await list({ view: "active" })).toMatchObject({
      total: 1,
      customers: [
        { ownerAddress: ALICE, status: "active", strategies: [{ ...VAULT, label: row.label }] },
      ],
    });
  });

  it("lists a wallet with only past holdings as closed and one that never held as neither", async () => {
    await exited(ALICE);
    await watch(BOB, { status: "archived" });
    await watch(CAROL, { status: "pending", observedHolding: false });
    await watch(DAVE, { status: "archived", observedHolding: false });
    expect(await list({})).toMatchObject({
      total: 2,
      customers: [
        { ownerAddress: ALICE, status: "closed" },
        { ownerAddress: BOB, status: "closed" },
      ],
    });
  });

  it("selects the wallets of one view, or exactly the named wallet", async () => {
    await open(ALICE);
    await exited(BOB);
    expect(await owners({ view: "active" })).toEqual({ total: 1, owners: [ALICE] });
    expect(await owners({ view: "closed" })).toEqual({ total: 1, owners: [BOB] });
    expect(await owners({ view: "all" })).toEqual({ total: 2, owners: [ALICE, BOB] });
    expect(await owners({ ownerAddress: BOB })).toEqual({ total: 1, owners: [BOB] });
  });

  it("filters active wallets by a strategy's open or pending records, other views by any record", async () => {
    await open(ALICE, { deposit: { status: "submitted", amount: "4" } });
    await exited(BOB);
    await exited(CAROL);
    await submitWithdrawal(await open(CAROL, { instrument: OTHER_VAULT }));
    await submitWithdrawal(await exited(DAVE));
    await open(ERIN, { instrument: { ...EARN_CUSTOMER_VAULT, provider: "kamino" } });
    const strategy = VAULT;
    expect(await owners({ strategy, view: "active" })).toEqual({ total: 2, owners: [ALICE, DAVE] });
    expect(await owners({ strategy, view: "closed" })).toEqual({ total: 1, owners: [BOB] });
    expect(await walk({ strategy, view: "all", limit: 3 })).toEqual([
      { total: 4, owners: [ALICE, BOB, CAROL] },
      { total: 4, owners: [DAVE] },
    ]);
  });

  it("names each strategy that puts a wallet in the view once, whichever one filters the list", async () => {
    await exited(ALICE);
    await submitWithdrawal(await open(ALICE, { instrument: OTHER_VAULT }));
    const named = async (query: Partial<EarnCustomerPageQuery>) =>
      (await list(query)).customers.map(({ strategies }) =>
        strategies.map((strategy) => strategy.providerReference)
      );
    expect(await named({ view: "active" })).toEqual([["other-vault"]]);
    expect(await named({ view: "all", strategy: VAULT })).toEqual([
      ["customer-vault", "other-vault"],
    ]);
  });

  it("gives a strategy the name its view count shows on every wallet", async () => {
    await open(ALICE);
    await watch(BOB, { buildLabel: "Alpha Raw" });
    const { strategies } = await listEarnCustomerMembership(getDb(env), scope);
    const { label } = required(strategies.active[0]);
    const { customers } = await list({ view: "active" });
    expect(customers.map((customer) => customer.strategies)).toEqual([
      [{ ...VAULT, label }],
      [{ ...VAULT, label }],
    ]);
  });

  it.each([
    { search: "ACME", matches: [ALICE, BOB] },
    { search: "_", matches: [ALICE] },
    { search: "%", matches: [] },
    { search: "ruq2MTTGrgk", matches: [CAROL] },
    { search: "retired", matches: [] },
  ])("searches for $search as literal text in addresses and active references", async (row) => {
    for (const owner of [ALICE, BOB, CAROL, DAVE]) await open(owner);
    await seedEarnCustomerReference(env, scope, ALICE, "Acme_100");
    await seedEarnCustomerReference(env, scope, BOB, "acme-200");
    await seedEarnCustomerReference(env, scope, DAVE, "retired");
    await getDb(env).execute(
      "UPDATE earn_customer_references SET status = 'archived' WHERE external_id = 'retired'"
    );
    expect(await owners({ search: row.search })).toEqual({
      total: row.matches.length,
      owners: row.matches,
    });
  });

  it("pages by newest holding, open or exited, then address, with the same total on every page", async () => {
    await open(ERIN);
    await open(DAVE);
    await watch(DAVE, { preparedAt: "2026-06-01T00:00:00.000Z" });
    await watch(CAROL, { status: "archived", preparedAt: "2026-03-01T00:00:00.000Z" });
    await open(BOB, { createdAt: "2026-04-01T00:00:00.000Z", closedAt: CLOSED_AT });
    await open(ALICE, { createdAt: "2026-01-01T00:00:00.000Z" });
    await open(ALICE, { instrument: OTHER_VAULT, createdAt: "2026-05-01T00:00:00.000Z" });
    expect(await walk({ limit: 2 })).toEqual([
      { total: 5, owners: [ALICE, BOB] },
      { total: 5, owners: [CAROL, DAVE] },
      { total: 5, owners: [ERIN] },
    ]);
  });

  it("lists wallets whose holdings differ below a millisecond once each across pages", async () => {
    await watch(DAVE, { preparedAt: "2026-02-01T00:00:00.000500Z" });
    await watch(CAROL, { preparedAt: "2026-02-01T00:00:00.000200Z" });
    await watch(ALICE, { preparedAt: "2026-02-01T00:00:00.000000Z" });
    expect(await walk({ limit: 1 })).toEqual([
      { total: 3, owners: [DAVE] },
      { total: 3, owners: [CAROL] },
      { total: 3, owners: [ALICE] },
    ]);
  });

  it.each<{ from: string; elsewhere: Partial<OperationScope> }>([
    { from: "another project", elsewhere: { projectId: SIBLING_PROJECT_ID } },
    { from: "the project's other environment", elsewhere: { environment: "production" } },
  ])("never lists or counts what $from holds", async ({ elsewhere }) => {
    await exited(ALICE);
    const foreign = { ...scope, ...elsewhere };
    await seedEarnCustomerPosition(env, foreign, ALICE);
    await seedEarnCustomerWatch(env, foreign, ALICE, { instrument: OTHER_VAULT });
    await seedEarnCustomerReference(env, foreign, ALICE, "foreign");
    await seedEarnCustomerPosition(env, foreign, BOB);
    await seedEarnCustomerPosition(env, foreign, CAROL, { closedAt: CLOSED_AT });
    expect(await list({})).toMatchObject({
      total: 1,
      customers: [{ ownerAddress: ALICE, status: "closed", strategies: [VAULT] }],
    });
    expect(await owners({ search: "foreign" })).toEqual({ total: 0, owners: [] });
  });
});

describe("listEarnCustomerMembership", () => {
  it("counts the same wallets per view and strategy as the customers list", async () => {
    await open(ALICE);
    await submitWithdrawal(await exited(BOB));
    await exited(CAROL);
    await exited(DAVE);
    await watch(DAVE, { instrument: { ...OTHER_VAULT, tokenMint: USDG } });
    await seedEarnCustomerPosition(env, { ...scope, projectId: SIBLING_PROJECT_ID }, ERIN);

    const { wallets, strategies } = await listEarnCustomerMembership(getDb(env), scope);
    expect(
      wallets.sort((left, right) => left.ownerAddress.localeCompare(right.ownerAddress))
    ).toEqual([
      { ownerAddress: ALICE, status: "active" },
      { ownerAddress: BOB, status: "active" },
      { ownerAddress: CAROL, status: "closed" },
      { ownerAddress: DAVE, status: "active" },
    ]);
    const vault = {
      ...VAULT,
      label: "Customer holding",
      tokenMint: USDC,
    };
    const other = {
      provider: "veda",
      providerReference: "other-vault",
      label: "other-vault",
      tokenMint: USDG,
    };
    expect(strategies).toEqual({
      active: [
        { ...vault, walletCount: 2 },
        { ...other, walletCount: 1 },
      ],
      closed: [{ ...vault, walletCount: 1 }],
      all: [
        { ...vault, walletCount: 4 },
        { ...other, walletCount: 1 },
      ],
    });

    const viewTotals = { active: 3, closed: 1, all: 4 };
    for (const view of EARN_CUSTOMER_VIEWS) {
      expect((await list({ view })).total, view).toBe(viewTotals[view]);
      const listed = [];
      for (const strategy of [vault, other]) {
        const { total } = await list({ view, strategy });
        if (total > 0) listed.push({ ...strategy, walletCount: total });
      }
      expect(strategies[view], view).toEqual(listed);
    }
  });

  it("names a strategy by its saved title in every view, whatever label a watch stored", async () => {
    await seedEarnVaultTitle(env, scope.environment, EARN_CUSTOMER_VAULT, "Zeta Display");
    await open(ALICE);
    await watch(BOB, { buildLabel: "Alpha Raw" });
    await watch(CAROL, { buildLabel: "Alpha Raw", status: "archived" });
    const { strategies } = await listEarnCustomerMembership(getDb(env), scope);
    expect(strategies).toMatchObject({
      active: [{ label: "Zeta Display", walletCount: 2 }],
      closed: [{ label: "Zeta Display", walletCount: 1 }],
      all: [{ label: "Zeta Display", walletCount: 3 }],
    });
  });

  it("refuses a strategy whose holdings carry two token mints", async () => {
    await open(ALICE);
    await open(BOB, { instrument: { ...EARN_CUSTOMER_VAULT, tokenMint: USDG } });
    await expect(listEarnCustomerMembership(getDb(env), scope)).rejects.toMatchObject({
      code: "INTERNAL_ERROR",
      message: expect.stringContaining("2 token mints"),
    });
  });
});

describe("listCustomerHistory", () => {
  it("names a watched holding by the active saved title, then its build label, then its vault", async () => {
    await seedEarnVaultTitle(env, scope.environment, EARN_CUSTOMER_VAULT, "Zeta Display");
    await watch(ALICE, { buildLabel: "Alpha Raw" });
    await watch(BOB);
    const labels = async () => {
      const records = await listCustomerHistory(getDb(env), scope);
      return Object.fromEntries(
        records.map((record) => [record.owner_address, record.display_label])
      );
    };
    expect(await labels()).toEqual({ [ALICE]: "Zeta Display", [BOB]: "Zeta Display" });
    await getDb(env).execute(
      "UPDATE earn_strategy_title_overrides SET status = 'archived' WHERE provider_reference = ?",
      [EARN_CUSTOMER_VAULT.vaultAddress]
    );
    expect(await labels()).toEqual({ [ALICE]: "Alpha Raw", [BOB]: "customer-vault" });
  });
});
