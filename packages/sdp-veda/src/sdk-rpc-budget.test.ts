import { createHash } from "node:crypto";
import { assertFireblocksProposal } from "@sdp/custody/testing/fireblocks-proposal";
import { VEDA_BORING_VAULT_LAYOUT } from "@sdp/earn/providers/veda/vault-state";
import type { EarnVaultOperationRunner, EarnVaultTransactionPlan } from "@sdp/earn/types";
import { withMinimumRpcSlot } from "@sdp/rpc/read-context";
import {
  VEDA_DEVNET_USDC_SHARE_MINT as SHARE_MINT,
  WELL_KNOWN_TOKENS,
} from "@sdp/types/well-known-tokens";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getAddressDecoder,
  getBase64Encoder,
  getTransactionEncoder,
  getU128Encoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { findAllowedUserPda } from "@vedatech/svm-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { VedaVaultDirectClient } from "./client";
import { SdpVedaError } from "./errors";
import depositWithdraw from "./fixtures/devnet-deposit-withdraw.json";
import positionRead from "./fixtures/devnet-position-read.json";
import queuedWithdrawal from "./fixtures/devnet-queued-withdrawal.json";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, vedaShareAccountAddress } from "./programs";
import { resetVedaReadCaches } from "./sdk";

/**
 * The RPC budget of the Veda paths, pinned through the real
 * `@vedatech/svm-sdk`, this package's real transports and the registry's devnet
 * deployment, over Veda Test Vault accounts recorded from devnet
 * (`fixtures/devnet-*.json`). The values are the ones the pre-change code
 * returned from the same bytes.
 *
 * Every request waits for one shared round that settles on the next macrotask,
 * so requests the code has in flight together always overlap, as they do on a
 * real network, and the round count is the sequential round-trip depth. Each
 * phase answers at its own recorded slot, so no phase reuses another's block
 * time; live, concurrent operations whose batches land on different slots send
 * one `getBlockTime` each.
 */

const VAULT_PROGRAM = "ASN8Cz36kQSZf2ZrgUbRShaKUpN4CJoTGdv6C5uMsy3J";
const HOOK_PROGRAM = "BmTjMtZGcvx5XB7LwRaGq3x9hdHG1SziYikjP9BAgoE2";
const QUEUE_PROGRAM = "fh8uapqMe4GWhep9rt9qZ56Pxi9SYszkuDKXckYMQTT";
const VAULT = "3wbKP5UGLT7gAZBAsLjvPC1NbfnWKtT3Dq7cniMWkzfU";
const ASSET_DATA = "7wrwtBbfta8Sf95VqeVTii2dp6mBttdhRf1xY1ba1Ady";
const USDC = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
const HOLDER_A = "FZM6FehZn9uq9vnJWkL1TBz1wqibJL7ESYRFaViCs1dy";
const HOLDER_B = "8fita6dq8PGtMNtHkDeans1hhg8XUREjv35sVCVnw99Q";
const SHARE_ACCOUNT = {
  [HOLDER_A]: "GLVe7ESJ12zKv1RSSSWqzg4QhCiP8aXr4Dh6j2yPkwxm",
  [HOLDER_B]: "6PwHYANUJ1g7GWr9ULW8Mnd3we56K9pRHyntnnr5cLyH",
};
const ALLOWED_USER = {
  [HOLDER_A]: "EuNr2hKomAGZUwADhBy7y2eD5AFjXWqnCoqp3hKsqQEc",
  [HOLDER_B]: "7iKQJhDraVdgCFiezkTygmZ5QNiQoQTccG1434o3GKrM",
};
// A wallet that never deposited: `devnet-deposit-withdraw.json` recorded its
// share account and allowed-user record absent.
const NEVER_DEPOSITED = "3Sr7ssBmfccHcRBd39CcB8XtErhXsWxMbfWPnN7RFY8x";

const POSITION = {
  [HOLDER_A]: {
    providerReference: VAULT,
    owner: HOLDER_A,
    cluster: "devnet",
    shares: "1.499996",
    withdrawableShares: "1.499996",
    unlockTimestamp: null,
    tokenValue: "1.499996",
    tokenMint: USDC,
    shareMint: SHARE_MINT,
  },
  [HOLDER_B]: {
    providerReference: VAULT,
    owner: HOLDER_B,
    cluster: "devnet",
    shares: "8.99999",
    withdrawableShares: "8.99999",
    unlockTimestamp: null,
    tokenValue: "8.99999",
    tokenMint: USDC,
    shareMint: SHARE_MINT,
  },
};

interface RecordedAccount {
  data: string;
  executable: boolean;
  lamports: number;
  owner: string;
  space: number;
}

interface RecordedSlot {
  slot: number;
  blockTime: number;
}

/** What a devnet recording holds. A `null` account was recorded as absent. */
interface Recording {
  slots: readonly RecordedSlot[];
  accounts: Readonly<Record<string, RecordedAccount | null>>;
  programAccounts: readonly { pubkey: string; account: RecordedAccount }[];
  /** `getAccountInfo(mint, { encoding: "jsonParsed" })` values. */
  parsedMints?: Readonly<Record<string, unknown>>;
  /** `getMinimumBalanceForRentExemption` answers, by byte size. */
  rent?: Readonly<Record<string, number>>;
}

const DEPOSIT_WITHDRAW: Recording = depositWithdraw;
const POSITION_READ: Recording = positionRead;
const QUEUED_WITHDRAWAL: Recording = queuedWithdrawal;

