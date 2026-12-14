import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import {
  type Address,
  address,
  blockhash,
  compileTransaction,
  createKeyPairFromPrivateKeyBytes,
  generateKeyPair,
  getAddressEncoder,
  getAddressFromPublicKey,
  getBase58Decoder,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  type SignatureBytes,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
} from "@solana/kit";
import { afterEach, aroundEach, assert, describe, expect, it, vi } from "vitest";
import {
  type CustodyClient,
  type CustodyClientHooks,
  type CustodyOperation,
  createCustodyClient,
  type DefinedCustodyProvider,
  isSignatureOver,
  type ProviderCallRecord,
} from "#/client";
import {
  AsyncCreateNotSentError,
  type Proposal,
  ProviderCallError,
  type SignResult,
  type Transfer,
  UnattributedCallError,
} from "#/outcome";
import type {
  DestinationState,
  ProposalStatus,
  ProviderResponse,
  Sender,
  SignRequest,
  TransferAsset,
} from "#/provider";
import { createLocalSender } from "#/providers/local/sender";
import { inClusterScope } from "#/test/cluster-scope";
import { recordingSender } from "#/test/recording-sender";

const seed = crypto.getRandomValues(new Uint8Array(32));
const walletKeys = await createKeyPairFromPrivateKeyBytes(seed);
const walletAddress = await getAddressFromPublicKey(walletKeys.publicKey);
const localSender = await createLocalSender(
  getBase58Decoder().decode(new Uint8Array([...seed, ...getAddressEncoder().encode(walletAddress)]))
);
// Decoded from the wire, its message is a view at offset 0 of the longer transaction bytes.
const transaction = getTransactionDecoder().decode(
  getTransactionEncoder().encode(
    compileTransaction(
      pipe(
        { instructions: [], version: 1 } as const,
        (message) => setTransactionMessageFeePayer(walletAddress, message),
        (message) =>
          setTransactionMessageLifetimeUsingBlockhash(
            {
              blockhash: blockhash("EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N"),
              lastValidBlockHeight: 1000n,
            },
            message
          )
      )
    )
  )
);
const LOCAL_SIGN_REQUEST: SignRequest = {
  wallet: { walletId: "wallet-1", address: walletAddress },
  transaction,
};
/** A Fireblocks vault wallet as SDP stores it: vault 7 under SDP's `fb_` prefix. */
const FIREBLOCKS_SIGN_REQUEST: SignRequest = {
  wallet: { walletId: "fb_7", address: walletAddress },
  transaction,
};
const walletSignature = await signBytes(
  walletKeys.privateKey,
  new Uint8Array(transaction.messageBytes)
);
const otherBytes = await signBytes(walletKeys.privateKey, new Uint8Array([1, 2, 3]));
const otherKey = await signBytes(
  (await generateKeyPair()).privateKey,
  new Uint8Array(transaction.messageBytes)
);

/** The local wallet's answer to a sign request. */
function localSigned(signature: SignatureBytes): ProviderResponse {
  return { status: 200, body: { signature: Buffer.from(signature).toString("base64") } };
}

/** Fireblocks' answer about the sign-only request SDP created as sdp-proposal-1 on vault 7. */
const PROPOSAL_READ = {
  id: "tx-1",
  externalTxId: "sdp-proposal-1",
  operation: "PROGRAM_CALL",
  assetId: "SOL_TEST",
  source: { type: "VAULT_ACCOUNT", id: "7" },
};
function signedMessage(signature: SignatureBytes) {
  return { signature: { fullSig: Buffer.from(signature).toString("hex") } };
}
function proposalSigned(
  signature: SignatureBytes,
  patch: Record<string, unknown>
): ProviderResponse {
  return {
    status: 200,
    body: {
      ...PROPOSAL_READ,
      status: "SIGNED",
      signedMessages: [signedMessage(signature)],
      ...patch,
    },
  };
}
const VAULT_ADDRESSES: ProviderResponse = {
  status: 200,
  body: { addresses: [{ address: walletAddress }] },
};
const USDC = address(WELL_KNOWN_TOKENS.USDC.mints.devnet.address);
/** The vault create, its asset add, and its address read. */
const FIREBLOCKS_WALLET_CREATED: readonly ProviderResponse[] = [
  { status: 200, body: { id: "7" } },
  { status: 200, body: {} },
  VAULT_ADDRESSES,
];

