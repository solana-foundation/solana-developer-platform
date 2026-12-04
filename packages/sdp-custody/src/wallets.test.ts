import { generateKeyPairSync } from "node:crypto";
import { generateKeyPairSigner } from "@solana/kit";
import { afterEach, aroundEach, assert, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { CustodyClientHooks, ProviderCallRecord } from "#/client";
import type { CreateWalletRequest, ProviderResponse } from "#/provider";
import * as dfnsClient from "#/providers/dfns/client";
import { findPrivyWalletByExternalId } from "#/providers/privy/provisioning";
import { provisionUtilaWallet } from "#/providers/utila/provisioning";
import { inClusterScope } from "#/test/cluster-scope";
import { recordingSender } from "#/test/recording-sender";
import { createWallet, type KeychainProvisioningEnv } from "#/wallets";

const { address: CREATED_ADDRESS } = await generateKeyPairSigner();
const { address: EXISTING_ADDRESS } = await generateKeyPairSigner();
const requestNameSchema = z.object({ name: z.string() });

const coinbaseKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
const utilaPrivateKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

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

/** Hooks for a wallet create, which never asks for admission, recording every provider call. */
function createHooks() {
  const records: ProviderCallRecord[] = [];
  const admit = vi.fn(async () => {
    throw new Error("A wallet create asks for no admission");
  });
  const hooks: CustodyClientHooks = { admit, onCall: (record) => records.push(record) };
  return { records, admit, hooks };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("createWallet", () => {
  it("creates a defined provider's wallet through SDP's client, under the provider's prefix, with one record and no admission", async () => {
    const { records, admit, hooks } = createHooks();
    const { sent, sender } = recordingSender(async () => ({
      status: 200,
      body: { id: "wallet-created", address: CREATED_ADDRESS, chain_type: "solana" },
    }));

    await expect(createWallet({ provider: "privy", sender }, UNKEYED, hooks)).resolves.toEqual({
      walletId: "privy_wallet-created",
      address: CREATED_ADDRESS,
    });
    expect(sent).toEqual([{ method: "POST", path: "/wallets", body: { chain_type: "solana" } }]);
    expect(admit).not.toHaveBeenCalled();
    expect(records).toEqual([
      {
        provider: "privy",
        operation: "wallet.create",
        durationMs: expect.any(Number),
        outcome: "succeeded",
        verdict: null,
      },
    ]);
  });

  it.each([
    ["dfns", "createDfnsApiClient", "dfns_wa-12345"],
    ["ibm_haven", "createIbmHavenApiClient", "ibmhaven_wa-12345"],
  ] as const)(
    "creates a %s wallet under the caller's label, with one record and no admission",
    async (provider, factory, walletId) => {
      const { records, admit, hooks } = createHooks();
      const create = stubWalletClient(factory).mockResolvedValue({
        id: "wa-12345",
        address: CREATED_ADDRESS,
      });

      await expect(
        createWallet({ provider, env: KEYCHAIN_ENV }, { ...UNKEYED, label: "Treasury" }, hooks)
      ).resolves.toEqual({ walletId, address: CREATED_ADDRESS });
      expect(create).toHaveBeenCalledExactlyOnceWith({ body: { name: "Treasury" } });
      expect(admit).not.toHaveBeenCalled();
      expect(records).toEqual([
        {
          provider,
          operation: "wallet.create",
          durationMs: expect.any(Number),
          outcome: "succeeded",
          verdict: null,
        },
      ]);
    }
  );

  it("records a keychain create that fails once, as failed, and throws its error", async () => {
    const { records, hooks } = createHooks();
    const outage = new Error("DFNS unavailable");
    stubWalletClient("createDfnsApiClient").mockRejectedValue(outage);

    await expect(
      createWallet({ provider: "dfns", env: KEYCHAIN_ENV }, UNKEYED, hooks)
    ).rejects.toBe(outage);
    expect(records).toEqual([
      {
        provider: "dfns",
        operation: "wallet.create",
        durationMs: expect.any(Number),
        outcome: "failed",
        cause: outage,
      },
    ]);
  });
});

describe("coinbase account creation", () => {
  function createCoinbaseWallet(
    request: Partial<CreateWalletRequest>,
    env: Partial<KeychainProvisioningEnv>
  ) {
    return inClusterScope("devnet", () =>
      createWallet(
        { provider: "coinbase_cdp", env: { ...COINBASE_ENV, ...env } },
        { ...UNKEYED, ...request },
        createHooks().hooks
      )
    );
  }

  function mockCreateCapturingNames(names: string[]) {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const url = request.url;
      if (
        url === "https://api.cdp.coinbase.com/platform/v2/solana/accounts" &&
        request.method === "POST"
      ) {
        names.push(requestNameSchema.parse(JSON.parse(await request.text())).name);
        return Response.json({ address: CREATED_ADDRESS });
      }
      throw new Error(`Unexpected fetch call: ${request.method} ${url}`);
    });
  }

  it("creates a CDP account with a digest name that fits CDP constraints", async () => {
    const names: string[] = [];
    const fetchMock = mockCreateCapturingNames(names);

    await expect(createCoinbaseWallet({}, { ENVIRONMENT: "production" })).resolves.toEqual({
      walletId: `cdp_${CREATED_ADDRESS}`,
      address: CREATED_ADDRESS,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(names[0]).toMatch(/^sdp-[0-9a-f]{32}$/);
  });

  it("scopes a keyed account by org, project, cluster, namespace, and request id", async () => {
    const names: string[] = [];
    mockCreateCapturingNames(names);

    const keyed = { idempotencyKey: "seed-1" };
    await createCoinbaseWallet(keyed, {});
    await createCoinbaseWallet(keyed, {});
    await createCoinbaseWallet({ ...keyed, organizationId: "org_other" }, {});
    await createCoinbaseWallet({ ...keyed, projectId: "proj_2" }, {});
    await inClusterScope("mainnet-beta", () =>
      createWallet(
        { provider: "coinbase_cdp", env: COINBASE_ENV },
        { ...UNKEYED, ...keyed },
        createHooks().hooks
      )
    );
    await createCoinbaseWallet(keyed, { COINBASE_CDP_ACCOUNT_NAMESPACE: "staging" });
    await createCoinbaseWallet({ idempotencyKey: "seed-2" }, {});

    // Retries of the same identity are deterministic…
    expect(names[1]).toBe(names[0]);
    // …while every scope dimension yields a distinct account.
    const distinct = [names[0], ...names.slice(2)];
    expect(new Set(distinct).size).toBe(distinct.length);
    for (const name of names) {
      expect(name).toMatch(/^sdp-[0-9a-f]{32}$/);
    }
  });

  it("names an unkeyed create's account freshly every time", async () => {
    const names: string[] = [];
    mockCreateCapturingNames(names);

    await createCoinbaseWallet({}, {});
    await createCoinbaseWallet({}, {});

    expect(names[0]).not.toBe(names[1]);
  });

  it("sends a keyed create's request id as X-Idempotency-Key, and a fresh one for an unkeyed create", async () => {
    const headers: Array<string | null> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      headers.push(new Request(input, init).headers.get("X-Idempotency-Key"));
      return Response.json({ address: CREATED_ADDRESS });
    });

    await createCoinbaseWallet({ idempotencyKey: "req-1" }, {});
    await createCoinbaseWallet({ idempotencyKey: "req-1" }, {});
    await createCoinbaseWallet({}, {});

    expect(headers[0]).toBe("req-1");
    expect(headers[1]).toBe("req-1");
    expect(headers[2]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("does not derive the identity from truncatable tenant identifiers", async () => {
    const names: string[] = [];
    mockCreateCapturingNames(names);

    const longPrefix = `org_${"a".repeat(60)}`;
    await createCoinbaseWallet({ organizationId: `${longPrefix}x`, idempotencyKey: "seed-1" }, {});
    await createCoinbaseWallet({ organizationId: `${longPrefix}y`, idempotencyKey: "seed-1" }, {});

    expect(names[0]).not.toBe(names[1]);
  });

  it("reuses the existing CDP account on already_exists for a keyed create", async () => {
    let requestedName = "";
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const url = request.url;
      if (url.endsWith("/platform/v2/solana/accounts") && request.method === "POST") {
        requestedName = requestNameSchema.parse(JSON.parse(await request.text())).name;
        return Response.json({ errorType: "already_exists" }, { status: 409 });
      }
      if (
        url.endsWith(`/platform/v2/solana/accounts/by-name/${encodeURIComponent(requestedName)}`) &&
        request.method === "GET"
      ) {
        return Response.json({ address: EXISTING_ADDRESS, name: requestedName });
      }
      throw new Error(`Unexpected fetch call: ${request.method} ${url}`);
    });

    await expect(
      createCoinbaseWallet(
        { idempotencyKey: "seed-1" },
        { COINBASE_CDP_ACCOUNT_NAMESPACE: "local" }
      )
    ).resolves.toEqual({ walletId: `cdp_${EXISTING_ADDRESS}`, address: EXISTING_ADDRESS });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fails closed on already_exists for an unkeyed create", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const url = request.url;
      if (url.endsWith("/platform/v2/solana/accounts") && request.method === "POST") {
        return Response.json({ errorType: "already_exists" }, { status: 409 });
      }
      throw new Error(`Unexpected fetch call: ${request.method} ${url}`);
    });

    await expect(createCoinbaseWallet({}, {})).rejects.toThrowError(
      /already exists and this operation does not reuse/i
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("binds CDP JWTs to the expected issuer, audience, and short expiries", async () => {
    const fetchMock = mockCreateCapturingNames([]);

    await createCoinbaseWallet({}, {});

    const call = fetchMock.mock.calls[0];
    assert.isDefined(call);
    const [, init] = call;
    assert.isDefined(init);
    const headers = new Headers(init.headers);
    const authorization = headers.get("authorization");
    assert.isNotNull(authorization);
    const bearer = decodeJwtPayload(authorization.slice("Bearer ".length));
    expect(bearer).toMatchObject({ iss: "cdp", aud: ["cdp_service"], sub: "test-api-key-id" });
    expect(Number(bearer.exp) - Number(bearer.iat)).toBe(120);

    // CDP documents iss/aud for the bearer token only; the wallet-auth token is
    // bound by its short expiry, jti, and request hash instead.
    const walletAuthHeader = headers.get("x-wallet-auth");
    assert.isNotNull(walletAuthHeader);
    const walletAuth = decodeJwtPayload(walletAuthHeader);
    expect(walletAuth.iss).toBeUndefined();
    expect(walletAuth.aud).toBeUndefined();
    expect(walletAuth.jti).toEqual(expect.any(String));
    expect(walletAuth.reqHash).toEqual(expect.any(String));
    expect(walletAuth.nbf).toBe(walletAuth.iat);
    expect(Number(walletAuth.exp) - Number(walletAuth.iat)).toBe(60);
  });

  it.each([
    ["reads data.address", { data: { address: EXISTING_ADDRESS } }, 200, null],
    ["throws when the answer has no address", { data: {} }, 200, /could not be resolved by name/i],
    [
      "throws when the lookup fails",
      { errorType: "not_found" },
      404,
      /could not be resolved by name/i,
    ],
  ] as const)(
    "after already_exists, the by-name lookup %s",
    async (_case, lookupBody, lookupStatus, failure) => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        const url = request.url;
        if (url.endsWith("/platform/v2/solana/accounts") && request.method === "POST") {
          return Response.json({ errorType: "already_exists" }, { status: 409 });
        }
        if (url.includes("/platform/v2/solana/accounts/by-name/") && request.method === "GET") {
          return Response.json(lookupBody, { status: lookupStatus });
        }
        throw new Error(`Unexpected fetch call: ${request.method} ${url}`);
      });

      const creating = createCoinbaseWallet({ idempotencyKey: "seed-1" }, {});

      if (failure === null) {
        await expect(creating).resolves.toEqual({
          walletId: `cdp_${EXISTING_ADDRESS}`,
          address: EXISTING_ADDRESS,
        });
      } else {
        await expect(creating).rejects.toThrowError(failure);
      }
      expect(fetchMock).toHaveBeenCalledTimes(2);
    }
  );
});