function asRpcAccount(account: RecordedAccount) {
  return {
    data: [account.data, "base64"],
    executable: account.executable,
    lamports: account.lamports,
    owner: account.owner,
    space: account.space,
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * A devnet stand-in that answers only what was recorded: any other method,
 * account, encoding or slot fails the read and is reported by `take()`.
 */
function recordedChain(recording: Recording) {
  const sent: { method: string; params: unknown[] }[] = [];
  const unexpected: string[] = [];
  let current: RecordedSlot | undefined;
  let rounds = 0;
  let waiting: (() => void)[] = [];

  const nextRound = () =>
    new Promise<void>((resolve) => {
      waiting.push(resolve);
      if (waiting.length > 1) return;
      setTimeout(() => {
        rounds += 1;
        const due = waiting;
        waiting = [];
        for (const settle of due) settle();
      }, 0);
    });

  const answer = (method: string, params: unknown[], at: RecordedSlot): unknown => {
    const config = record(params[1]);
    const context = { apiVersion: "4.3.0", slot: at.slot };
    if (method === "getMultipleAccounts" && config?.encoding === "base64") {
      const keys = Array.isArray(params[0]) ? params[0] : [];
      const value = keys.map((key) => {
        if (typeof key !== "string" || !(key in recording.accounts)) {
          throw new Error(`unrecorded account ${String(key)}`);
        }
        const account = recording.accounts[key];
        return account ? asRpcAccount(account) : null;
      });
      return { context, value };
    }
    if (method === "getBlockTime" && params[0] === at.slot) return at.blockTime;
    if (
      method === "getProgramAccounts" &&
      params[0] === VAULT_PROGRAM &&
      config?.encoding === "base64"
    ) {
      const value = recording.programAccounts.map((row) => ({
        pubkey: row.pubkey,
        account: asRpcAccount(row.account),
      }));
      return config.withContext === true ? { context, value } : value;
    }
    const parsedMint =
      typeof params[0] === "string" ? recording.parsedMints?.[params[0]] : undefined;
    if (method === "getAccountInfo" && config?.encoding === "jsonParsed" && parsedMint) {
      return { context, value: parsedMint };
    }
    const rent = recording.rent?.[String(params[0])];
    if (method === "getMinimumBalanceForRentExemption" && rent !== undefined) return rent;
    throw new Error(`unrecorded request ${method} ${JSON.stringify(params)}`);
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      const payload = record(JSON.parse(String(init?.body)));
      const method = typeof payload?.method === "string" ? payload.method : "(none)";
      const params = Array.isArray(payload?.params) ? payload.params : [];
      sent.push({ method, params });
      let result: unknown;
      try {
        if (!current) throw new Error("no recorded slot selected");
        result = answer(method, params, current);
      } catch (cause) {
        unexpected.push(cause instanceof Error ? cause.message : String(cause));
        throw cause;
      }
      await nextRound();
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: payload?.id, result }), {
        headers: { "content-type": "application/json" },
      });
    })
  );

  return {
    at(slot: RecordedSlot | undefined) {
      current = slot;
    },
    /** What was sent since the last call: per method, in how many rounds, and what failed. */
    take() {
      const requests: Record<string, number> = {};
      const accountLists: string[] = [];
      for (const { method, params } of sent.splice(0)) {
        requests[method] = (requests[method] ?? 0) + 1;
        if (method === "getMultipleAccounts" && Array.isArray(params[0])) {
          accountLists.push(params[0].map(String).join(","));
        }
      }
      const depth = rounds;
      rounds = 0;
      return {
        requests,
        rounds: depth,
        accountLists: accountLists.sort(),
        unexpected: unexpected.splice(0),
      };
    },
  };
}

const runOperation: EarnVaultOperationRunner = (_label, operation) => operation(() => undefined);
const sandbox = { env: {}, environment: "sandbox" } as const;
let endpoint = 0;

function vedaClient() {
  endpoint += 1;
  const rpcUrl = `https://veda-budget-${endpoint}.invalid`;
  return new VedaVaultDirectClient(async () => rpcUrl, runOperation);
}

function readHolding(client: VedaVaultDirectClient, owner: string) {
  return client.readVaultPositions(sandbox, {
    owner: address(owner),
    providerReferences: [VAULT],
  });
}

const sorted = (...lists: string[][]) => lists.map((list) => list.join(",")).sort();

/** What a position read holds: the SDK's quote context, then the holder's records. */
const holdingAccounts = (owner: typeof HOLDER_A | typeof HOLDER_B) => [
  VAULT,
  ASSET_DATA,
  SHARE_MINT,
  USDC,
  SHARE_ACCOUNT[owner],
  ALLOWED_USER[owner],
];