/** The provider each operation runs on, and its answers to the requests the operation sends. */
const SCENARIOS = {
  "wallet.get": { provider: "fireblocks", answers: [VAULT_ADDRESSES] },
  "wallet.create": { provider: "fireblocks", answers: FIREBLOCKS_WALLET_CREATED },
  "wallet.sign": { provider: "local", answers: [localSigned(walletSignature)] },
  "proposal.create": {
    provider: "fireblocks",
    answers: [{ status: 200, body: { id: "tx-1", status: "SUBMITTED" } }],
  },
  "proposal.read": { provider: "fireblocks", answers: [proposalSigned(walletSignature, {})] },
  "proposal.cancel": {
    provider: "fireblocks",
    answers: [{ status: 200, body: { success: true } }],
  },
  "async_transaction.create": {
    provider: "fireblocks",
    answers: [VAULT_ADDRESSES, { status: 200, body: { id: "tx-1", status: "SUBMITTED" } }],
  },
  "async_transaction.read": {
    provider: "fireblocks",
    answers: [proposalSigned(walletSignature, {})],
  },
  "async_transaction.cancel": {
    provider: "fireblocks",
    answers: [{ status: 200, body: { success: true } }],
  },
  "transfer.create": {
    provider: "fireblocks",
    answers: [{ status: 200, body: { id: "t-1", status: "SUBMITTED" } }],
  },
  "transfer.read": {
    provider: "fireblocks",
    answers: [
      {
        status: 200,
        body: {
          id: "t-1",
          status: "PENDING_AUTHORIZATION",
          externalTxId: "sdp-transfer-1",
          operation: "TRANSFER",
          assetId: "USDC_SOL_TEST",
          source: { type: "VAULT_ACCOUNT", id: "7" },
        },
      },
    ],
  },
  "transfer.cancel": {
    provider: "fireblocks",
    answers: [{ status: 200, body: { success: true } }],
  },
  "transfer.asset": {
    provider: "fireblocks",
    answers: [
      {
        status: 200,
        body: [
          {
            id: "USDC_SOL_TEST",
            type: "SOL_ASSET",
            nativeAsset: "SOL_TEST",
            issuerAddress: USDC,
            decimals: 6,
          },
        ],
      },
    ],
  },
  "transfer.destination": {
    provider: "fireblocks",
    answers: [
      {
        status: 200,
        body: [
          {
            id: "wallet-1",
            name: "Payee",
            assets: [{ id: "USDC_SOL_TEST", address: walletAddress, status: "APPROVED" }],
          },
        ],
      },
      { status: 200, body: [] },
    ],
  },
} as const satisfies Record<
  CustodyOperation,
  { provider: DefinedCustodyProvider; answers: readonly ProviderResponse[] }
>;

/** A client on `provider` whose sender records each request and answers it with the next answer. */
function answeringClient(
  provider: DefinedCustodyProvider,
  hooks: CustodyClientHooks,
  answers: readonly ProviderResponse[]
) {
  const queue = [...answers];
  const { sent, sender } = recordingSender(async (request) => {
    const answer = queue.shift();
    assert.isDefined(answer, `No answer queued for ${request.method} ${request.path}`);
    return answer;
  });
  return { sent, client: createCustodyClient(provider, sender, hooks) };
}

function scenarioClient(operation: CustodyOperation, hooks: CustodyClientHooks) {
  return answeringClient(SCENARIOS[operation].provider, hooks, SCENARIOS[operation].answers);
}

const unused: Sender = async () => {
  throw new Error("No request expected");
};
const ADMITTED = async () => {};

function recorder(admit: CustodyClientHooks["admit"]) {
  const records: ProviderCallRecord[] = [];
  const hooks: CustodyClientHooks = { admit, onCall: (record) => records.push(record) };
  return { records, hooks };
}

