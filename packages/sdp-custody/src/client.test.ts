import {
  type Address,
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
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
} from "@solana/kit";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import {
  type CustodyClient,
  type CustodyClientHooks,
  type CustodyOperation,
  createCustodyClient,
  type ProviderCallRecord,
} from "#/client";
import { type Proposal, ProviderCallError, type SignResult, type Transfer } from "#/outcome";
import type { CustodyProviderDefinition, ProposalStatus, Sender, SignRequest } from "#/provider";
import { localProvider } from "#/providers/local/definition";
import { createLocalSender } from "#/providers/local/sender";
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
const SIGN_REQUEST: SignRequest = {
  wallet: { walletId: "wallet-1", address: walletAddress },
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

const REFUSED: SignResult = {
  phase: "failed",
  reason: "policy",
  providerStatus: "BLOCKED_BY_POLICY",
};
const SIGNED_READING: Proposal = {
  phase: "signed",
  signature: walletSignature,
  providerStatus: "COMPLETED",
  providerId: "p-1",
};

const TRANSFER_SUBMITTED: Transfer = {
  phase: "pending",
  providerId: "t-1",
  providerStatus: "SUBMITTED",
  providerSubStatus: null,
};
const TRANSFER_EXECUTING: Transfer = {
  phase: "executing",
  providerId: "t-1",
  providerStatus: "BROADCASTING",
  providerSubStatus: null,
};

interface ProviderAnswers {
  sign: SignResult;
  read: Proposal | null;
}
const ANSWERS: ProviderAnswers = { sign: REFUSED, read: SIGNED_READING };

/** A provider whose every handler sends one request and returns a fixed verdict. */
function fakeProvider(answers: ProviderAnswers): CustodyProviderDefinition {
  return {
    id: "fireblocks",
    walletIdPrefix: null,
    async getWallet(send, walletId) {
      await send({ method: "GET", path: `/wallets/${walletId}` });
      return { address: walletAddress };
    },
    async createWallet(send, { idempotencyKey }) {
      await send({ method: "POST", path: "/wallets", body: { idempotencyKey } });
      return { walletId: "wallet-2", address: walletAddress };
    },
    async sign(send) {
      await send({ method: "POST", path: "/sign" });
      return answers.sign;
    },
    proposal: {
      async create(send, { externalId }) {
        await send({ method: "POST", path: "/proposals", body: { externalId } });
        return { phase: "pending", providerStatus: "PENDING_SIGNATURE", providerId: "p-1" };
      },
      async read(send, ref) {
        await send({ method: "GET", path: `/proposals/${ref.id}` });
        return answers.read;
      },
      async status(send, ref) {
        await send({ method: "GET", path: `/proposals/${ref.id}` });
        return { providerId: "p-1", providerStatus: "BROADCASTING" };
      },
      async cancel(send, providerId) {
        await send({ method: "POST", path: `/proposals/${providerId}/cancel` });
        return true;
      },
    },
    transfer: {
      async create(send, { externalId }) {
        await send({ method: "POST", path: "/transfers", body: { externalId } });
        return TRANSFER_SUBMITTED;
      },
      async read(send, ref) {
        await send({ method: "GET", path: `/transfers/${ref.id}` });
        return TRANSFER_EXECUTING;
      },
      async cancel(send, providerId) {
        await send({ method: "POST", path: `/transfers/${providerId}/cancel` });
        return true;
      },
    },
  };
}

const answering: Sender = async () => ({ status: 200, body: {} });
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
  return { provider: "fireblocks", operation, durationMs: expect.any(Number), ...end };
}

type ClientAnswer =
  | { address: Address }
  | { walletId: string; address: Address }
  | SignResult
  | Proposal
  | Transfer
  | ProposalStatus
  | null
  | boolean;
const TRANSFER_REQUEST = {
  externalId: "sdp-transfer-1",
  wallet: SIGN_REQUEST.wallet,
  assetId: "USDC_SOL_TEST",
  destinationAddress: walletAddress,
  amount: "1.5",
  note: "Payment pay_1",
};