describe("privy wallet creation", () => {
  function createPrivy(request: CreateWalletRequest, ...answers: PrivyAnswer[]) {
    const { sent, sender } = recordingSender(async () => {
      const answer = answers.shift();
      if (answer === undefined) throw new Error("No Privy answer queued");
      if (answer instanceof Error) throw answer;
      return answer;
    });
    const creating = createWallet({ provider: "privy", sender }, request, createHooks().hooks);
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
    const PRIVY_APP = { appId: "app-id", appSecret: "app-secret" };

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

  it("gives up on an unanswered keyed create and lookup at each request's deadline", async () => {
    vi.useFakeTimers();
    const { sent, sender } = recordingSender(() => new Promise(() => {}));
    const outcome = expect(
      createWallet({ provider: "privy", sender }, KEYED, createHooks().hooks)
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });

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
      createWallet({ provider: "privy", sender }, UNKEYED, createHooks().hooks).finally(() => {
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

describe("utila wallet creation", () => {
  it.each([
    ["devnet", "networks/solana-devnet"],
    ["mainnet-beta", "networks/solana-mainnet"],
  ] as const)(
    "creates the %s wallet on %s under the normalized vault ID, named by its label",
    async (cluster, network) => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        const url = request.url;
        if (
          url === "https://api.utila.io/v2/vaults/vault_123/wallets" &&
          request.method === "POST"
        ) {
          expect(JSON.parse(await request.text())).toEqual({
            displayName: "Root Wallet",
            networks: [network],
          });
          return Response.json({
            wallet: {
              name: "vaults/vault_123/wallets/wallet_abc",
              solanaDetails: { address: CREATED_ADDRESS },
            },
          });
        }
        throw new Error(`Unexpected fetch call: ${request.method} ${url}`);
      });

      await expect(
        inClusterScope(cluster, () =>
          createWallet(
            { provider: "utila", env: UTILA_ENV },
            { ...UNKEYED, label: "Root Wallet" },
            createHooks().hooks
          )
        )
      ).resolves.toEqual({ walletId: "utila_wallet_abc", address: CREATED_ADDRESS });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    [
      "only the upstream error code",
      Response.json(
        {
          error: {
            code: 403,
            status: "PERMISSION_DENIED",
            message: "authorization: Bearer eyJhbGciOiJSUzI1NiJ9.leaked is not permitted",
          },
        },
        { status: 403 }
      ),
      "Utila CreateWallet failed (403): code=PERMISSION_DENIED",
    ],
    [
      "no upstream detail when the error body has no known code field",
      new Response("<html>authorization: Bearer leaked-token</html>", {
        status: 502,
        headers: { "Content-Type": "text/html" },
      }),
      "Utila CreateWallet failed (502): code=unavailable",
    ],
  ])("reports %s when wallet creation fails", async (_case, answer, message) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(answer);

    await expect(
      inClusterScope("devnet", () =>
        createWallet({ provider: "utila", env: UTILA_ENV }, UNKEYED, createHooks().hooks)
      )
    ).rejects.toMatchObject({ code: "NETWORK_ERROR", message });
  });

  it("uses the injected clock for service account JWTs", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      Response.json({
        wallet: {
          name: "vaults/vault_123/wallets/wallet_clock",
          solanaDetails: { address: CREATED_ADDRESS },
        },
      })
    );
    const now = 1_725_000_000_000;

    await inClusterScope("devnet", () =>
      provisionUtilaWallet(
        { fetch: fetchMock, sleep: async () => undefined, now: () => now },
        {
          serviceAccountEmail: "service-account@example.com",
          serviceAccountPrivateKeyPem: utilaPrivateKeyPem,
          vaultId: "vaults/vault_123",
        },
        {}
      )
    );

    const call = fetchMock.mock.calls[0];
    assert.isDefined(call);
    const [, init] = call;
    assert.isDefined(init);
    const authorization = new Headers(init.headers).get("authorization");
    assert.isNotNull(authorization);
    expect(decodeJwtPayload(authorization.slice("Bearer ".length))).toMatchObject({
      iat: now / 1_000,
      exp: now / 1_000 + 5 * 60,
    });
  });
});

