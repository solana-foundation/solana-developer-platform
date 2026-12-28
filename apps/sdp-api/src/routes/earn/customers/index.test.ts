import type { EarnVaultDirectProvider } from "@sdp/earn/types";
import { observeRpcRead } from "@sdp/rpc/read-context";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { OperationScope } from "@/db/repositories/operations.repository";
import { app } from "@/index";
import { earnCustomersResponseSchema } from "@/openapi/schemas/earn-core";
import * as executionRegistry from "@/services/earn/execution-registry";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { clerkHeaders } from "@/test/helpers/clerk";
import { installClusterRpcStub } from "@/test/helpers/cluster-rpc";
import {
  EARN_CUSTOMER_VAULT,
  type EarnAuthzTenant,
  seedEarnAuthzTenant,
  seedEarnCustomerMovement,
  seedEarnCustomerPosition,
  seedEarnCustomerReference,
  seedEarnCustomerWatch,
} from "@/test/helpers/earn";
import { env } from "@/test/helpers/env";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";

installClusterRpcStub();

const { wallet1: FIRST, wallet2: SECOND, wallet3: THIRD } = TEST_SOLANA_ADDRESSES;
const { tokenMint, shareMint } = EARN_CUSTOMER_VAULT;
const EMPTIED = { ...EARN_CUSTOMER_VAULT, vaultAddress: "emptied-vault" };

let tenant: EarnAuthzTenant;
let scope: OperationScope;
let unreadableOwner: string | null;
let readVaultPositions: Mock<EarnVaultDirectProvider["readVaultPositions"]>;