const CREATE_WALLET_REQUEST = {
  organizationId: "org-1",
  projectId: "project-1",
  idempotencyKey: "create-1",
  externalId: null,
  displayName: "sdp-org-1",
  label: null,
};

const INVOKE = {
  "wallet.get": (client, signal?) => client.getWallet("wallet-1", signal),
  "wallet.create": (client, signal?) => {
    assert.isDefined(client.createWallet);
    return client.createWallet(CREATE_WALLET_REQUEST, signal);
  },
  "wallet.sign": (client, signal?) => {
    assert.isDefined(client.sign);
    return client.sign(SIGN_REQUEST, signal);
  },
  "proposal.create": (client, signal?) => {
    assert.isDefined(client.proposal);
    return client.proposal.create({ ...SIGN_REQUEST, externalId: "sdp-proposal-1" }, signal);
  },
  "proposal.read": (client, signal?) => {
    assert.isDefined(client.proposal);
    return client.proposal.read({ by: "provider_id", id: "p-1" }, SIGN_REQUEST, signal);
  },
  "proposal.cancel": (client, signal?) => {
    assert.isDefined(client.proposal);
    return client.proposal.cancel("p-1", signal);
  },
  "transfer.create": (client, signal?) => {
    assert.isDefined(client.transfer);
    return client.transfer.create(TRANSFER_REQUEST, signal);
  },
  "transfer.read": (client, signal?) => {
    assert.isDefined(client.transfer);
    return client.transfer.read(
      { by: "external_id", id: "sdp-transfer-1" },
      { wallet: SIGN_REQUEST.wallet, assetId: "USDC_SOL_TEST" },
      signal
    );
  },
  "transfer.cancel": (client, signal?) => {
    assert.isDefined(client.transfer);
    return client.transfer.cancel("t-1", signal);
  },
} as const satisfies Record<
  CustodyOperation,
  (client: CustodyClient, signal?: AbortSignal) => Promise<ClientAnswer>
