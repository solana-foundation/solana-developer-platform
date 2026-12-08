import { generateKeyPairSigner } from "@solana/kit";
import { afterEach, aroundEach, assert, describe, expect, it, vi } from "vitest";
import { createCustodyClient } from "#/client";
import { UnattributedCallError } from "#/outcome";
import type { CreateWalletRequest, ProviderResponse, Sender } from "#/provider";
import { findPrivyWalletByExternalId } from "#/providers/privy/provisioning";
import { inClusterScope } from "#/test/cluster-scope";
import { recordingSender } from "#/test/recording-sender";
import { wireSender } from "#/test/wire-sender";

const { address: CREATED_ADDRESS } = await generateKeyPairSigner();
const { address: EXISTING_ADDRESS } = await generateKeyPairSigner();

const UNKEYED: CreateWalletRequest = {
  organizationId: "org_abc",
  projectId: "proj_1",
  idempotencyKey: null,
  externalId: null,
  displayName: "sdp-org_abc",
  label: null,
};
const KEYED: CreateWalletRequest = {
  ...UNKEYED,
  idempotencyKey: "credential-456",
  externalId: "sdp_connection_123",
};

type PrivyAnswer = ProviderResponse | Error;

/** A Privy wallet create through SDP's client, as the API makes it. */
function createThroughClient(sender: Sender, request: CreateWalletRequest) {
  const { createWallet } = createCustodyClient("privy", sender, {
    admit: async () => {},
    onCall: () => {},
  });
  assert.isDefined(createWallet);
  return createWallet(request);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("privy wallet creation", () => {
  function createPrivy(request: CreateWalletRequest, ...answers: PrivyAnswer[]) {
    const { sent, sender } = recordingSender(async () => {
      const answer = answers.shift();
      if (answer === undefined) throw new Error("No Privy answer queued");
      if (answer instanceof Error) throw answer;
      return answer;
    });
    const creating = createThroughClient(sender, request);
    return { sent, creating };
  }

  const PRIVY_WALLET = {
    id: "wallet-existing",
    address: EXISTING_ADDRESS,
    chain_type: "solana",
    external_id: "sdp_connection_123",
  };
  const privyWallet = (overrides: Record<string, unknown>): ProviderResponse => ({
    status: 200,
    body: { ...PRIVY_WALLET, ...overrides },
  });
  const privyError = (status: number): ProviderResponse => ({ status, body: { error: "x" } });
  const CREATE_REQUEST = {
    method: "POST",
    path: "/wallets",
    body: { chain_type: "solana", external_id: "sdp_connection_123" },
    idempotencyKey: "credential-456",
  };
  const LOOKUP_REQUEST = { method: "GET", path: "/wallets/ext_wal_sdp_connection_123" };

  describe("finding a wallet by its external id", () => {
    aroundEach((runTest) => inClusterScope("devnet", runTest));
    const PRIVY_APP = wireSender("privy");

    it.each([
      [
        "the wallet it holds",
        Response.json(PRIVY_WALLET),
        { walletId: "wallet-existing", address: EXISTING_ADDRESS },
      ],
      ["null when it holds none", Response.json({ error: "not found" }, { status: 404 }), null],
    ] as const)("answers %s, creating nothing", async (_case, answer, expected) => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(answer);

      await expect(findPrivyWalletByExternalId(PRIVY_APP, "sdp_connection_123")).resolves.toEqual(
        expected
      );
      expect(fetchMock.mock.calls.map(([input, init]) => new Request(input, init).method)).toEqual([
        "GET",
      ]);
    });

    it("refuses a wallet under another external id as a conflict", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json({ ...PRIVY_WALLET, external_id: "sdp_connection_other" })
      );

      await expect(
        findPrivyWalletByExternalId(PRIVY_APP, "sdp_connection_123")
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });
  });

  it("creates a keyed wallet under its external id and idempotency key", async () => {
    const { sent, creating } = createPrivy(
      KEYED,
      privyWallet({ id: "wallet-created", address: CREATED_ADDRESS })
    );

    await expect(creating).resolves.toEqual({
      walletId: "privy_wallet-created",
      address: CREATED_ADDRESS,
    });
    expect(sent).toEqual([CREATE_REQUEST]);
  });

  it.each([
    ["no answer", new TypeError("connection reset")],
    ["a conflict on the external id", privyError(409)],
  ])("finds the keyed wallet by its external id after %s", async (_case, createAnswer) => {
    const { sent, creating } = createPrivy(
      KEYED,
      createAnswer,
      privyWallet({ id: "wallet-reconciled" })
    );

    await expect(creating).resolves.toEqual({
      walletId: "privy_wallet-reconciled",
      address: EXISTING_ADDRESS,
    });
    expect(sent).toEqual([CREATE_REQUEST, LOOKUP_REQUEST]);
  });

  it.each([
    [
      "a conflict whose lookup finds no wallet",
      privyError(409),
      privyError(404),
      "PROVIDER_NOT_CONFIGURED",
    ],
    [
      "a 5xx whose lookup finds the wallet archived",
      privyError(500),
      privyWallet({ archived_at: 1 }),
      "CONFLICT",
    ],
    ["a 5xx whose lookup is refused", privyError(500), privyError(401), "NETWORK_ERROR"],
  ])(
    "settles a keyed create that failed with %s",
    async (_case, createAnswer, lookupAnswer, code) => {
      const { sent, creating } = createPrivy(KEYED, createAnswer, lookupAnswer);

      await expect(creating).rejects.toMatchObject({ code });
      expect(sent).toEqual([CREATE_REQUEST, LOOKUP_REQUEST]);
    }
  );

  it("requires the external id and idempotency key together, before any request", async () => {
    const { sent, creating } = createPrivy({ ...UNKEYED, externalId: "sdp_connection_123" });

    await expect(creating).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(sent).toEqual([]);
  });

  it.each([
    ["a malformed wallet", {}, "NETWORK_ERROR"],
    [
      "a wallet without an external ID",
      { ...PRIVY_WALLET, external_id: undefined },
      "NETWORK_ERROR",
    ],
    ["a wallet without a chain", { ...PRIVY_WALLET, chain_type: undefined }, "NETWORK_ERROR"],
    ["an archived wallet", { ...PRIVY_WALLET, archived_at: 1_725_000_000_000 }, "CONFLICT"],
    ["another external ID", { ...PRIVY_WALLET, external_id: "sdp_connection_other" }, "CONFLICT"],
    ["a non-Solana chain", { ...PRIVY_WALLET, chain_type: "ethereum" }, "CONFLICT"],
  ] as const)(
    "fails closed when a keyed create and its lookup return %s",
    async (_case, body, code) => {
      const answer = { status: 200, body };
      const { sent, creating } = createPrivy(KEYED, answer, answer);

      await expect(creating).rejects.toMatchObject({ code });
      expect(sent).toEqual([CREATE_REQUEST, LOOKUP_REQUEST]);
    }
  );

  it("refuses a keyed create answered 401 as an invalid credential, with no lookup", async () => {
    const { sent, creating } = createPrivy(KEYED, privyError(401));

    await expect(creating).rejects.toMatchObject({ code: "PROVIDER_CREDENTIAL_INVALID" });
    expect(sent).toEqual([CREATE_REQUEST]);
  });

  it("settles a keyed create Safe Proxy refused with 401 by lookup, not as a refused credential", async () => {
    const { sent, creating } = createPrivy(
      KEYED,
      new UnattributedCallError({ kind: "refused_by_proxy" }, 401),
      privyError(404)
    );

    await expect(creating).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    expect(sent).toEqual([CREATE_REQUEST, LOOKUP_REQUEST]);
  });

  it("gives up on an unanswered keyed create and lookup at each request's deadline", async () => {
    vi.useFakeTimers();
    const { sent, sender } = recordingSender(() => new Promise(() => {}));
    const outcome = expect(createThroughClient(sender, KEYED)).rejects.toMatchObject({
      code: "NETWORK_ERROR",
    });

    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);

    await outcome;
    expect(sent).toEqual([CREATE_REQUEST, LOOKUP_REQUEST]);
  });

  it("gives up on an unanswered unkeyed create at its deadline, with no lookup", async () => {
    vi.useFakeTimers();
    const { sent, sender } = recordingSender(() => new Promise(() => {}));
    let settled = false;
    const outcome = expect(
      createThroughClient(sender, UNKEYED).finally(() => {
        settled = true;
      })
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });

    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await outcome;
    expect(sent).toEqual([{ method: "POST", path: "/wallets", body: { chain_type: "solana" } }]);
  });

  it.each([
    [401, "PROVIDER_CREDENTIAL_INVALID"],
    [400, "PROVIDER_NOT_CONFIGURED"],
    [503, "NETWORK_ERROR"],
  ] as const)("classifies an unkeyed create's HTTP %s failure as %s", async (status, code) => {
    const { creating } = createPrivy(UNKEYED, privyError(status));

    await expect(creating).rejects.toMatchObject({ code });
  });

  it.each([
    ["no wallet", {}],
    [
      "a non-Solana address",
      { id: "wallet-created", address: "0x52908400098527886E0F7030069857D2E4169EE7" },
    ],
  ])("leaves an unkeyed create answered with %s as an unknown outcome", async (_case, body) => {
    const { creating } = createPrivy(UNKEYED, { status: 200, body });

    await expect(creating).rejects.toMatchObject({
      code: "NETWORK_ERROR",
      message: "Privy wallet outcome is unknown",
    });
  });
});