beforeEach(() => {
  resetVedaReadCaches();
  // WebCrypto finishes each address derivation's SHA-256 on the thread pool,
  // at a time no round boundary can predict. Hashing in process keeps every
  // step of every read on the microtask queue, so the rounds are exact.
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (algorithm, data) => {
    if (algorithm !== "SHA-256") throw new Error("unexpected digest algorithm");
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    return new Uint8Array(createHash("sha256").update(bytes).digest()).buffer;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Veda position read RPC budget (recorded devnet Test Vault)", () => {
  const [COLD_SLOT, WARM_SLOT] = POSITION_READ.slots;

  it("reads one holder in 8 requests cold and 2 warm", async () => {
    const chain = recordedChain(POSITION_READ);
    const client = vedaClient();
    const read = () => readHolding(client, HOLDER_A).catch((cause: unknown) => cause);

    chain.at(COLD_SLOT);
    const cold = await read();
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 6, getBlockTime: 1, getProgramAccounts: 1 },
      rounds: 5,
      accountLists: sorted(
        [VAULT_PROGRAM],
        [HOOK_PROGRAM],
        [QUEUE_PROGRAM],
        [VAULT],
        [SHARE_MINT],
        holdingAccounts(HOLDER_A)
      ),
      unexpected: [],
    });
    expect(cold).toEqual([POSITION[HOLDER_A]]);

    chain.at(WARM_SLOT);
    const warm = await read();
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 1, getBlockTime: 1 },
      rounds: 2,
      accountLists: sorted(holdingAccounts(HOLDER_A)),
      unexpected: [],
    });
    expect(warm).toEqual([POSITION[HOLDER_A]]);
  });

  it("reads two concurrent holders in 9 requests cold and 3 warm", async () => {
    const chain = recordedChain(POSITION_READ);
    const client = vedaClient();
    const read = () =>
      Promise.all([readHolding(client, HOLDER_A), readHolding(client, HOLDER_B)]).catch(
        (cause: unknown) => cause
      );

    chain.at(COLD_SLOT);
    const cold = await read();
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 7, getBlockTime: 1, getProgramAccounts: 1 },
      rounds: 5,
      accountLists: sorted(
        [VAULT_PROGRAM],
        [HOOK_PROGRAM],
        [QUEUE_PROGRAM],
        [VAULT],
        [SHARE_MINT],
        holdingAccounts(HOLDER_A),
        holdingAccounts(HOLDER_B)
      ),
      unexpected: [],
    });
    expect(cold).toEqual([[POSITION[HOLDER_A]], [POSITION[HOLDER_B]]]);

    // Each holding is its own read; the two share the slot's block time.
    chain.at(WARM_SLOT);
    const warm = await read();
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 2, getBlockTime: 1 },
      rounds: 2,
      accountLists: sorted(holdingAccounts(HOLDER_A), holdingAccounts(HOLDER_B)),
      unexpected: [],
    });
    expect(warm).toEqual([[POSITION[HOLDER_A]], [POSITION[HOLDER_B]]]);
  });
});