>;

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
  it("returns the local wallet's signature over exactly the message bytes it was asked to sign", async () => {
    const { records, hooks } = recorder(ADMITTED);
    const { sent, sender } = recordingSender(localSender);
    const client = createCustodyClient(localProvider, sender, hooks);

    await expect(INVOKE["wallet.sign"](client)).resolves.toEqual({
      phase: "signed",
      signature: walletSignature,
      providerStatus: "signed",
    });
    await expect(INVOKE["wallet.get"](client)).resolves.toEqual({ address: walletAddress });
    expect(sent).toEqual([
      {
        method: "POST",
        path: "/sign",
        body: { message: Buffer.from(transaction.messageBytes).toString("base64") },
      },
      { method: "GET", path: "/wallet" },
    ]);
    expect(records).toEqual([
      {
        provider: "local",
        operation: "wallet.sign",
        durationMs: expect.any(Number),
        outcome: "succeeded",
        verdict: { phase: "signed", providerStatus: "signed" },
      },
      {
        provider: "local",
        operation: "wallet.get",
        durationMs: expect.any(Number),
        outcome: "succeeded",
        verdict: null,
      },
    ]);
  });

  it.each([
    ["wallet.sign", "the wallet's signature over other bytes", otherBytes],
    ["wallet.sign", "another key's signature over the transaction", otherKey],
    ["proposal.read", "the wallet's signature over other bytes", otherBytes],
    ["proposal.read", "another key's signature over the transaction", otherKey],
  ] as const)("refuses a %s answer carrying %s", async (operation, _label, signature) => {
    const { records, hooks } = recorder(ADMITTED);
    const client = createCustodyClient(
      fakeProvider({
        sign: { phase: "signed", signature, providerStatus: "COMPLETED" },
        read: { phase: "signed", signature, providerStatus: "COMPLETED", providerId: "p-1" },
      }),
      answering,
      hooks
    );

    const error = await providerCallError(INVOKE[operation](client));

    expect(error).toMatchObject({ kind: "invalid_signature", outcome: "unknown" });
    expect(records).toEqual([record(operation, { outcome: "failed", cause: error })]);
  });

  it.each(["wallet.sign", "proposal.create", "transfer.create"] as const)(
    "stops a refused %s before anything reaches the provider",
    async (operation) => {
      const refusal = new Error("Not admitted");
      const { records, hooks } = recorder(async () => {
        throw refusal;
      });
      const { sent, sender } = recordingSender(answering);
      const client = createCustodyClient(fakeProvider(ANSWERS), sender, hooks);

      await expect(INVOKE[operation](client)).rejects.toBe(refusal);
      expect(sent).toEqual([]);
      expect(records).toEqual([]);
    }
  );

  it.each([
    ["wallet.get", { address: walletAddress }],
    ["wallet.create", { walletId: "wallet-2", address: walletAddress }],
    ["proposal.read", SIGNED_READING],
    ["proposal.cancel", true],
    ["transfer.read", TRANSFER_EXECUTING],
    ["transfer.cancel", true],
  ] as const)("runs %s without asking for admission", async (operation, answer) => {
    const admit = vi.fn(async () => {
      throw new Error("Not admitted");
    });
    const { sent, sender } = recordingSender(answering);
    const client = createCustodyClient(fakeProvider(ANSWERS), sender, recorder(admit).hooks);

    await expect(INVOKE[operation](client)).resolves.toEqual(answer);
    expect(sent).toHaveLength(1);
    expect(admit).not.toHaveBeenCalled();
  });

  it.each([
    ["wallet.get", null, ANSWERS],
    ["wallet.create", null, ANSWERS],
    ["wallet.sign", { phase: "failed", providerStatus: "BLOCKED_BY_POLICY" }, ANSWERS],
    ["proposal.create", { phase: "pending", providerStatus: "PENDING_SIGNATURE" }, ANSWERS],
    ["proposal.read", { phase: "signed", providerStatus: "COMPLETED" }, ANSWERS],
    ["proposal.read", null, { ...ANSWERS, read: null }],
    ["proposal.cancel", null, ANSWERS],
    ["transfer.create", { phase: "pending", providerStatus: "SUBMITTED" }, ANSWERS],
    ["transfer.read", { phase: "executing", providerStatus: "BROADCASTING" }, ANSWERS],
    ["transfer.cancel", null, ANSWERS],
  ] as const)(
    "records one succeeded %s call with verdict %j",
    async (operation, verdict, answers) => {
      const { records, hooks } = recorder(ADMITTED);
      const client = createCustodyClient(fakeProvider(answers), answering, hooks);

      await INVOKE[operation](client);

      expect(records).toEqual([record(operation, { outcome: "succeeded", verdict })]);
    }
  );

  it("records a proposal status read as a proposal.read without a verdict or admission", async () => {
    const admit = vi.fn(async () => {
      throw new Error("Not admitted");
    });
    const { records, hooks } = recorder(admit);
    const client = createCustodyClient(fakeProvider(ANSWERS), answering, hooks);
    assert.isDefined(client.proposal);

    await expect(
      client.proposal.status({ by: "provider_id", id: "p-1" }, SIGN_REQUEST.wallet)
    ).resolves.toEqual({ providerId: "p-1", providerStatus: "BROADCASTING" });
    expect(admit).not.toHaveBeenCalled();
    expect(records).toEqual([record("proposal.read", { outcome: "succeeded", verdict: null })]);
  });

  it("ends a call whose sender throws as one the provider may have executed", async () => {
    const transport = new TypeError("fetch failed");
    const { records, hooks } = recorder(ADMITTED);
    const client = createCustodyClient(
      fakeProvider(ANSWERS),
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

  it("passes a provider call error from the sender through unchanged", async () => {
    const rateLimited = new ProviderCallError("rate_limited", 429);
    const { records, hooks } = recorder(ADMITTED);
    const client = createCustodyClient(
      fakeProvider(ANSWERS),
      async () => {
        throw rateLimited;
      },
      hooks
    );

    await expect(INVOKE["wallet.sign"](client)).rejects.toBe(rateLimited);
    expect(records).toEqual([record("wallet.sign", { outcome: "failed", cause: rateLimited })]);
  });

  it("surfaces the caller's abort as the caller's reason and stops the sender", async () => {
    const signals: AbortSignal[] = [];
    const { records, hooks } = recorder(ADMITTED);
    const client = createCustodyClient(
      fakeProvider(ANSWERS),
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
    const { sent, sender } = recordingSender(answering);
    const client = createCustodyClient(fakeProvider(ANSWERS), sender, hooks);
    const reason = new Error("Caller gave up");

    await expect(INVOKE["wallet.sign"](client, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(admit).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(records).toEqual([]);
  });

  it("ends a request the provider never answers at its deadline", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const { records, hooks } = recorder(ADMITTED);
    const client = createCustodyClient(
      fakeProvider(ANSWERS),
      (_request, signal) => {
        signals.push(signal);
        return new Promise(() => {});
      },
      hooks
    );

    const failure = providerCallError(INVOKE["wallet.sign"](client));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(records).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    const error = await failure;

    expect(error).toMatchObject({ kind: "no_answer", outcome: "unknown" });
    expect(signals.map((signal) => signal.reason)).toEqual([error]);
    expect(records).toEqual([
      { ...record("wallet.sign", { outcome: "failed", cause: error }), durationMs: 10_000 },
    ]);
  });

  it("gives every request its own deadline, so a slow first answer leaves the second its full time", async () => {
    vi.useFakeTimers();
    const { records, hooks } = recorder(ADMITTED);
    const { sent, sender } = recordingSender((request) =>
      request.path === "/sign"
        ? new Promise((resolve) => setTimeout(() => resolve({ status: 200, body: {} }), 6_000))
        : new Promise(() => {})
    );
    const client = createCustodyClient(
      {
        ...fakeProvider(ANSWERS),
        async sign(send) {
          await send({ method: "POST", path: "/sign" });
          await send({ method: "GET", path: "/sign/status" });
          return REFUSED;
        },
      },
      sender,
      hooks
    );

    const failure = providerCallError(INVOKE["wallet.sign"](client));
    await vi.advanceTimersByTimeAsync(15_999);
    expect(sent).toEqual([
      { method: "POST", path: "/sign" },
      { method: "GET", path: "/sign/status" },
    ]);
    expect(records).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    const error = await failure;

    expect(error).toMatchObject({ kind: "no_answer", httpStatus: null, outcome: "unknown" });
    expect(records).toEqual([
      { ...record("wallet.sign", { outcome: "failed", cause: error }), durationMs: 16_000 },
    ]);
  });

  it("sends nothing more once the caller has ended the call", async () => {
    vi.useFakeTimers();
    const { records, hooks } = recorder(ADMITTED);
    const { sent, sender } = recordingSender(answering);
    const client = createCustodyClient(
      {
        ...fakeProvider(ANSWERS),
        async sign(send) {
          await send({ method: "POST", path: "/sign" });
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          await send({ method: "GET", path: "/sign/status" });
          return REFUSED;
        },
      },
      sender,
      hooks
    );
    const caller = new AbortController();
    const reason = new Error("Caller gave up");

    const call = INVOKE["wallet.sign"](client, caller.signal);
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toHaveLength(1);
    caller.abort(reason);
    await expect(call).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sent).toEqual([{ method: "POST", path: "/sign" }]);
    expect(records).toEqual([record("wallet.sign", { outcome: "failed", cause: reason })]);
  });

  it("offers no sign, proposal or transfer for a provider without those handlers", () => {
    const { hooks } = recorder(ADMITTED);
    const bare = createCustodyClient(
      { id: "privy", walletIdPrefix: null, getWallet: fakeProvider(ANSWERS).getWallet },
      answering,
      hooks
    );

    expect(bare.sign).toBeUndefined();
    expect(bare.proposal).toBeUndefined();
    expect(bare.transfer).toBeUndefined();
    expect(createCustodyClient(localProvider, localSender, hooks).proposal).toBeUndefined();
  });
});
