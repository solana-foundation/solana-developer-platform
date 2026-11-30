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
import {
  type CancelResult,
  type ProposalReading,
  ProviderCallError,
  type SignResult,
} from "#/outcome";
import type { CustodyProviderDefinition, ProviderRequest, Sender, SignRequest } from "#/provider";
import { localProvider } from "#/providers/local/definition";
import { createLocalSender } from "#/providers/local/sender";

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
  status: "refused",
  reason: "policy",
  providerStatus: "BLOCKED_BY_POLICY",
};
const SIGNED_READING: ProposalReading = {
  status: "signed",
  signature: walletSignature,
  providerStatus: "COMPLETED",
  providerId: "p-1",
};

interface ProviderAnswers {
  sign: SignResult;
  read: ProposalReading;
}
const ANSWERS: ProviderAnswers = { sign: REFUSED, read: SIGNED_READING };

/** A provider whose every handler sends one request and returns a fixed verdict. */
function fakeProvider(answers: ProviderAnswers): CustodyProviderDefinition {
  return {
    id: "fireblocks",
    async getWallet(send, walletId) {
      await send({ method: "GET", path: `/wallets/${walletId}` });
      return { address: walletAddress };
    },
    async sign(send) {
      await send({ method: "POST", path: "/sign" });
      return answers.sign;
    },
    proposal: {
      async create(send, { externalId }) {
        await send({ method: "POST", path: "/proposals", body: { externalId } });
        return { status: "pending", providerStatus: "PENDING_SIGNATURE", providerId: "p-1" };
      },
      async read(send, ref) {
        await send({ method: "GET", path: `/proposals/${ref.id}` });
        return answers.read;
      },
      async cancel(send, providerId) {
        await send({ method: "POST", path: `/proposals/${providerId}/cancel` });
        return { status: "accepted" };
      },
    },
  };
}

function recordingSender(answer: Sender): { sent: ProviderRequest[]; sender: Sender } {
  const sent: ProviderRequest[] = [];
  return {
    sent,
    sender: (request, signal) => {
      sent.push(request);
      return answer(request, signal);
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

type ClientAnswer = { address: Address } | SignResult | ProposalReading | CancelResult;

const INVOKE = {
  get_wallet: (client, signal?) => client.getWallet("wallet-1", signal),
  sign: (client, signal?) => {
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

    await expect(INVOKE.sign(client)).resolves.toEqual({
      status: "signed",
      signature: walletSignature,
      providerStatus: "signed",
    });
    await expect(INVOKE.get_wallet(client)).resolves.toEqual({ address: walletAddress });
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
        operation: "sign",
        durationMs: expect.any(Number),
        outcome: "succeeded",
        verdict: { status: "signed", providerStatus: "signed" },
      },
      {
        provider: "local",
        operation: "get_wallet",
        durationMs: expect.any(Number),
        outcome: "succeeded",
        verdict: null,
      },
    ]);
  });

  it.each([
    ["sign", "the wallet's signature over other bytes", otherBytes],
    ["sign", "another key's signature over the transaction", otherKey],
    ["proposal.read", "the wallet's signature over other bytes", otherBytes],
    ["proposal.read", "another key's signature over the transaction", otherKey],
  ] as const)("refuses a %s answer carrying %s", async (operation, _label, signature) => {
    const { records, hooks } = recorder(ADMITTED);
    const client = createCustodyClient(
      fakeProvider({
        sign: { status: "signed", signature, providerStatus: "COMPLETED" },
        read: { status: "signed", signature, providerStatus: "COMPLETED", providerId: "p-1" },
      }),
      answering,
      hooks
    );

    const error = await providerCallError(INVOKE[operation](client));

    expect(error).toMatchObject({ kind: "invalid_signature", mayHaveExecuted: true });
    expect(records).toEqual([record(operation, { outcome: "failed", cause: error })]);
  });

  it.each(["sign", "proposal.create"] as const)(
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
    ["get_wallet", { address: walletAddress }],
    ["proposal.read", SIGNED_READING],
    ["proposal.cancel", { status: "accepted" }],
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
    ["get_wallet", null, ANSWERS],
    ["sign", { status: "refused", providerStatus: "BLOCKED_BY_POLICY" }, ANSWERS],
    ["proposal.create", { status: "pending", providerStatus: "PENDING_SIGNATURE" }, ANSWERS],
    ["proposal.read", { status: "signed", providerStatus: "COMPLETED" }, ANSWERS],
    ["proposal.read", null, { ...ANSWERS, read: { status: "not_found" } }],
    ["proposal.cancel", { status: "accepted", providerStatus: null }, ANSWERS],
  ] as const)(
    "records one succeeded %s call with verdict %j",
    async (operation, verdict, answers) => {
      const { records, hooks } = recorder(ADMITTED);
      const client = createCustodyClient(fakeProvider(answers), answering, hooks);

      await INVOKE[operation](client);

      expect(records).toEqual([record(operation, { outcome: "succeeded", verdict })]);
    }
  );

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

    const error = await providerCallError(INVOKE.sign(client));

    expect(error).toMatchObject({ kind: "no_answer", httpStatus: null, mayHaveExecuted: true });
    expect(error.cause).toBe(transport);
    expect(records).toEqual([record("sign", { outcome: "failed", cause: error })]);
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

    await expect(INVOKE.sign(client)).rejects.toBe(rateLimited);
    expect(records).toEqual([record("sign", { outcome: "failed", cause: rateLimited })]);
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

    const call = INVOKE.sign(client, caller.signal);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    caller.abort(reason);

    await expect(call).rejects.toBe(reason);
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    expect(records).toEqual([record("sign", { outcome: "failed", cause: reason })]);
  });

  it("returns an already aborted caller's reason without asking admission or sending", async () => {
    const admit = vi.fn(ADMITTED);
    const { records, hooks } = recorder(admit);
    const { sent, sender } = recordingSender(answering);
    const client = createCustodyClient(fakeProvider(ANSWERS), sender, hooks);
    const reason = new Error("Caller gave up");

    await expect(INVOKE.sign(client, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(admit).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(records).toEqual([]);
  });

  it("ends a call the provider never answers at the per-call deadline", async () => {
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

    const failure = providerCallError(INVOKE.sign(client));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(records).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    const error = await failure;

    expect(error).toMatchObject({ kind: "no_answer", mayHaveExecuted: true });
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    expect(records).toEqual([
      { ...record("sign", { outcome: "failed", cause: error }), durationMs: 10_000 },
    ]);
  });

  it("sends nothing more once the per-call deadline has ended the call", async () => {
    vi.useFakeTimers();
    const { records, hooks } = recorder(ADMITTED);
    const { sent, sender } = recordingSender(
      () => new Promise((resolve) => setTimeout(() => resolve({ status: 200, body: {} }), 15_000))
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

    const failure = providerCallError(INVOKE.sign(client));
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(failure).resolves.toMatchObject({ kind: "no_answer" });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(sent).toEqual([{ method: "POST", path: "/sign" }]);
    expect(records).toHaveLength(1);
  });

  it("offers no sign or proposal for a provider without those handlers", () => {
    const { hooks } = recorder(ADMITTED);
    const bare = createCustodyClient(
      { id: "privy", getWallet: fakeProvider(ANSWERS).getWallet },
      answering,
      hooks
    );

    expect(bare.sign).toBeUndefined();
    expect(bare.proposal).toBeUndefined();
    expect(createCustodyClient(localProvider, localSender, hooks).proposal).toBeUndefined();
  });
});