describe("Veda multi-owner position read (recorded devnet Test Vault)", () => {
  const [COLD_SLOT, WARM_SLOT] = POSITION_READ.slots;
  const NOT_A_VAULT = ASSET_DATA;
  const holding = (owner: string, providerReference: string) => ({ owner, providerReference });

  async function warmedOn(recording: Recording, slot: RecordedSlot | undefined) {
    const chain = recordedChain(recording);
    const client = vedaClient();
    chain.at(slot);
    await readHolding(client, HOLDER_A);
    expect(chain.take().unexpected).toEqual([]);
    return { chain, client };
  }

  async function ownersAcrossTwoRequests() {
    const idleOwners = Array.from({ length: 47 }, (_, index) =>
      getAddressDecoder().decode(new Uint8Array(32).fill(index + 1))
    );
    const accounts: Record<string, RecordedAccount | null> = { ...POSITION_READ.accounts };
    for (const owner of idleOwners) {
      const [allowedUser] = await findAllowedUserPda(address(VAULT_PROGRAM), address(VAULT), owner);
      accounts[allowedUser] = null;
      accounts[await vedaShareAccountAddress(owner, address(SHARE_MINT))] = null;
    }
    const holdings = [HOLDER_A, ...idleOwners, HOLDER_B].map((owner) => holding(owner, VAULT));
    return { accounts, holdings };
  }

  it("reads one vault's owners in one account request and one block time", async () => {
    const { chain, client } = await warmedOn(POSITION_READ, COLD_SLOT);

    chain.at(WARM_SLOT);
    const read = await client.readVaultPositionsForOwners(sandbox, {
      holdings: [holding(HOLDER_A, VAULT), holding(HOLDER_B, VAULT)],
    });
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 1, getBlockTime: 1 },
      rounds: 2,
      accountLists: sorted([
        ...holdingAccounts(HOLDER_A),
        SHARE_ACCOUNT[HOLDER_B],
        ALLOWED_USER[HOLDER_B],
      ]),
      unexpected: [],
    });
    expect(read).toEqual({ snapshots: [POSITION[HOLDER_A], POSITION[HOLDER_B]], failures: [] });
  });

  it("reads each owner as the single read does, and an owner without a share account as zero", async () => {
    const slots = DEPOSIT_WITHDRAW.slots;
    const { chain, client } = await warmedOn(DEPOSIT_WITHDRAW, slots[0]);
    const owners = [HOLDER_A, HOLDER_B, NEVER_DEPOSITED];

    chain.at(slots[1]);
    const read = await client.readVaultPositionsForOwners(sandbox, {
      holdings: owners.map((owner) => holding(owner, VAULT)),
    });
    const single = await Promise.all(owners.map((owner) => readHolding(client, owner)));
    expect(chain.take().unexpected).toEqual([]);

    expect(read).toEqual({ snapshots: single.flat(), failures: [] });
    expect(read.snapshots[2]).toEqual({
      providerReference: VAULT,
      owner: NEVER_DEPOSITED,
      cluster: "devnet",
      shares: "0",
      withdrawableShares: "0",
      unlockTimestamp: null,
      tokenValue: "0",
      tokenMint: USDC,
      shareMint: SHARE_MINT,
    });
  });

  it("values each owner at the share price its own request read", async () => {
    const { accounts, holdings } = await ownersAcrossTwoRequests();
    const vault = accounts[VAULT];
    if (!vault) throw new Error("test premise: the recording holds the vault");
    const doubledPrice = Buffer.from(vault.data, "base64");
    doubledPrice.set(
      getU128Encoder().encode(2_000_000_000_000_000_000_000_000_000n),
      VEDA_BORING_VAULT_LAYOUT.offsets["teller.vestingState.lastVirtualSharePrice"]
    );

    const { chain: earlier, client } = await warmedOn({ ...POSITION_READ, accounts }, COLD_SLOT);
    const answerEarlier = globalThis.fetch;
    const later = recordedChain({
      ...POSITION_READ,
      accounts: { ...accounts, [VAULT]: { ...vault, data: doubledPrice.toString("base64") } },
    });
    const answerLater = globalThis.fetch;
    later.at(WARM_SLOT);
    let laterAnswerRead: () => void = () => undefined;
    const untilLaterAnswerRead = new Promise<void>((resolve) => {
      laterAnswerRead = resolve;
    });
    const route: typeof fetch = async (url, init) => {
      const body = String(init?.body);
      if (body.includes(SHARE_ACCOUNT[HOLDER_B])) {
        await untilLaterAnswerRead;
        return answerEarlier(url, init);
      }
      if (body.includes("getBlockTime")) laterAnswerRead();
      return answerLater(url, init);
    };
    vi.stubGlobal("fetch", route);

    const read = await client.readVaultPositionsForOwners(sandbox, { holdings });

    expect(read.failures).toEqual([]);
    expect(read.snapshots).toHaveLength(49);
    expect(read.snapshots[0]).toEqual({ ...POSITION[HOLDER_A], tokenValue: "2.999992" });
    expect(read.snapshots[48]).toEqual(POSITION[HOLDER_B]);
    expect(later.take().requests).toEqual({ getMultipleAccounts: 1, getBlockTime: 1 });
    expect(earlier.take().requests).toEqual({ getMultipleAccounts: 1 });
  });

  it("fails only the owners of a failed request in a minimum-slot read", async () => {
    const { accounts, holdings } = await ownersAcrossTwoRequests();
    const { chain, client } = await warmedOn({ ...POSITION_READ, accounts }, COLD_SLOT);
    const answerRecorded = globalThis.fetch;
    chain.at(WARM_SLOT);
    const route: typeof fetch = async (url, init) =>
      String(init?.body).includes(SHARE_ACCOUNT[HOLDER_B])
        ? new Response("overloaded", { status: 503 })
        : answerRecorded(url, init);
    vi.stubGlobal("fetch", route);

    const read = await withMinimumRpcSlot(WARM_SLOT.slot, () =>
      client.readVaultPositionsForOwners(sandbox, { holdings })
    );

    expect(read.snapshots).toHaveLength(48);
    expect(read.snapshots[0]).toEqual(POSITION[HOLDER_A]);
    expect(read.failures).toMatchObject([{ owner: HOLDER_B, providerReference: VAULT }]);
  });

  it("rejects only the holdings of a vault that cannot be opened", async () => {
    const { chain, client } = await warmedOn(POSITION_READ, COLD_SLOT);

    chain.at(WARM_SLOT);
    const read = await client.readVaultPositionsForOwners(sandbox, {
      holdings: [
        holding(HOLDER_A, VAULT),
        holding(HOLDER_A, NOT_A_VAULT),
        holding(HOLDER_B, NOT_A_VAULT),
        holding(HOLDER_B, VAULT),
      ],
    });

    expect(read.snapshots).toEqual([POSITION[HOLDER_A], POSITION[HOLDER_B]]);
    expect(read.failures).toMatchObject([
      { owner: HOLDER_A, providerReference: NOT_A_VAULT, cause: { code: "VAULT_UNREADABLE" } },
      { owner: HOLDER_B, providerReference: NOT_A_VAULT, cause: { code: "VAULT_UNREADABLE" } },
    ]);
  });

  it("throws VAULT_UNREADABLE when no holding can be read", async () => {
    const chain = recordedChain(POSITION_READ);
    chain.at(COLD_SLOT);

    const read = vedaClient().readVaultPositionsForOwners(sandbox, {
      holdings: [holding(HOLDER_A, NOT_A_VAULT)],
    });

    await expect(read).rejects.toBeInstanceOf(SdpVedaError);
    await expect(read).rejects.toMatchObject({ code: "VAULT_UNREADABLE" });
  });
});

/** SHA-256 of a value's JSON, for pinning a whole plan without inlining every byte. */
function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * Wire bytes of a plan compiled as SDP sends it before binding its memo: a v0
 * message, one fee payer, no lookup tables. A blockhash always encodes in 32
 * bytes, so a placeholder sizes it exactly.
 */
function compiledBytes(plan: EarnVaultTransactionPlan, feePayer: string): number {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(feePayer), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 0n },
        m
      ),
    (m) =>
      appendTransactionMessageInstructions(
        plan.instructions.map((instruction) => ({
          programAddress: address(instruction.programAddress),
          accounts: instruction.accounts.map((account) => ({
            address: address(account.address),
            role: z.enum(AccountRole).parse(account.role),
          })),
          data: getBase64Encoder().encode(instruction.data),
        })),
        m
      )
  );
  return getTransactionEncoder().encode(compileTransaction(message)).length;
}