describe("para wallet creation", () => {
  aroundEach((runTest) => inClusterScope("devnet", runTest));
  function createParaWallet() {
    return createWallet({ provider: "para", env: PARA_ENV }, UNKEYED, createHooks().hooks);
  }

  function paraAnswering(readAnswer: (reads: number) => Response) {
    let reads = 0;
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const url = request.url;
      expect(url.startsWith("https://api.beta.getpara.com/")).toBe(true);
      if (url.endsWith("/v1/wallets") && request.method === "POST") {
        return Response.json({ data: { id: "wal_para_123", status: "creating" } });
      }
      if (url.endsWith("/v1/wallets/wal_para_123") && request.method === "GET") {
        reads += 1;
        return readAnswer(reads);
      }
      throw new Error(`Unexpected fetch call: ${request.method} ${url}`);
    });
  }

  const READY = () =>
    Response.json({
      data: {
        id: "wal_para_123",
        type: "SOLANA",
        scheme: "ED25519",
        status: "ready",
        address: CREATED_ADDRESS,
      },
    });
  const NOT_READY = () =>
    Response.json({ message: "wallet address not found after 6315ms" }, { status: 500 });

  it("creates a wallet at the Para API origin once it is ready", async () => {
    const fetchMock = paraAnswering(READY);

    await expect(createParaWallet()).resolves.toEqual({
      walletId: "para_wal_para_123",
      address: CREATED_ADDRESS,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries transient address-not-ready errors while waiting for wallet readiness", async () => {
    const fetchMock = paraAnswering((reads) => (reads === 1 ? NOT_READY() : READY()));

    await expect(createParaWallet()).resolves.toEqual({
      walletId: "para_wal_para_123",
      address: CREATED_ADDRESS,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("bubbles non-retryable para errors", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ message: "invalid request" }, { status: 400 }));

    await expect(createParaWallet()).rejects.toThrowError(/Para API error: 400/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops retrying after max transient address-not-found errors", async () => {
    vi.useFakeTimers();
    const fetchMock = paraAnswering(NOT_READY);

    const failing = expect(createParaWallet()).rejects.toThrowError(/Para API error: 500/i);
    await vi.runAllTimersAsync();
    await failing;
    expect(fetchMock).toHaveBeenCalledTimes(9);
  });
});

type PrivyAnswer = ProviderResponse | Error;

const KEYCHAIN_ENV: KeychainProvisioningEnv = { ENVIRONMENT: "test" };
const COINBASE_ENV: KeychainProvisioningEnv = {
  ENVIRONMENT: "test",
  COINBASE_CDP_API_KEY_ID: "test-api-key-id",
  COINBASE_CDP_API_KEY_SECRET: coinbaseKey.export({ type: "pkcs8", format: "pem" }).toString(),
  COINBASE_CDP_WALLET_SECRET: coinbaseKey
    .export({ type: "pkcs8", format: "der" })
    .toString("base64"),
};
const PARA_ENV: KeychainProvisioningEnv = {
  ENVIRONMENT: "test",
  PARA_API_KEY: "test-para-api-key",
};
const UTILA_ENV: KeychainProvisioningEnv = {
  ENVIRONMENT: "test",
  UTILA_SERVICE_ACCOUNT_EMAIL: "service-account@example.com",
  UTILA_SERVICE_ACCOUNT_PRIVATE_KEY: utilaPrivateKeyPem,
  UTILA_VAULT_ID: "vaults/vault_123",
};

function notCalledWhenCreating(): Promise<never> {
  return Promise.reject(new Error("Wallet creation calls only wallets.createWallet"));
}

/** Stands in for a DFNS-shaped client, whose `wallets.createWallet` the returned mock answers. */
function stubWalletClient(factory: "createDfnsApiClient" | "createIbmHavenApiClient") {
  const create = vi.fn<dfnsClient.DfnsApiClient["wallets"]["createWallet"]>();
  vi.spyOn(dfnsClient, factory).mockResolvedValue({
    wallets: {
      getWallet: notCalledWhenCreating,
      listWallets: notCalledWhenCreating,
      createWallet: create,
    },
    keySignatures: { createSignature: notCalledWhenCreating, getSignature: notCalledWhenCreating },
  });
  return create;
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const payload = token.split(".")[1];
  assert.isDefined(payload);
  return z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(Buffer.from(payload, "base64url").toString()));
}