beforeEach(async () => {
  await seedTestDatabase(env);
  await clearKVStores(env);
  tenant = await seedEarnAuthzTenant(env, "customers", { environment: "sandbox" });
  scope = { organizationId: tenant.org.id, projectId: tenant.project.id, environment: "sandbox" };
  unreadableOwner = null;
  readVaultPositions = vi.fn<EarnVaultDirectProvider["readVaultPositions"]>(
    async (_runtime, { owner, providerReferences }) => {
      if (owner === unreadableOwner) throw new Error("provider unavailable");
      observeRpcRead({ method: "getMultipleAccounts" }, { result: { context: { slot: 200 } } });
      return providerReferences.map((providerReference) => {
        const empty = providerReference === EMPTIED.vaultAddress;
        const shares = empty ? "0" : "4";
        return {
          owner,
          providerReference,
          cluster: "devnet" as const,
          tokenMint,
          shareMint,
          shares,
          withdrawableShares: shares,
          tokenValue: empty ? "0" : "10",
        };
      });
    }
  );
  vi.mocked(vi.spyOn(executionRegistry, "resolveVaultDirectClient"), {
    partial: true,
  }).mockReturnValue({ readVaultPositions });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function requestCustomers(query: string) {
  return app.request(
    `/v1/earn/customers${query}`,
    { headers: clerkHeaders(tenant.token, tenant.project.id) },
    env
  );
}

async function getCustomers(query: string) {
  const response = await requestCustomers(query);
  expect(response.status, await response.clone().text()).toBe(200);
  return earnCustomersResponseSchema.parse(await response.json()).data;
}

const ownersOf = ({ customers }: Awaited<ReturnType<typeof getCustomers>>) =>
  customers.map((customer) => customer.ownerAddress);

describe("GET /v1/earn/customers", () => {
  it("answers a page of closed wallets from the ledger without a provider read", async () => {
    await seedEarnCustomerPosition(env, scope, FIRST, { createdAt: "2026-03-01T00:00:00.000Z" });
    const id = await seedEarnCustomerPosition(env, scope, SECOND, {
      deposit: { status: "finalized", amount: "4" },
      closedAt: "2026-02-02T00:00:00.000Z",
    });
    await seedEarnCustomerMovement(env, id, {
      direction: "withdrawal",
      status: "finalized",
      amount: "4",
      payout: "4.5",
    });
    await seedEarnCustomerReference(env, scope, SECOND, "customer_1");
    expect(await getCustomers("?view=closed")).toMatchObject({
      total: 1,
      nextCursor: null,
      customers: [
        {
          ownerAddress: SECOND,
          reference: "customer_1",
          status: "closed",
          strategies: [
            { provider: "veda", providerReference: "customer-vault", label: "Customer holding" },
          ],
          positions: [],
          history: [{ id, deposits: "4", withdrawals: "4.5", earned: "0.5", pending: false }],
        },
      ],
    });
    expect(readVaultPositions).not.toHaveBeenCalled();
  });

  it("leaves out a holding read as empty and keeps an unread one without a value", async () => {
    const held = await seedEarnCustomerPosition(env, scope, FIRST, {
      createdAt: "2026-03-01T00:00:00.000Z",
    });
    await seedEarnCustomerPosition(env, scope, FIRST, { instrument: EMPTIED });
    const unread = await seedEarnCustomerPosition(env, scope, SECOND);
    unreadableOwner = SECOND;
    await seedEarnCustomerWatch(env, scope, THIRD, { preparedAt: "2026-01-01T00:00:00.000Z" });
    const { customers } = await getCustomers("");
    const positions = customers.map((customer) => [
      customer.ownerAddress,
      customer.positions.map(({ id, tokenValue, discovered }) => ({ id, tokenValue, discovered })),
    ]);
    expect(positions).toEqual([
      [FIRST, [{ id: held, tokenValue: "10" }]],
      [SECOND, [{ id: unread, tokenValue: undefined }]],
      [THIRD, [{ id: expect.any(String), tokenValue: undefined, discovered: true }]],
    ]);
  });

  it("reads only the wallets on the page", async () => {
    await seedEarnCustomerPosition(env, scope, FIRST, { createdAt: "2026-03-01T00:00:00.000Z" });
    await seedEarnCustomerPosition(env, scope, SECOND);
    await seedEarnCustomerPosition(env, scope, THIRD, { createdAt: "2026-01-01T00:00:00.000Z" });
    await getCustomers("?limit=2");
    const read = readVaultPositions.mock.calls.map(([, input]) => input.owner);
    expect(read.sort()).toEqual([SECOND, FIRST]);
  });

  it("continues after a page whose own read closed every wallet on it", async () => {
    for (const [owner, createdAt] of [
      [FIRST, "2026-03-01T00:00:00.000Z"],
      [SECOND, "2026-02-01T00:00:00.000Z"],
    ] as const)
      await seedEarnCustomerPosition(env, scope, owner, { instrument: EMPTIED, createdAt });
    await seedEarnCustomerPosition(env, scope, THIRD, { createdAt: "2026-01-01T00:00:00.000Z" });
    const first = await getCustomers("?limit=2");
    expect([first.total, ownersOf(first)]).toEqual([3, [FIRST, SECOND]]);
    const second = await getCustomers(`?limit=2&cursor=${required(first.nextCursor)}`);
    expect([second.total, ownersOf(second)]).toEqual([1, [THIRD]]);
    expect(second.nextCursor).toBeNull();
  });

  it.each([
    { filter: "strategy", query: `?provider=veda&providerReference=${THIRD}` },
    { filter: "search", query: "?search=CUSTOMER_2" },
    { filter: "wallet", query: `?ownerAddress=${SECOND}` },
  ])("applies the $filter filter", async ({ query }) => {
    await seedEarnCustomerPosition(env, scope, FIRST);
    await seedEarnCustomerPosition(env, scope, SECOND, {
      instrument: { ...EARN_CUSTOMER_VAULT, vaultAddress: THIRD },
    });
    await seedEarnCustomerReference(env, scope, SECOND, "customer_2");
    const page = await getCustomers(query);
    expect([page.total, ownersOf(page)]).toEqual([1, [SECOND]]);
  });

  it("answers 400 naming the cursor when it is malformed", async () => {
    const response = await requestCustomers("?cursor=not-a-cursor");
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "BAD_REQUEST", details: { errors: [{ path: "cursor" }] } },
    });
  });
});