function record(
  operation: CustodyOperation,
  end:
    | {
        outcome: "succeeded";
        verdict: Extract<ProviderCallRecord, { outcome: "succeeded" }>["verdict"];
      }
    | { outcome: "failed"; cause: Error }
): ProviderCallRecord {
  return {
    provider: SCENARIOS[operation].provider,
    operation,
    durationMs: expect.any(Number),
    ...end,
  };
}

type ClientAnswer =
  | { address: Address }
  | { walletId: string; address: Address }
  | import("#/outcome").AsyncTransaction
  | SignResult
  | Proposal
  | Transfer
  | ProposalStatus
  | TransferAsset
  | DestinationState
  | null
  | boolean;

const INVOKE = {
  "wallet.get": (client, signal?) => client.getWallet("fb_7", signal),
  "wallet.create": (client, signal?) => {
    assert.isDefined(client.createWallet);
    return client.createWallet(
      {
        organizationId: "org-1",
        projectId: "project-1",
        idempotencyKey: "create-1",
        externalId: null,
        displayName: "sdp-org-1",
        label: null,
      },
      signal
    );
  },
  "wallet.sign": (client, signal?) => {
    assert.isDefined(client.sign);
    return client.sign(LOCAL_SIGN_REQUEST, signal);
  },
  "proposal.create": (client, signal?) => {
    assert.isDefined(client.proposal);
    return client.proposal.create(
      { ...FIREBLOCKS_SIGN_REQUEST, externalId: "sdp-proposal-1" },
      signal
    );
  },
  "proposal.read": (client, signal?) => {
    assert.isDefined(client.proposal);
    return client.proposal.read({ by: "provider_id", id: "tx-1" }, FIREBLOCKS_SIGN_REQUEST, signal);
  },
  "proposal.cancel": (client, signal?) => {
    assert.isDefined(client.proposal);
    return client.proposal.cancel("tx-1", signal);
  },
  "async_transaction.create": (client, signal?) => {
    assert.isDefined(client.asyncTransaction);
    return client.asyncTransaction.create(
      {
        ...FIREBLOCKS_SIGN_REQUEST,
        externalId: "sdp-proposal-1",
        approvalDeadline: new Date(Date.now() + 60_000),
      },
      signal
    );
  },
  "async_transaction.read": (client, signal?) => {
    assert.isDefined(client.asyncTransaction);
    return client.asyncTransaction.read(
      { by: "provider_id", id: "tx-1" },
      FIREBLOCKS_SIGN_REQUEST.wallet,
      signal
    );
  },
  "async_transaction.cancel": (client, signal?) => {
    assert.isDefined(client.asyncTransaction);
    return client.asyncTransaction.cancel("tx-1", signal);
  },
  "transfer.create": (client, signal?) => {
    assert.isDefined(client.transfer);
    return client.transfer.create(
      {
        externalId: "sdp-transfer-1",
        wallet: FIREBLOCKS_SIGN_REQUEST.wallet,
        assetId: "USDC_SOL_TEST",
        destinationAddress: walletAddress,
        amount: "1.5",
        note: "Payment pay_1",
      },
      signal
    );
  },
  "transfer.read": (client, signal?) => {
    assert.isDefined(client.transfer);
    return client.transfer.read(
      { by: "external_id", id: "sdp-transfer-1" },
      { wallet: FIREBLOCKS_SIGN_REQUEST.wallet, assetId: "USDC_SOL_TEST" },
      signal
    );
  },
  "transfer.cancel": (client, signal?) => {
    assert.isDefined(client.transfer);
    return client.transfer.cancel("t-1", signal);
  },
  "transfer.asset": (client, signal?) => {
    assert.isDefined(client.transfer);
    return client.transfer.asset({ mint: USDC }, signal);
  },
  "transfer.destination": (client, signal?) => {
    assert.isDefined(client.transfer);
    return client.transfer.destination(
      { assetId: "USDC_SOL_TEST", address: walletAddress },
      signal
    );
  },
} as const satisfies Record<
  CustodyOperation,
  (client: CustodyClient, signal?: AbortSignal) => Promise<ClientAnswer>