describe("Veda queued-withdrawal RPC budget (recorded devnet Test Vault)", () => {
  const QUEUE_STATE = "7XbSKzG8Kf1qsprNV1XE9YHNNpSV7jZBWLx1n4B6tSDf";
  const WITHDRAW_ASSET = "FJ7Wonf13SNc5jiVWbBB1Crgfd4GGx7Ak7J9NL2fsksP";
  const QUEUE_SHARES = "CoaoRNSGrezz2KYEUGLxcRPHhAkY7ra9CT9EHLCDPaBz";
  const QUEUE_PERMISSION = "5EvvuQymABMMxxSbEimEKcBsqcZ9rGXjCdfXGbre2xQk";
  const EXTRA_ACCOUNT_METAS = "5FenToYPfPJ9xdkJJXaFdp1jGp8P27p48rmUoR8AMGAJ";
  const HOOK_CONFIG = "J8PyJijc6W6rF94SgbSUd7yn5oM8oHx2BwwhMXu9SLAb";
  // A holder with an earlier request, so its withdraw state exists, and one
  // asking for the first time (its withdraw state recorded absent).
  const REPEAT_OWNER = "2t7Scap8zCvrxseYej4aMubNjhvoGZL1wXxspj4VdLuL";
  const FIRST_OWNER = HOLDER_A;
  const HOLDER_ACCOUNTS = {
    [REPEAT_OWNER]: [
      "2DRVGchuf54ZZJqCvVuoLcEomWgw4YqnpfjXurbUtByK",
      "8P3ZTs85xQ8nHenRzKxtzUcPH75hGAQMPya8AHvArPmy",
      "sCUwGq8TjUWuFjC5fCKVLwBPLKaBG8B1xL4xZAX1Pkw",
    ],
    [FIRST_OWNER]: [
      SHARE_ACCOUNT[HOLDER_A],
      ALLOWED_USER[HOLDER_A],
      "9FxKFPfYigegcqPzaUJTCFHWGEVaF1weZrgn7bXoZ4PN",
    ],
  };
  // The repeat owner's open request.
  const REQUEST = "9uEMcP3nLqFmmA7SA8wwGuJCzJkQQRq85fdmhfGz7qAN";
  // Any valid address: a sponsored build names the rent payer, it never reads it.
  const SPONSOR = HOLDER_B;
  const TERMS = { shares: "0.000001", discountBps: 0, deadlineSeconds: 60 };

  const QUOTE_ACCOUNTS = [VAULT, ASSET_DATA, SHARE_MINT, USDC, QUEUE_STATE, WITHDRAW_ASSET];
  const ESCROW_ACCOUNTS = [
    HOOK_PROGRAM,
    EXTRA_ACCOUNT_METAS,
    HOOK_CONFIG,
    QUEUE_SHARES,
    QUEUE_PERMISSION,
  ];

  const OPTIONS = {
    instant: true,
    providerOrder: false,
    queued: true,
    withdrawAuthority: "11111111111111111111111111111111",
    queueState: QUEUE_STATE,
    parRedemption: null,
    queueAsset: {
      assetMint: USDC,
      allowWithdrawals: true,
      secondsToMaturity: 3600,
      minimumSecondsToDeadline: 60,
      maximumSecondsToDeadline: 7_776_000,
      minimumDiscountBps: 0,
      maximumDiscountBps: 100,
      minimumShares: "0.000001",
      shareDecimals: 6,
    },
  };
  // Both phases answer at a slot whose block time is 1793041747.
  const QUOTE = {
    assetMint: USDC,
    shares: "0.000001",
    shareDecimals: 6,
    assets: "0.000001",
    assetDecimals: 6,
    discountBps: 0,
    maturityTimestamp: "1793045347",
    deadlineTimestamp: "1793045407",
    blockingIssues: [],
  };

  it("reads withdrawal options in 8 requests cold and 2 warm", async () => {
    const chain = recordedChain(QUEUED_WITHDRAWAL);
    const client = vedaClient();
    const read = () =>
      client
        .getWithdrawalOptions(sandbox, { providerReference: VAULT })
        .catch((cause: unknown) => cause);

    chain.at(QUEUED_WITHDRAWAL.slots[0]);
    const cold = await read();
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 6, getBlockTime: 1, getProgramAccounts: 1 },
      rounds: 5,
      accountLists: sorted(
        [VAULT_PROGRAM],
        [HOOK_PROGRAM],
        [QUEUE_PROGRAM],
        [VAULT],
        [SHARE_MINT],
        [VAULT, QUEUE_STATE, WITHDRAW_ASSET]
      ),
      unexpected: [],
    });
    expect(cold).toEqual(OPTIONS);

    chain.at(QUEUED_WITHDRAWAL.slots[1]);
    const warm = await read();
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 1, getBlockTime: 1 },
      rounds: 2,
      accountLists: sorted([VAULT, QUEUE_STATE, WITHDRAW_ASSET]),
      unexpected: [],
    });
    expect(warm).toEqual(OPTIONS);
  });

  it("blocks a discount that rounds the minimum withdrawal to zero, including at build time", async () => {
    const chain = recordedChain(QUEUED_WITHDRAWAL);
    const client = vedaClient();
    const terms = { providerReference: VAULT, ...TERMS, discountBps: 100 };
    const message = "You'd receive nothing. Try more shares or a lower discount.";

    chain.at(QUEUED_WITHDRAWAL.slots[0]);
    const quote = await client.quoteQueuedWithdrawal(sandbox, terms);
    chain.take();

    chain.at(QUEUED_WITHDRAWAL.slots[1]);
    await expect(
      client.buildQueuedWithdrawalRequest(sandbox, { ...terms, owner: REPEAT_OWNER })
    ).rejects.toMatchObject({ code: "INVALID_AMOUNT", message });
    expect(quote).toMatchObject({
      assets: "0",
      blockingIssues: [{ code: "ZERO_ASSETS_OUT", message }],
    });
    expect(chain.take()).toMatchObject({
      requests: { getMultipleAccounts: 1, getBlockTime: 1 },
      rounds: 2,
      unexpected: [],
    });

    chain.at(QUEUED_WITHDRAWAL.slots[2]);
    await expect(
      client.quoteQueuedWithdrawal(sandbox, { ...terms, shares: "0.000002" })
    ).resolves.toMatchObject({ assets: "0.000001", blockingIssues: [] });
  });

  it("quotes and builds a queued request from one read of its accounts", async () => {
    // FIRST_OWNER holds USDC on devnet. Without it the sponsored request creates
    // both asset accounts, the largest plan the packet has to fit.
    const FIRST_ASSET_ACCOUNTS = [
      "BnS5tW63qUR2uNzNSztBijwYKKiH49Ap2S8VmTcHUduz",
      "68aMB8WtqGrDjuDSrqxFPMfsVUSQbvf4Dwe9PQG9fQ7B",
    ];
    const chain = recordedChain({
      ...QUEUED_WITHDRAWAL,
      accounts: {
        ...QUEUED_WITHDRAWAL.accounts,
        ...Object.fromEntries(FIRST_ASSET_ACCOUNTS.map((account) => [account, null])),
      },
    });
    const client = vedaClient();
    const slots = QUEUED_WITHDRAWAL.slots;
    const settle = <T>(call: Promise<T>) => call.catch((cause: unknown) => cause);

    // The shared client and the vault's static facts, as the options read leaves them.
    chain.at(slots[0]);
    await client.getWithdrawalOptions(sandbox, { providerReference: VAULT });
    chain.take();

    // The first quote also reads the asset mint's decimals, once per cache window.
    chain.at(slots[1]);
    const first = await settle(
      client.quoteQueuedWithdrawal(sandbox, { providerReference: VAULT, ...TERMS })
    );
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 1, getAccountInfo: 1, getBlockTime: 1 },
      rounds: 2,
      accountLists: sorted(QUOTE_ACCOUNTS),
      unexpected: [],
    });
    expect(first).toEqual(QUOTE);

    chain.at(slots[2]);
    const quote = await settle(
      client.quoteQueuedWithdrawal(sandbox, { providerReference: VAULT, ...TERMS })
    );
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 1, getBlockTime: 1 },
      rounds: 2,
      accountLists: sorted(QUOTE_ACCOUNTS),
      unexpected: [],
    });
    expect(quote).toEqual(QUOTE);

    chain.at(slots[3]);
    const repeat = await client.buildQueuedWithdrawalRequest(sandbox, {
      providerReference: VAULT,
      owner: REPEAT_OWNER,
      ...TERMS,
    });
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 1, getBlockTime: 1 },
      rounds: 2,
      accountLists: sorted([
        ...QUOTE_ACCOUNTS,
        ...ESCROW_ACCOUNTS,
        ...HOLDER_ACCOUNTS[REPEAT_OWNER],
      ]),
      unexpected: [],
    });
    expect(repeat).toMatchObject({
      requestAddress: "3vjsA8o11v7CdjUb9ETqjHCFXw4V2PAMN8YxJA7FJfBu",
      accepted: { shares: "0.000001" },
      expectedRequest: {
        assetMint: USDC,
        shares: "0.000001",
        assets: "0.000001",
        discountBps: 0,
        maturityTimestamp: "1793045348",
        deadlineTimestamp: "1793045408",
      },
    });
    // SDK 0.1.0 also creates the queue’s asset ATA idempotently.
    expect(digest(repeat)).toBe("b6005c92db81813783d19fb1de4a95000f7537d45a6911e0ce7e1134bd431ffc");
    await assertFireblocksProposal(repeat, REPEAT_OWNER);

    // A first request also creates the holder's withdraw state; a sponsored
    // one reads both rent minima live, and which token accounts are missing,
    // in the same round.
    chain.at(slots[4]);
    const sponsored = await client.buildQueuedWithdrawalRequest(sandbox, {
      providerReference: VAULT,
      owner: FIRST_OWNER,
      rentPayer: SPONSOR,
      ...TERMS,
    });
    expect(chain.take()).toEqual({
      requests: {
        getMultipleAccounts: 2,
        getBlockTime: 1,
        getMinimumBalanceForRentExemption: 2,
      },
      rounds: 3,
      accountLists: sorted(
        [...QUOTE_ACCOUNTS, ...ESCROW_ACCOUNTS, ...HOLDER_ACCOUNTS[FIRST_OWNER]],
        FIRST_ASSET_ACCOUNTS
      ),
      unexpected: [],
    });
    expect(sponsored).toMatchObject({
      requestAddress: "EYWsvqtwRSaH5C5HjNHBxC4KxmUtYmspS35PcxcvSNn3",
      accepted: { shares: "0.000001" },
    });
    expect(digest(sponsored)).toBe(
      "efd0688b3d085486f17d43e53593eb2fb537950e771c80e67c996f2c72215b60"
    );
    // Sponsor-paid, it leaves 93 of the packet's 1232 bytes for SDP's request
    // binding: the compact memo (66) fits, the full one (151) doesn't. The API
    // pins this plan in `apps/sdp-api/src/test/fixtures/veda-sponsored-first-queue-request.ts`.
    expect(compiledBytes(sponsored, SPONSOR)).toBe(1139);
  });

  it("reads a durable request at finality in 9 requests cold and 2 warm", async () => {
    const chain = recordedChain(QUEUED_WITHDRAWAL);
    const client = vedaClient();
    const read = () =>
      client
        .readQueuedWithdrawalRequest(sandbox, { providerReference: VAULT, requestAddress: REQUEST })
        .catch((cause: unknown) => cause);
    const lookup = {
      requestAddress: REQUEST,
      status: "pending",
      request: {
        requestAddress: REQUEST,
        providerReference: VAULT,
        owner: REPEAT_OWNER,
        nonce: "0",
        assetMint: USDC,
        shares: "1",
        assets: "1",
        creationTimestamp: "1793039336",
        maturityTimestamp: "1793042936",
        deadlineTimestamp: "1793042996",
        status: "pending",
      },
    };

    chain.at(QUEUED_WITHDRAWAL.slots[5]);
    const cold = await read();
    expect(chain.take()).toEqual({
      requests: {
        getMultipleAccounts: 6,
        getBlockTime: 1,
        getProgramAccounts: 1,
        getAccountInfo: 1,
      },
      rounds: 5,
      accountLists: sorted(
        [VAULT_PROGRAM],
        [HOOK_PROGRAM],
        [QUEUE_PROGRAM],
        [VAULT],
        [SHARE_MINT],
        [REQUEST, VAULT]
      ),
      unexpected: [],
    });
    expect(cold).toEqual(lookup);

    chain.at(QUEUED_WITHDRAWAL.slots[6]);
    const warm = await read();
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 1, getBlockTime: 1 },
      rounds: 2,
      accountLists: sorted([REQUEST, VAULT]),
      unexpected: [],
    });
    expect(warm).toEqual(lookup);
  });
});

describe("Veda deposit and instant-exit RPC budget (recorded devnet Test Vault)", () => {
  const QUEUE_STATE = "7XbSKzG8Kf1qsprNV1XE9YHNNpSV7jZBWLx1n4B6tSDf";
  // A wallet that never deposited: its share account and allowed-user record
  // were recorded absent.
  const FIRST_OWNER = NEVER_DEPOSITED;
  const FIRST_SHARE_ACCOUNT = "EGerxys9apaYoN26kNcJ4yXkhmfFXqpW9uc44KkzwS8d";
  const FIRST_RECORDS = [FIRST_SHARE_ACCOUNT, "DALEdTBmSVhEcVHc46PtsWgaqmk5Tgy51exA2tHyLtgc"];
  const VAULT_ASSET_ACCOUNT = "UTh7DNJcfxm8vtQFKP7jr8wm8QpmU7QwWYW1GhuK9yE";
  const QUOTE_ACCOUNTS = [VAULT, ASSET_DATA, SHARE_MINT, USDC];
  const records = (owner: typeof HOLDER_A | typeof HOLDER_B) => [
    SHARE_ACCOUNT[owner],
    ALLOWED_USER[owner],
  ];
  const IDENTITY = { depositTokenMint: USDC, shareMint: SHARE_MINT };
  const DEPOSIT = { providerReference: VAULT, amount: "1", minSharesOut: "0.99" };
  const EXIT = { providerReference: VAULT, owner: HOLDER_B, shares: "1", minAmountOut: "0.99" };
  const slots = DEPOSIT_WITHDRAW.slots;
  const settle = <T>(call: Promise<T>) => call.catch((cause: unknown) => cause);

  /** The token accounts a plan creates: account 1 of each ATA-program instruction. */
  const createdAccounts = (plan: EarnVaultTransactionPlan) =>
    plan.instructions
      .filter((ix) => ix.programAddress === ASSOCIATED_TOKEN_PROGRAM_ADDRESS)
      .map((ix) => ix.accounts[1]?.address);

  /** The shared client and the vault's static facts, as a portfolio read leaves them. */
  async function warmed(chain: ReturnType<typeof recordedChain>) {
    const client = vedaClient();
    chain.at(slots[0]);
    await readHolding(client, HOLDER_A);
    expect(chain.take().unexpected).toEqual([]);
    return client;
  }

  it("quotes a deposit in 3 requests the first time and 2 after", async () => {
    const chain = recordedChain(DEPOSIT_WITHDRAW);
    const client = await warmed(chain);
    const quote = { sharesOut: "0.999999", shareDecimals: 6, blockingIssues: [] };

    // The first quote also reads the asset mint's decimals, once per cache window.
    chain.at(slots[1]);
    const first = await settle(
      client.quoteVaultDeposit(sandbox, { providerReference: VAULT, amount: "1" })
    );
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 1, getAccountInfo: 1, getBlockTime: 1 },
      rounds: 2,
      accountLists: sorted(QUOTE_ACCOUNTS),
      unexpected: [],
    });
    expect(first).toEqual(quote);

    chain.at(slots[2]);
    const warm = await settle(
      client.quoteVaultDeposit(sandbox, { providerReference: VAULT, amount: "1" })
    );
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 1, getBlockTime: 1 },
      rounds: 2,
      accountLists: sorted(QUOTE_ACCOUNTS),
      unexpected: [],
    });
    expect(warm).toEqual(quote);
  });

  it("builds a deposit from one read of the quote context and the holder's records", async () => {
    const chain = recordedChain(DEPOSIT_WITHDRAW);
    const client = vedaClient();
    const build = (input: { owner: string; rentPayer?: string }) =>
      client.buildVaultDeposit(sandbox, { ...DEPOSIT, ...input });

    // The compatibility verdict (its own client, ten minutes), the shared
    // client, the static facts and the mint's decimals, all filled once.
    chain.at(slots[0]);
    await build({ owner: HOLDER_A });
    expect(chain.take().unexpected).toEqual([]);

    chain.at(slots[1]);
    const repeat = await client.buildVaultDeposit(sandbox, { ...DEPOSIT, owner: HOLDER_A });
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 1, getBlockTime: 1 },
      rounds: 2,
      accountLists: sorted([...QUOTE_ACCOUNTS, ...records(HOLDER_A)]),
      unexpected: [],
    });
    expect(repeat).toMatchObject({
      assetIdentity: IDENTITY,
      accepted: { amount: "1", minSharesOut: "0.99" },
      createsShareAccount: false,
    });
    expect(digest(repeat)).toBe("14ec1fecc13e4a70c4cd51b6a6b80bb4dc3f6f3bba26bb02b43fceacc60b882c");
    await assertFireblocksProposal(repeat, HOLDER_A);

    // A sponsored build also reads whether the vault's asset account exists (the
    // share account is already held), and creates neither here: Kora charges the sponsor rent even for a no-op create.
    chain.at(slots[2]);
    const sponsored = await build({ owner: HOLDER_A, rentPayer: HOLDER_B });
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 2, getBlockTime: 1 },
      rounds: 3,
      accountLists: sorted([...QUOTE_ACCOUNTS, ...records(HOLDER_A)], [VAULT_ASSET_ACCOUNT]),
      unexpected: [],
    });
    expect(sponsored).toMatchObject({ createsShareAccount: false });
    expect(createdAccounts(sponsored)).toEqual([]);
    expect(digest(sponsored)).toBe(
      "baa5820f56dda18493f2068e1e17c55daac84da0a93c5de1a12203d01ca27ea8"
    );

    // A first deposit reads the allowed-user rent minimum in that same round.
    chain.at(slots[3]);
    const first = await build({ owner: FIRST_OWNER, rentPayer: HOLDER_B });
    expect(chain.take()).toEqual({
      requests: {
        getMultipleAccounts: 2,
        getBlockTime: 1,
        getMinimumBalanceForRentExemption: 1,
      },
      rounds: 3,
      accountLists: sorted([...QUOTE_ACCOUNTS, ...FIRST_RECORDS], [VAULT_ASSET_ACCOUNT]),
      unexpected: [],
    });
    expect(first).toMatchObject({ createsShareAccount: true });
    expect(createdAccounts(first)).toEqual([FIRST_SHARE_ACCOUNT]);
    expect(digest(first)).toBe("54068d2437e132c10cfcb5b1b9e213a2c2c504ea51b1c196207da49a600cab4e");

    chain.at(slots[4]);
    const unsponsored = await build({ owner: FIRST_OWNER });
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 1, getBlockTime: 1 },
      rounds: 2,
      accountLists: sorted([...QUOTE_ACCOUNTS, ...FIRST_RECORDS]),
      unexpected: [],
    });
    expect(digest(unsponsored)).toBe(
      "340f160fc4076bf078a57ee6405e4bfc5388a22447737ce7ff004c025b924867"
    );
  });

  it("quotes and builds an instant exit from one read of its accounts", async () => {
    const chain = recordedChain(DEPOSIT_WITHDRAW);
    const client = await warmed(chain);
    const exitAccounts = [...QUOTE_ACCOUNTS, ...records(HOLDER_B), QUEUE_STATE];

    chain.at(slots[1]);
    const quote = await settle(
      client.quoteVaultWithdrawal(sandbox, { providerReference: VAULT, shares: "1" })
    );
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 1, getAccountInfo: 1, getBlockTime: 1 },
      rounds: 2,
      accountLists: sorted(QUOTE_ACCOUNTS),
      unexpected: [],
    });
    expect(quote).toEqual({ assetsOut: "1", assetDecimals: 6, blockingIssues: [] });

    // The build's route check reads the queue state too.
    chain.at(slots[2]);
    const exit = await client.buildVaultWithdrawal(sandbox, EXIT);
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 1, getBlockTime: 1 },
      rounds: 2,
      accountLists: sorted(exitAccounts),
      unexpected: [],
    });
    expect(exit).toMatchObject({
      assetIdentity: IDENTITY,
      accepted: { shares: "1", minAmountOut: "0.99" },
    });
    expect(digest(exit)).toBe("84e0ef3bf156d6b004c317a086e0bbd14b57fadb0ce1ad88f5e65edfff0b6443");
    await assertFireblocksProposal(exit, HOLDER_B);

    chain.at(slots[3]);
    const sponsored = await client.buildVaultWithdrawal(sandbox, { ...EXIT, rentPayer: HOLDER_A });
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 2, getBlockTime: 1 },
      rounds: 3,
      accountLists: sorted(exitAccounts, ["D22QtxH1V1nZpyPoi4ct3Ji12C1VkG1bM3rxyuttDa1r"]),
      unexpected: [],
    });
    expect(createdAccounts(sponsored)).toEqual([]);
    expect(digest(sponsored)).toBe(
      "c65713ffbdb7acf18b411d4093b9d84c47e29dc60727b11f0f122181e07dde78"
    );

    // The SDK's balance check refuses from the same live holding.
    chain.at(slots[4]);
    const refused = await settle(client.buildVaultWithdrawal(sandbox, { ...EXIT, shares: "4" }));
    expect(chain.take()).toEqual({
      requests: { getMultipleAccounts: 1, getBlockTime: 1 },
      rounds: 2,
      accountLists: sorted(exitAccounts),
      unexpected: [],
    });
    expect(refused).toMatchObject({
      code: "WITHDRAWAL_LIMIT_EXCEEDED",
      message: expect.stringContaining("Insufficient share balance"),
    });
  });
});