>;

/** Each client call that reads a provider's answer about a sign-only request. */
const READ_PROPOSAL = {
  "proposal.read": INVOKE["proposal.read"],
  "proposal status": (client: CustodyClient) => {
    assert.isDefined(client.proposal);
    return client.proposal.status(
      { by: "provider_id", id: "tx-1" },
      FIREBLOCKS_SIGN_REQUEST.wallet
    );
  },
} as const;
const WALLET_SIGNED = signedMessage(walletSignature);
const BROADCAST = proposalSigned(walletSignature, { txHash: "5VERv8NMvzbJMEkV8xnrLkEaWRtSz" });
const UNSIGNED = proposalSigned(walletSignature, { signedMessages: [] });
const SIGNED_TWICE = proposalSigned(walletSignature, {
  signedMessages: [WALLET_SIGNED, WALLET_SIGNED],
});
const OTHER_VAULTS = proposalSigned(walletSignature, {
  source: { type: "VAULT_ACCOUNT", id: "8" },
});

async function providerCallError(call: Promise<ClientAnswer>): Promise<ProviderCallError> {
  const thrown = await call.then(
    () => {
      throw new Error("The provider call succeeded");
    },
    (error: unknown) => error
  );
  assert.instanceOf(thrown, ProviderCallError);
  return thrown;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("createCustodyClient", () => {
  aroundEach((runTest) => inClusterScope("devnet", runTest));

  it("returns the local wallet's signature over exactly the message bytes it was asked to sign", async () => {
    const { sent, sender } = recordingSender(localSender);
    const client = createCustodyClient("local", sender, recorder(ADMITTED).hooks);

    await expect(INVOKE["wallet.sign"](client)).resolves.toEqual({
      phase: "signed",
      signature: walletSignature,
      providerStatus: "signed",
    });
    expect(sent).toEqual([
      {
        method: "POST",
        path: "/sign",
        body: { message: Buffer.from(transaction.messageBytes).toString("base64") },
      },
    ]);
  });

  it.each([
    ["wallet.sign", "local", localSigned(otherKey)],
    ["proposal.read", "fireblocks", proposalSigned(otherBytes, {})],
  ] as const)(
    "refuses a %s answer whose signature is not the wallet's over the transaction, naming %s and no conflict reason",
    async (operation, provider, answer) => {
      const { records, hooks } = recorder(ADMITTED);
      const { client } = answeringClient(provider, hooks, [answer]);

      const error = await providerCallError(INVOKE[operation](client));

      expect(error).toMatchObject({ provider, operation, httpStatus: null, outcome: "unknown" });
      expect(error.fault).toStrictEqual({ kind: "invalid_signature" });
      expect(records).toEqual([record(operation, { outcome: "failed", cause: error })]);
    }
  );

  it.each([
    ["proposal.read", "put on chain", BROADCAST, "proposal.read", "broadcast", null],
    [
      "proposal.read",
      "signed with no signature",
      UNSIGNED,
      "proposal.read",
      "signature_count",
      null,
    ],
    ["proposal.read", "signed twice", SIGNED_TWICE, "proposal.read", "signature_count", null],
    ["proposal status", "put on chain", BROADCAST, "proposal.read", "broadcast", null],
    [
      "proposal status",
      "signed with no signature",
      UNSIGNED,
      "proposal.read",
      "signature_count",
      null,
    ],
    ["proposal status", "signed twice", SIGNED_TWICE, "proposal.read", "signature_count", null],
    ["proposal.read", "about another vault", OTHER_VAULTS, "proposal.read", "other_request", 200],
  ] as const)(
    "refuses a %s answer %s as a Fireblocks %s conflict over %s",
    async (call, _case, answer, operation, reason, httpStatus) => {
      const { client } = answeringClient("fireblocks", recorder(ADMITTED).hooks, [answer]);

      const error = await providerCallError(READ_PROPOSAL[call](client));

      expect(error).toMatchObject({
        provider: "fireblocks",
        operation,
        fault: { kind: "conflict", reason },
        httpStatus,
      });
    }
  );

  it("runs the async dispatch fence after preflight and refuses without a POST if it fails", async () => {
    const { hooks } = recorder(ADMITTED);
    const { sent, client } = scenarioClient("async_transaction.create", {
      ...hooks,
      beforeAsyncCreate: async () => {
        expect(sent.map((request) => request.method)).toEqual(["GET"]);
        throw new Error("Dispatch claim expired");
      },
    });
    await expect(INVOKE["async_transaction.create"](client)).rejects.toBeInstanceOf(
      AsyncCreateNotSentError
    );
    expect(sent.map((request) => request.method)).toEqual(["GET"]);
  });

  it("rechecks async admission after the vault preflight and before its POST", async () => {
    const admit = vi
      .fn(ADMITTED)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Permission revoked during vault preflight"));
    const { hooks } = recorder(admit);
    const { sent, client } = scenarioClient("async_transaction.create", hooks);
    await expect(INVOKE["async_transaction.create"](client)).rejects.toBeInstanceOf(
      AsyncCreateNotSentError
    );
    expect(admit).toHaveBeenCalledTimes(2);
    expect(sent.map((request) => request.method)).toEqual(["GET"]);
  });

  it.each([
    "wallet.sign",
    "proposal.create",
    "async_transaction.create",
    "transfer.create",
  ] as const)("stops a refused %s before anything reaches the provider", async (operation) => {
    const refusal = new Error("Not admitted");
    const { records, hooks } = recorder(async () => {
      throw refusal;
    });
    const { sent, client } = scenarioClient(operation, hooks);

    await expect(INVOKE[operation](client)).rejects.toBe(refusal);
    expect(sent).toEqual([]);
    expect(records).toEqual([]);
  });

  it.each([
    ["wallet.get", { address: walletAddress }],
    ["wallet.create", { walletId: "fb_7", address: walletAddress }],
    [
      "proposal.read",
      { phase: "signed", providerId: "tx-1", providerStatus: "SIGNED", signature: walletSignature },
    ],
    ["proposal.cancel", true],
    [
      "transfer.read",
      {
        phase: "pending",
        providerId: "t-1",
        providerStatus: "PENDING_AUTHORIZATION",
        providerSubStatus: null,
      },
    ],
    ["transfer.cancel", true],
    ["transfer.asset", { assetId: "USDC_SOL_TEST", decimals: 6 }],
    ["transfer.destination", "approved"],
  ] as const)("runs %s without asking for admission", async (operation, answer) => {
    const admit = vi.fn(async () => {
      throw new Error("Not admitted");
    });
    const { client } = scenarioClient(operation, recorder(admit).hooks);

    await expect(INVOKE[operation](client)).resolves.toEqual(answer);
    expect(admit).not.toHaveBeenCalled();
  });

  it.each([
    ["wallet.get", null],
    ["wallet.create", null],
    ["wallet.sign", { phase: "signed", providerStatus: "signed" }],
    ["async_transaction.create", { phase: "pending", providerStatus: "SUBMITTED" }],
    ["async_transaction.read", { phase: "executing", providerStatus: "SIGNED" }],
    ["async_transaction.cancel", null],
    ["proposal.read", { phase: "signed", providerStatus: "SIGNED" }],
    ["proposal.cancel", null],
    ["transfer.create", { phase: "pending", providerStatus: "SUBMITTED" }],
    ["transfer.read", { phase: "pending", providerStatus: "PENDING_AUTHORIZATION" }],
    ["transfer.cancel", null],
    ["transfer.asset", null],
    ["transfer.destination", null],
  ] as const)("records one succeeded %s call with verdict %j", async (operation, verdict) => {
    const { records, hooks } = recorder(ADMITTED);
    const { client } = scenarioClient(operation, hooks);

    await INVOKE[operation](client);

    expect(records).toEqual([record(operation, { outcome: "succeeded", verdict })]);
  });

  it("records a read of a proposal the provider does not hold with no verdict", async () => {
    const { records, hooks } = recorder(ADMITTED);
    const { client } = answeringClient("fireblocks", hooks, [
      { status: 404, body: { code: 1404 } },
    ]);

    await expect(INVOKE["proposal.read"](client)).resolves.toBeNull();
    expect(records).toEqual([record("proposal.read", { outcome: "succeeded", verdict: null })]);
  });

  it("reads a signed proposal's status without its signature, recorded as a proposal.read without a verdict or admission", async () => {
    const admit = vi.fn(async () => {
      throw new Error("Not admitted");
    });
    const { records, hooks } = recorder(admit);
    const { sent, client } = answeringClient("fireblocks", hooks, [
      proposalSigned(walletSignature, {}),
    ]);

    await expect(READ_PROPOSAL["proposal status"](client)).resolves.toStrictEqual({
      providerId: "tx-1",
      phase: "signed",
      providerStatus: "SIGNED",
    });
    expect(sent).toEqual([{ method: "GET", path: "/v1/transactions/tx-1" }]);
    expect(admit).not.toHaveBeenCalled();
    expect(records).toEqual([record("proposal.read", { outcome: "succeeded", verdict: null })]);
  });

  it("hands the provider its own wallet id and returns a created wallet under SDP's prefix", async () => {
    const { sent, client } = answeringClient("fireblocks", recorder(ADMITTED).hooks, [
      VAULT_ADDRESSES,
      ...FIREBLOCKS_WALLET_CREATED,
    ]);

    await expect(INVOKE["wallet.get"](client)).resolves.toEqual({ address: walletAddress });
    await expect(INVOKE["wallet.create"](client)).resolves.toEqual({
      walletId: "fb_7",
      address: walletAddress,
    });
    expect(sent[0]).toEqual({
      method: "GET",
      path: "/v1/vault/accounts/7/SOL_TEST/addresses_paginated",
    });
  });

  it("ends a call whose sender throws as one the provider may have executed", async () => {
    const transport = new TypeError("fetch failed");
    const { records, hooks } = recorder(ADMITTED);
    const client = createCustodyClient(
      "local",
      async () => {
        throw transport;
      },
      hooks
    );

    const error = await providerCallError(INVOKE["wallet.sign"](client));

    expect(error).toMatchObject({ kind: "no_answer", httpStatus: null, outcome: "unknown" });
    expect(error.cause).toBe(transport);
    expect(records).toEqual([record("wallet.sign", { outcome: "failed", cause: error })]);
  });

  it("names the provider and operation on a failure the sender throws, keeping its fault and status", async () => {
    const { records, hooks } = recorder(ADMITTED);
    const client = createCustodyClient(
      "local",
      async () => {
        throw new UnattributedCallError({ kind: "rate_limited" }, 429);
      },
      hooks
    );

    const error = await providerCallError(INVOKE["wallet.sign"](client));

    expect(error).toMatchObject({
      provider: "local",
      operation: "wallet.sign",
      httpStatus: 429,
      outcome: "refused",
      message: "Local Signer wallet.sign failed (rate_limited, HTTP 429)",
    });
    expect(error.fault).toStrictEqual({ kind: "rate_limited" });
    expect(records).toEqual([record("wallet.sign", { outcome: "failed", cause: error })]);
  });

  it("surfaces the caller's abort as the caller's reason and stops the sender", async () => {
    const signals: AbortSignal[] = [];
    const { records, hooks } = recorder(ADMITTED);
    const client = createCustodyClient(
      "local",
      (_request, signal) => {
        signals.push(signal);
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("socket closed")));
        });
      },
      hooks
    );
    const caller = new AbortController();
    const reason = new Error("Caller gave up");

    const call = INVOKE["wallet.sign"](client, caller.signal);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    caller.abort(reason);

    await expect(call).rejects.toBe(reason);
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    expect(records).toEqual([record("wallet.sign", { outcome: "failed", cause: reason })]);
  });

  it("returns an already aborted caller's reason without asking admission or sending", async () => {
    const admit = vi.fn(ADMITTED);
    const { records, hooks } = recorder(admit);
    const { sent, client } = scenarioClient("wallet.sign", hooks);
    const reason = new Error("Caller gave up");

    await expect(INVOKE["wallet.sign"](client, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(admit).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(records).toEqual([]);
  });

  it("ends a request the provider never answers at its deadline", async () => {
    vi.useFakeTimers();
    const { records, hooks } = recorder(ADMITTED);
    const client = createCustodyClient("local", () => new Promise(() => {}), hooks);

    const failure = providerCallError(INVOKE["wallet.sign"](client));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(records).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    const error = await failure;

    expect(error).toMatchObject({ kind: "no_answer", outcome: "unknown" });
    expect(records).toEqual([
      { ...record("wallet.sign", { outcome: "failed", cause: error }), durationMs: 10_000 },
    ]);
  });

  it("gives every request its own deadline, so a slow first answer leaves the second its full time", async () => {
    vi.useFakeTimers();
    const { records, hooks } = recorder(ADMITTED);
    const { sent, sender } = recordingSender((request) =>
      request.path === "/v1/vault/accounts"
        ? new Promise((resolve) =>
            setTimeout(() => resolve({ status: 200, body: { id: "7" } }), 6_000)
          )
        : new Promise(() => {})
    );
    const client = createCustodyClient("fireblocks", sender, hooks);

    const failure = providerCallError(INVOKE["wallet.create"](client));
    await vi.advanceTimersByTimeAsync(15_999);
    expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "POST /v1/vault/accounts",
      "POST /v1/vault/accounts/7/SOL_TEST",
    ]);
    expect(records).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    const error = await failure;

    expect(error).toMatchObject({ kind: "no_answer", httpStatus: null, outcome: "unknown" });
    expect(records).toEqual([
      { ...record("wallet.create", { outcome: "failed", cause: error }), durationMs: 16_000 },
    ]);
  });

  it("sends nothing more once the caller has ended the call", async () => {
    vi.useFakeTimers();
    const { records, hooks } = recorder(ADMITTED);
    // The vault lists no address yet, so the create waits a second before reading it again.
    const { sent, client } = answeringClient("fireblocks", hooks, [
      ...FIREBLOCKS_WALLET_CREATED.slice(0, 2),
      { status: 200, body: { addresses: [] } },
    ]);
    const caller = new AbortController();
    const reason = new Error("Caller gave up");

    const call = INVOKE["wallet.create"](client, caller.signal);
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toHaveLength(3);
    caller.abort(reason);
    await expect(call).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sent).toHaveLength(3);
    expect(records).toEqual([record("wallet.create", { outcome: "failed", cause: reason })]);
  });

  it("offers only the handlers the provider defines", () => {
    const { hooks } = recorder(ADMITTED);
    const privy = createCustodyClient("privy", unused, hooks);

    expect(privy.proposal).toBeUndefined();
    expect(privy.transfer).toBeUndefined();
    expect(createCustodyClient("fireblocks", unused, hooks).sign).toBeUndefined();
  });
});

const signer = await generateKeyPair();
const signerAddress = await getAddressFromPublicKey(signer.publicKey);
const otherAddress = await getAddressFromPublicKey((await generateKeyPair()).publicKey);
const message = new Uint8Array([1, 2, 3, 4]);
const signature = await signBytes(signer.privateKey, message);

describe("isSignatureOver", () => {
  it.each([
    ["other bytes", signerAddress, new Uint8Array([1, 2, 3, 5])],
    ["another address", otherAddress, message],
  ] as const)("refuses the signature checked against %s", async (_label, address, bytes) => {
    await expect(isSignatureOver(address, signature, bytes)).resolves.toBe(false);
  });

  it("checks a view shorter than its buffer against the view's bytes only", async () => {
    const backing = new Uint8Array([...message, 9, 9, 9]);
    const view = backing.subarray(0, message.length);

    await expect(isSignatureOver(signerAddress, signature, view)).resolves.toBe(true);
    await expect(
      isSignatureOver(signerAddress, await signBytes(signer.privateKey, backing), view)
    ).resolves.toBe(false);
  });
});
