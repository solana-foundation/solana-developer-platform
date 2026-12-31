import type { EarnVaultTransactionPlan } from "@sdp/earn/types";
import type { FeePaymentPort } from "@sdp/fee-payment/port";
import * as factory from "@sdp/rpc/factory";
import { runInClusterScope } from "@sdp/rpc/scope";
import * as solanaRpc from "@sdp/rpc/solana";
import {
  JUPITER_LEND_EARN_PROGRAM_IDS,
  JUPITER_LEND_LIQUIDITY_PROGRAM_IDS,
} from "@sdp/types/jupiter-lend-programs";
import { JUPITER_AGGREGATOR_PROGRAM_ID } from "@sdp/types/jupiter-swap-programs";
import { KAMINO_DEVNET_KVAULT_PROGRAM_ID } from "@sdp/types/kamino-programs";
import { vedaDeployment } from "@sdp/types/veda-programs";
import { GENESIS_HASH_BY_CLUSTER, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import {
  AccountRole,
  type Address,
  address,
  type Blockhash,
  createNoopSigner,
  generateKeyPairSigner,
  getAddressDecoder,
  getBase58Decoder,
  getBase58Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getTransactionSizeLimit,
  type Signature,
} from "@solana/kit";
import { SYSTEM_PROGRAM_ADDRESS } from "@solana-program/system";
import {
  findAssociatedTokenPda,
  getTransferCheckedInstruction,
  getTransferInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseJsonRpcRequest } from "@/test/helpers/cluster-rpc";
import { fetchFailedError, rpcHttpError } from "@/test/helpers/rpc-errors";
import { LIGHTHOUSE_PROGRAM_ADDRESS } from "./payout-balance-check";
import { custodyTransactionSummary } from "./transaction-summary";
import { createVaultDeadline } from "./vault-deadline";
import * as execution from "./vault-execution.service";
import { VaultTransactionTooLargeError } from "./vault-execution.service";
import type { VaultFeeMode } from "./vault-sponsorship";

/** Each stage in the cluster scope a Sandbox request opens, as every caller runs it. */
function inSandbox<TArgs extends unknown[], TResult>(
  operation: (...args: TArgs) => TResult
): (...args: TArgs) => TResult {
  return (...args) =>
    runInClusterScope({ projectId: null, environment: "sandbox" }, () => operation(...args));
}

const broadcastVaultTransaction = inSandbox(execution.broadcastVaultTransaction);
const compileUnsignedVaultTransaction = inSandbox(execution.compileUnsignedVaultTransaction);
const simulateVaultPlan = inSandbox(execution.simulateVaultPlan);

const ownerAddress = address("11111111111111111111111111111112");
const feePayerAddress = address("4YhMUz8xDgHMPAevvfMpnJX9TJmw9DTNDA1sNWPRZG9q");
const blockhash = "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2" as Blockhash;
const signature =
  "4hXTCkRzt9WyecNzV1XPgCDfGAZzQKNxLXgynz5QDuWJ5NFkqjAvuA3P73N5MtZ7e8KQLD6tPBm53RsNkUqJZiy" as Signature;

const plan: EarnVaultTransactionPlan = {
  cluster: "devnet",
  instructions: [
    {
      programAddress: "11111111111111111111111111111111",
      accounts: [],
      data: "",
    },
  ],
  lookupTables: [],
  assetIdentity: {
    depositTokenMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    shareMint: "So11111111111111111111111111111111111111112",
  },
};

const simulateSend = vi.fn();
const lookupTableSend = vi.fn();
/** Base64 wire transactions handed to `simulateTransaction`, newest last. */
const simulatedWire: string[] = [];
const rpc = {
  getMultipleAccounts: vi.fn(() => ({ send: lookupTableSend })),
  simulateTransaction: vi.fn((wire: string, _options: { innerInstructions?: boolean }) => {
    simulatedWire.push(wire);
    return { send: simulateSend };
  }),
};

/** The fee payer of a compiled transaction is always static account index 0. */
function feePayerOf(wire: string): string {
  const decoded = getTransactionDecoder().decode(Buffer.from(wire, "base64"));
  const payer = Object.keys(decoded.signatures)[0];
  if (!payer) throw new Error("compiled transaction has no signer slots");
  return payer;
}

function feePayment(overrides: Partial<FeePaymentPort> = {}): FeePaymentPort {
  return {
    providerId: "test",
    getFeePayer: vi.fn().mockResolvedValue(feePayerAddress),
    signAsFeePayer: vi.fn().mockImplementation(async (bytes: Uint8Array) => bytes),
    getSponsorshipConfiguration: vi.fn(),
    ...overrides,
  } as FeePaymentPort;
}

function depositFee(kind: VaultFeeMode["kind"], payer: Address): VaultFeeMode {
  switch (kind) {
    case "wallet-pays":
      return { kind };
    case "provider-executed":
      return { kind, additionalTransactionBytes: 204 };
    case "caller-provided":
      return { kind, feePayer: payer };
    case "sponsored":
      return { kind, feePayment: feePayment(), sponsor: payer };
    default: {
      const exhaustive: never = kind;
      throw new Error(`Unknown vault fee mode: ${String(exhaustive)}`);
    }
  }
}

function planForOwner(owner: Address): EarnVaultTransactionPlan {
  return {
    ...plan,
    instructions: [
      {
        programAddress: "11111111111111111111111111111111",
        accounts: [{ address: owner, role: AccountRole.READONLY_SIGNER }],
        data: "",
      },
    ],
  };
}

beforeEach(() => {
  simulatedWire.length = 0;
  simulateSend.mockReset().mockResolvedValue({ value: { err: null, logs: [] } });
  lookupTableSend.mockReset();
  rpc.getMultipleAccounts.mockClear();
  rpc.simulateTransaction.mockClear();
  vi.spyOn(factory, "createClusterRpc").mockReturnValue(rpc as never);
  vi.spyOn(solanaRpc, "getRecentBlockhash").mockResolvedValue({
    blockhash,
    lastValidBlockHeight: 100n,
  });
  vi.spyOn(solanaRpc, "sendTransaction").mockResolvedValue(signature);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let poolSequence = 0;

/**
 * Run the real scope client against a devnet pool endpoint no earlier test proved
 * (the pool's genesis proofs outlive a test) whose genesis probe answers
 * `genesis`, recording every JSON-RPC method that reaches it.
 */
function useRealPoolWithDevnetGenesis(genesis: string): string[] {
  vi.mocked(factory.createClusterRpc).mockRestore();
  vi.mocked(solanaRpc.getRecentBlockhash).mockRestore();
  vi.mocked(solanaRpc.sendTransaction).mockRestore();
  poolSequence += 1;
  vi.stubEnv(
    "SOLANA_RPC_DEFAULT_DEVNET_API_KEY_URL",
    `https://devnet-${poolSequence}.vault-execution.test`
  );
  const methods: string[] = [];
  vi.stubGlobal("fetch", async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const { id, method } = parseJsonRpcRequest(init);
    methods.push(method);
    if (method !== "getGenesisHash") throw new Error(`${method} reached a mismatched endpoint`);
    return Response.json({ jsonrpc: "2.0", id, result: genesis });
  });
  return methods;
}

describe("vault execution validation", () => {
  it("refuses caller-signed transactions that require any signer besides the owner", async () => {
    const extraSigner = await generateKeyPairSigner();
    const walletPlan: EarnVaultTransactionPlan = {
      ...plan,
      instructions: [
        {
          programAddress: "11111111111111111111111111111111",
          accounts: [{ address: extraSigner.address, role: AccountRole.READONLY_SIGNER }],
          data: "",
        },
      ],
    };

    expect(() =>
      compileUnsignedVaultTransaction({
        deadline: createVaultDeadline(),
        expectedAssetIdentity: walletPlan.assetIdentity,
        plan: walletPlan,
        owner: ownerAddress,
        prepared: {
          plan: walletPlan,
          lookupTables: {},
          version: 0,
          blockhash,
          lastValidBlockHeight: 100n,
        },
      })
    ).toThrow("must require only the owner signature");
  });

  it("compiles a caller-provided fee payer into slot zero beside the owner", () => {
    const walletPlan = planForOwner(ownerAddress);
    const unsigned = compileUnsignedVaultTransaction({
      deadline: createVaultDeadline(),
      expectedAssetIdentity: walletPlan.assetIdentity,
      plan: walletPlan,
      owner: ownerAddress,
      feePayer: feePayerAddress,
      prepared: {
        plan: walletPlan,
        lookupTables: {},
        version: 0,
        blockhash,
        lastValidBlockHeight: 100n,
      },
    });
    const decoded = getTransactionDecoder().decode(unsigned.bytes);
    // Ordered and exact: kit places the fee payer at static slot zero, and the
    // submit's recorded signature (= the on-chain txid) reads that slot.
    expect(Object.keys(decoded.signatures)).toEqual([feePayerAddress, ownerAddress]);
    expect(Object.values(decoded.signatures)).toEqual([null, null]);
  });

  it("still refuses a smuggled third signer when a fee payer is requested", async () => {
    const extraSigner = await generateKeyPairSigner();
    const walletPlan: EarnVaultTransactionPlan = {
      ...plan,
      instructions: [
        {
          programAddress: "11111111111111111111111111111111",
          accounts: [
            { address: ownerAddress, role: AccountRole.READONLY_SIGNER },
            { address: extraSigner.address, role: AccountRole.READONLY_SIGNER },
          ],
          data: "",
        },
      ],
    };

    expect(() =>
      compileUnsignedVaultTransaction({
        deadline: createVaultDeadline(),
        expectedAssetIdentity: walletPlan.assetIdentity,
        plan: walletPlan,
        owner: ownerAddress,
        feePayer: feePayerAddress,
        prepared: {
          plan: walletPlan,
          lookupTables: {},
          version: 0,
          blockhash,
          lastValidBlockHeight: 100n,
        },
      })
    ).toThrow("must require exactly the fee-payer and owner signatures");
  });

  it("treats a fee payer equal to the owner as absent", () => {
    const walletPlan = planForOwner(ownerAddress);
    // Solana deduplicates account keys, so owner-as-fee-payer compiles to ONE
    // signer slot; the compile normalizes rather than tripping its own
    // two-slot assertion on a legitimate build.
    const unsigned = compileUnsignedVaultTransaction({
      deadline: createVaultDeadline(),
      expectedAssetIdentity: walletPlan.assetIdentity,
      plan: walletPlan,
      owner: ownerAddress,
      feePayer: ownerAddress,
      prepared: {
        plan: walletPlan,
        lookupTables: {},
        version: 0,
        blockhash,
        lastValidBlockHeight: 100n,
      },
    });
    const decoded = getTransactionDecoder().decode(unsigned.bytes);
    expect(Object.keys(decoded.signatures)).toEqual([ownerAddress]);
  });

  it("classifies an oversized simulation locally before any RPC read", async () => {
    const oversizedPlan: EarnVaultTransactionPlan = {
      ...planForOwner(ownerAddress),
      instructions: [
        {
          programAddress: "11111111111111111111111111111111",
          accounts: [{ address: ownerAddress, role: AccountRole.READONLY_SIGNER }],
          data: Buffer.alloc(1_300).toString("base64"),
        },
      ],
    };

    await expect(
      simulateVaultPlan({
        deadline: createVaultDeadline(),
        expectedAssetIdentity: oversizedPlan.assetIdentity,
        plan: oversizedPlan,
        owner: ownerAddress,
        fee: { kind: "caller-provided", feePayer: feePayerAddress },
      })
    ).rejects.toBeInstanceOf(VaultTransactionTooLargeError);
    // A plan without lookup tables is sized before its blockhash is read, so a
    // caller's compact retry spends no extra round trip.
    expect(factory.createClusterRpc).not.toHaveBeenCalled();
    expect(solanaRpc.getRecentBlockhash).not.toHaveBeenCalled();
    expect(simulateSend).not.toHaveBeenCalled();
  });

  it("reserves async provider additions before simulation so the compact retry can run", async () => {
    const nearLimit: EarnVaultTransactionPlan = {
      ...planForOwner(ownerAddress),
      instructions: [
        {
          programAddress: "11111111111111111111111111111111",
          accounts: [{ address: ownerAddress, role: AccountRole.READONLY_SIGNER }],
          data: Buffer.alloc(1_000).toString("base64"),
        },
      ],
    };
    // The SDP message itself fits, but the final provider-executed shape does not.
    const base = compileUnsignedVaultTransaction({
      deadline: createVaultDeadline(),
      expectedAssetIdentity: nearLimit.assetIdentity,
      plan: nearLimit,
      owner: ownerAddress,
      prepared: {
        plan: nearLimit,
        lookupTables: {},
        version: 0,
        blockhash,
        lastValidBlockHeight: 100n,
      },
    });
    const limit = getTransactionSizeLimit(getTransactionDecoder().decode(base.bytes));
    const finalSize = base.bytes.length + 204;
    expect(base.bytes.length).toBeLessThanOrEqual(limit);
    expect(finalSize).toBeGreaterThan(limit);
    await expect(
      simulateVaultPlan({
        deadline: createVaultDeadline(),
        expectedAssetIdentity: nearLimit.assetIdentity,
        plan: nearLimit,
        owner: ownerAddress,
        fee: { kind: "provider-executed", additionalTransactionBytes: 204 },
      })
    ).rejects.toMatchObject({
      name: "VaultTransactionTooLargeError",
      bytes: finalSize,
      message: expect.stringContaining(`Solana allows at most ${limit}`),
    });
    expect(factory.createClusterRpc).not.toHaveBeenCalled();
    expect(solanaRpc.getRecentBlockhash).not.toHaveBeenCalled();
    expect(simulateSend).not.toHaveBeenCalled();
  });

  it("blocks simulation and broadcast on wrong genesis", async () => {
    const methods = useRealPoolWithDevnetGenesis(GENESIS_HASH_BY_CLUSTER["mainnet-beta"]);
    const _owner = createNoopSigner(ownerAddress);

    await expect(
      simulateVaultPlan({
        deadline: createVaultDeadline(),
        expectedAssetIdentity: plan.assetIdentity,
        plan,
        owner: ownerAddress,
        fee: { kind: "wallet-pays" },
      })
    ).rejects.toMatchObject({ code: "RPC_UNAVAILABLE", reason: "cluster_mismatch" });
    await expect(
      broadcastVaultTransaction({
        deadline: createVaultDeadline(),
        bytes: new Uint8Array(),
      })
    ).rejects.toMatchObject({ code: "RPC_UNAVAILABLE", reason: "cluster_mismatch" });

    // The first path probed and cached the mismatch for the cooldown; nothing else left SDP.
    expect(methods).toEqual(["getGenesisHash"]);
    expect(simulateSend).not.toHaveBeenCalled();
  });

  it("rejects a provider plan that disagrees with the environment-derived cluster", async () => {
    const mainnetPlan = { ...plan, cluster: "mainnet-beta" } as const;

    await expect(
      simulateVaultPlan({
        deadline: createVaultDeadline(),
        expectedAssetIdentity: plan.assetIdentity,
        plan: mainnetPlan,
        owner: ownerAddress,
        fee: { kind: "wallet-pays" },
      })
    ).rejects.toThrow("Vault plan targets mainnet-beta, not the expected devnet cluster");

    expect(factory.createClusterRpc).not.toHaveBeenCalled();
  });

  it("rejects stale or poisoned asset identity before simulation or signing", async () => {
    const expectedAssetIdentity = {
      ...plan.assetIdentity,
      shareMint: "11111111111111111111111111111112",
    };

    await expect(
      simulateVaultPlan({
        deadline: createVaultDeadline(),
        expectedAssetIdentity,
        plan,
        owner: ownerAddress,
        fee: { kind: "wallet-pays" },
      })
    ).rejects.toThrow(/share mint.*does not match/);

    expect(factory.createClusterRpc).not.toHaveBeenCalled();
    expect(solanaRpc.getRecentBlockhash).not.toHaveBeenCalled();
  });

  /**
   * The reason sponsorship needed a single resolved value rather than three
   * decisions. Simulation enforces that the fee payer can PAY, so simulating a
   * sponsored transaction as its own zero-SOL owner is rejected with
   * `AccountNotFound` and no logs, before signing is ever reached.
   */
  it("simulates a sponsored plan as the sponsor, not the owner", async () => {
    const sponsor = address("4YhMUz8xDgHMPAevvfMpnJX9TJmw9DTNDA1sNWPRZG9q");

    const sponsored = await simulateVaultPlan({
      deadline: createVaultDeadline(),
      expectedAssetIdentity: plan.assetIdentity,
      plan,
      owner: ownerAddress,
      fee: { kind: "sponsored", feePayment: feePayment(), sponsor },
    });
    expect(sponsored.ok).toBe(true);
    expect(feePayerOf(simulatedWire.at(-1) ?? "")).toBe(sponsor);

    const walletPays = await simulateVaultPlan({
      deadline: createVaultDeadline(),
      expectedAssetIdentity: plan.assetIdentity,
      plan,
      owner: ownerAddress,
      fee: { kind: "wallet-pays" },
    });
    expect(walletPays.ok).toBe(true);
    expect(feePayerOf(simulatedWire.at(-1) ?? "")).toBe(ownerAddress);
  });

  it.each(["feePayer", "source.ownerAddress"])(
    "refuses an invoked %s before any lookup table or simulation RPC",
    async (field) => {
      const payer = address("11111111111111111111111111111111");
      const owner = field === "feePayer" ? ownerAddress : payer;
      await expect(
        simulateVaultPlan({
          deadline: createVaultDeadline(),
          expectedAssetIdentity: plan.assetIdentity,
          plan: { ...planForOwner(owner), lookupTables: [feePayerAddress] },
          owner,
          fee:
            field === "feePayer"
              ? { kind: "caller-provided", feePayer: payer }
              : { kind: "wallet-pays" },
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: "BAD_REQUEST",
        message: expect.stringContaining(field),
        details: { errors: [{ path: field, reason: "invalid_signing_address" }] },
      });
      expect(factory.createClusterRpc).not.toHaveBeenCalled();
      expect(simulateSend).not.toHaveBeenCalled();
    }
  );

  it.each(["caller-provided", "sponsored"] as const)(
    "rejects an invoked owner even with a %s fee payer",
    async (kind) => {
      const owner = address("11111111111111111111111111111111");
      await expect(
        simulateVaultPlan({
          deadline: createVaultDeadline(),
          expectedAssetIdentity: plan.assetIdentity,
          plan: planForOwner(owner),
          owner,
          fee:
            kind === "sponsored"
              ? { kind, sponsor: feePayerAddress, feePayment: feePayment() }
              : { kind, feePayer: feePayerAddress },
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        details: { errors: [{ path: "source.ownerAddress", reason: "invalid_signing_address" }] },
      });
      expect(simulateSend).not.toHaveBeenCalled();
    }
  );

  it("simulates a caller-provided plan as the named fee payer", async () => {
    const result = await simulateVaultPlan({
      deadline: createVaultDeadline(),
      expectedAssetIdentity: plan.assetIdentity,
      plan,
      owner: ownerAddress,
      fee: { kind: "caller-provided", feePayer: feePayerAddress },
    });
    expect(result.ok).toBe(true);
    // The funds check moves to the partner wallet — the whole point for
    // zero-SOL owners — and the simulated message matches the compiled one.
    expect(feePayerOf(simulatedWire.at(-1) ?? "")).toBe(feePayerAddress);
  });

  it("names the caller-provided fee payer in a fee simulation failure", async () => {
    simulateSend.mockResolvedValueOnce({ value: { err: "AccountNotFound", logs: [] } });

    const result = await simulateVaultPlan({
      deadline: createVaultDeadline(),
      expectedAssetIdentity: plan.assetIdentity,
      plan,
      owner: ownerAddress,
      fee: { kind: "caller-provided", feePayer: feePayerAddress },
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a failed simulation");
    expect(result.error).toContain(`the provided fee payer (${feePayerAddress}) holds no SOL`);
    expect(result.fault).toBe("caller");
  });

  const veda = vedaDeployment("devnet");
  if (!veda) throw new Error("Missing Veda devnet deployment");
  describe.each([
    {
      provider: "kamino",
      program: KAMINO_DEVNET_KVAULT_PROGRAM_ID,
      name: "user_token_ata",
      slot: 6,
    },
    { provider: "veda", program: veda.vaultProgramAddress, name: "user_ata", slot: 5 },
    {
      provider: "jupiter_lend",
      program: JUPITER_LEND_EARN_PROGRAM_IDS["mainnet-beta"],
      name: "depositor_token_account",
      slot: 1,
    },
  ])("$provider deposit funding", ({ provider, program, name, slot }) => {
    const mint = address(WELL_KNOWN_TOKENS.USDC.mints.devnet.address);
    const source = async () =>
      (
        await findAssociatedTokenPda({
          owner: ownerAddress,
          mint,
          tokenProgram: TOKEN_PROGRAM_ADDRESS,
        })
      )[0];
    async function simulate(ata: Address, fundingMint: string = mint) {
      const accounts: EarnVaultTransactionPlan["instructions"][number]["accounts"] = Array.from(
        { length: Math.max(5, slot + 1) },
        () => ({ address: TOKEN_PROGRAM_ADDRESS, role: AccountRole.READONLY })
      );
      accounts[0] = { address: ownerAddress, role: AccountRole.WRITABLE_SIGNER };
      accounts[2] = { address: feePayerAddress, role: AccountRole.WRITABLE };
      accounts[3] = { address: mint, role: AccountRole.READONLY };
      accounts[slot] = { address: ata, role: AccountRole.WRITABLE };
      const assetIdentity = { ...plan.assetIdentity, depositTokenMint: mint };
      return simulateVaultPlan({
        deadline: createVaultDeadline(),
        expectedAssetIdentity: assetIdentity,
        fundingMint,
        depositSource: { programAddress: program, name, slot },
        plan: {
          ...plan,
          assetIdentity,
          instructions: [{ programAddress: program, accounts, data: "" }],
        },
        owner: ownerAddress,
        fee: { kind: "wallet-pays" },
      });
    }
    it("requires the named missing input, correct mint and derived owner account", async () => {
      const missing = (account: string) => ({
        value: {
          err: { InstructionError: [0, { Custom: 3012 }] },
          logs: [
            `Program ${program} invoke [1]`,
            `Program log: AnchorError caused by account: ${account}. Error Code: AccountNotInitialized. Error Number: 3012. Error Message: Uninitialized.`,
          ],
        },
      });
      const ata = await source();
      simulateSend.mockResolvedValue(missing(name));
      await expect(simulate(ata)).resolves.toMatchObject({
        ok: false,
        refusal: { reason: "insufficient_token_balance", mint, cause: "missing_token_account" },
        error: expect.stringContaining("Send USDC"),
      });
      await expect(simulate(feePayerAddress)).resolves.not.toHaveProperty("refusal");
      await expect(
        simulate(ata, WELL_KNOWN_TOKENS.USDG.mints.devnet.address)
      ).resolves.not.toHaveProperty("refusal");
      simulateSend.mockResolvedValue(missing("user_shares_ata"));
      await expect(simulate(ata)).resolves.not.toHaveProperty("refusal");
    });

    it.each(["transfer", "transferChecked"] as const)(
      "recognizes the owner's jsonParsed %s only on the failed funding leg",
      async (type) => {
        const ata = await source();
        const info = {
          source: ata,
          destination: feePayerAddress,
          authority: ownerAddress,
          ...(type === "transfer"
            ? { amount: "10" }
            : { mint, tokenAmount: { amount: "10", decimals: 6, uiAmountString: "0.00001" } }),
        };
        const transfer = {
          program: "spl-token",
          programId: TOKEN_PROGRAM_ADDRESS,
          parsed: { type, info },
          stackHeight: 2n,
        };
        const failure = `Program ${TOKEN_PROGRAM_ADDRESS} failed: custom program error: 0x1`;
        const response = (instruction: unknown, logs: string[]) => ({
          value: {
            err: { InstructionError: [0n, { Custom: 1n }] },
            logs,
            innerInstructions: [{ index: 0n, instructions: [{ programId: program }, instruction] }],
          },
        });
        simulateSend.mockResolvedValue(response(transfer, [failure]));
        await expect(simulate(ata)).resolves.toMatchObject({
          ok: false,
          refusal: { reason: "insufficient_token_balance", mint },
        });
        expect(simulateSend).toHaveBeenCalledTimes(1);
        for (const invalid of [
          { ...transfer, programId: program },
          { ...transfer, parsed: { type: "burn", info } },
          { ...transfer, parsed: { type, info: { ...info, source: feePayerAddress } } },
          { ...transfer, parsed: { type, info: { ...info, authority: feePayerAddress } } },
          {
            ...transfer,
            parsed: { type: "transferChecked", info: { ...info, mint: feePayerAddress } },
          },
        ]) {
          simulateSend.mockResolvedValue(response(invalid, [failure]));
          await expect(simulate(ata)).resolves.not.toHaveProperty("refusal");
        }
        simulateSend.mockResolvedValue(response(transfer, []));
        await expect(simulate(ata)).resolves.not.toHaveProperty("refusal");
      }
    );

    it("checks the failed transfer's source before blaming the owner", async () => {
      const ata = await source();
      const checked = provider === "veda";
      const fields = { source: ata, mint, destination: feePayerAddress, authority: ownerAddress };
      function build(input: {
        source: Address;
        mint: Address;
        destination: Address;
        authority: Address;
      }) {
        const instruction = checked
          ? getTransferCheckedInstruction({ ...input, amount: 10n, decimals: 6 })
          : getTransferInstruction({ ...input, amount: 10n });
        return {
          accounts: instruction.accounts.map((meta) => meta.address),
          data: getBase58Decoder().decode(instruction.data),
        };
      }
      const valid = build(fields);
      const logs = [
        `Program ${program} invoke [1]`,
        `Program ${TOKEN_PROGRAM_ADDRESS} invoke [2]`,
        "Program log: Error: insufficient funds",
        `Program ${TOKEN_PROGRAM_ADDRESS} failed: custom program error: 0x1`,
      ];
      const transfer = ({ accounts, data }: typeof valid) => {
        simulateSend.mockImplementationOnce(async () => {
          const wire = simulatedWire.at(-1);
          if (!wire) throw new Error("Expected simulation wire");
          const tx = getTransactionDecoder().decode(Buffer.from(wire, "base64"));
          const keys = getCompiledTransactionMessageDecoder().decode(
            tx.messageBytes
          ).staticAccounts;
          return {
            value: {
              err: { InstructionError: [0, { Custom: 1 }] },
              logs,
              innerInstructions: [
                {
                  index: 0,
                  instructions: [
                    {
                      programIdIndex: keys.indexOf(TOKEN_PROGRAM_ADDRESS),
                      accounts: accounts.map((key) => {
                        const index = keys.indexOf(key);
                        return index === -1 ? keys.length : index;
                      }),
                      data,
                    },
                  ],
                },
              ],
            },
          };
        });
      };
      transfer(valid);
      await expect(simulate(ata)).resolves.toMatchObject({
        ok: false,
        refusal: { reason: "insufficient_token_balance", mint },
      });
      expect(rpc.simulateTransaction.mock.calls[0]?.[1].innerInstructions).toBe(true);
      expect(simulateSend).toHaveBeenCalledTimes(1);
      const bytes = getBase58Encoder().encode(valid.data);
      for (const invalid of [
        build({ ...fields, source: mint }),
        build({ ...fields, authority: mint }),
        build({ ...fields, destination: SYSTEM_PROGRAM_ADDRESS }),
        { ...valid, accounts: valid.accounts.slice(0, -1) },
        { ...valid, data: "0-invalid-base58" },
        { ...valid, data: getBase58Decoder().decode(bytes.slice(0, -1)) },
        { ...valid, data: getBase58Decoder().decode(Uint8Array.from([...bytes, 0])) },
        ...(checked ? [build({ ...fields, mint: ata })] : []),
      ]) {
        transfer(invalid);
        await expect(simulate(ata)).resolves.not.toHaveProperty("refusal");
      }
      simulateSend.mockResolvedValue({
        value: { err: { InstructionError: [0, { Custom: 1 }] }, logs },
      });
      await expect(simulate(ata)).resolves.not.toHaveProperty("refusal");
    });
  });

  it("preserves a standalone amount refusal and its raw program error", async () => {
    const err = { InstructionError: [1, { Custom: 7026 }] };
    const logs = [
      "Program log: AnchorError occurred. Error Code: DepositAmountBelowMinimum. Error Number: 7026. Error Message: Amount below minimum.",
    ];
    simulateSend.mockResolvedValueOnce({ value: { err, logs } });

    await expect(
      simulateVaultPlan({
        deadline: createVaultDeadline(),
        expectedAssetIdentity: plan.assetIdentity,
        plan,
        owner: ownerAddress,
        fee: { kind: "wallet-pays" },
      })
    ).resolves.toEqual({
      ok: false,
      fault: "caller",
      standalone: true,
      refusal: { reason: "provider_refused" },
      error: "This deposit is below the vault minimum.",
      raw: JSON.stringify(err),
      logs,
    });
  });

  it("translates a fee-payer simulation failure into a readable verdict", async () => {
    simulateSend.mockResolvedValueOnce({ value: { err: "AccountNotFound", logs: [] } });

    const result = await simulateVaultPlan({
      deadline: createVaultDeadline(),
      expectedAssetIdentity: plan.assetIdentity,
      plan,
      owner: ownerAddress,
      fee: { kind: "wallet-pays" },
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a failed simulation");
    expect(result.error).toContain("the wallet holds no SOL");
    // The chain's variant rides beside the prose for operators, never inside it.
    expect(result.error).not.toContain("AccountNotFound");
    expect(result.raw).toBe('"AccountNotFound"');
    expect(result.fault).toBe("caller");
  });

  it("marks a sponsored fee-payer failure as SDP's fault", async () => {
    simulateSend.mockResolvedValueOnce({ value: { err: "AccountNotFound", logs: [] } });

    const result = await simulateVaultPlan({
      deadline: createVaultDeadline(),
      expectedAssetIdentity: plan.assetIdentity,
      plan,
      owner: ownerAddress,
      fee: { kind: "sponsored", feePayment: feePayment(), sponsor: feePayerAddress },
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a failed simulation");
    expect(result.error).toContain("SDP's fee sponsor holds no SOL");
    expect(result.fault).toBe("sponsor");
  });
});

function tableResponse(addresses: readonly string[]) {
  return {
    context: { slot: 1n },
    value: [
      {
        owner: "AddressLookupTab1e1111111111111111111111111",
        executable: false,
        lamports: 1n,
        data: {
          program: "address-lookup-table",
          parsed: {
            type: "lookupTable",
            info: { addresses },
          },
          space: BigInt(56 + 32 * addresses.length),
        },
      },
    ],
  };
}
describe("vault lookup-table reads", () => {
  const lookupTable = "11111111111111111111111111111113";
  const planWithLookupTable: EarnVaultTransactionPlan = {
    ...plan,
    lookupTables: [lookupTable],
    instructions: [
      {
        programAddress: "11111111111111111111111111111111",
        accounts: [{ address: plan.assetIdentity.depositTokenMint, role: AccountRole.READONLY }],
        data: "",
      },
    ],
  };

  function simulate() {
    return simulateVaultPlan({
      deadline: createVaultDeadline(),
      expectedAssetIdentity: plan.assetIdentity,
      plan: planWithLookupTable,
      owner: ownerAddress,
      fee: { kind: "wallet-pays" },
    });
  }

  it("batches shared tables but sizes each route with only its own compression", async () => {
    const accounts = Array.from({ length: 10 }, (_, index) =>
      getAddressDecoder().decode(new Uint8Array(32).fill(index + 1))
    );
    const unreadableTable = "11111111111111111111111111111114";
    const response = tableResponse(accounts);
    lookupTableSend.mockResolvedValue({
      ...response,
      value: [{ ...response.value[0], data: ["", "base64"] }, ...response.value],
    });
    const large = {
      ...planWithLookupTable,
      instructions: [
        {
          programAddress: "11111111111111111111111111111111",
          accounts: accounts.map((key) => ({ address: key, role: AccountRole.READONLY })),
          data: Buffer.alloc(850).toString("base64"),
        },
      ],
    };
    const plans = new Map([
      ["unreadable", { ...large, lookupTables: [unreadableTable, lookupTable] }],
      ["compressed", large],
      ["shared", planWithLookupTable],
      ["uncompressed", { ...large, lookupTables: [] }],
    ]);
    const fits = await inSandbox(execution.sizeVaultPlans)(
      plans,
      ownerAddress,
      0,
      createVaultDeadline()
    );
    expect(Object.fromEntries(fits)).toEqual({
      compressed: true,
      shared: true,
      uncompressed: false,
    });
    expect(lookupTableSend).toHaveBeenCalledOnce();
    expect(rpc.getMultipleAccounts).toHaveBeenCalledWith([unreadableTable, lookupTable], {
      encoding: "jsonParsed",
    });
    expect(solanaRpc.getRecentBlockhash).not.toHaveBeenCalled();
    expect(simulateSend).not.toHaveBeenCalled();
  });

  it("still sizes a table-free route when the lookup RPC fails", async () => {
    lookupTableSend.mockRejectedValue(new Error("Lookup unavailable"));
    const fits = await inSandbox(execution.sizeVaultPlans)(
      new Map([
        ["table-free", plan],
        ["needs-table", planWithLookupTable],
      ]),
      ownerAddress,
      0,
      createVaultDeadline()
    );
    expect(Object.fromEntries(fits)).toEqual({ "table-free": true });
    expect(lookupTableSend).toHaveBeenCalledOnce();
  });

  describe("sponsored swap simulation", () => {
    const earn = JUPITER_LEND_EARN_PROGRAM_IDS["mainnet-beta"];
    const liquidity = JUPITER_LEND_LIQUIDITY_PROGRAM_IDS["mainnet-beta"];
    const programs = [earn, liquidity];
    const venue = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
    const swapped = {
      ...planWithLookupTable,
      instructions: [
        {
          programAddress: JUPITER_AGGREGATOR_PROGRAM_ID,
          accounts: [
            { address: ownerAddress, role: AccountRole.READONLY_SIGNER },
            { address: venue, role: AccountRole.READONLY },
            { address: plan.assetIdentity.depositTokenMint, role: AccountRole.WRITABLE },
          ],
          data: "",
        },
        {
          programAddress: earn,
          accounts: [{ address: liquidity, role: AccountRole.READONLY }],
          data: "",
        },
      ],
    };

    function simulateSwap(innerInstructions: unknown, swapProbe?: execution.VaultSimulationReads) {
      // Five static keys, then the writable mint, then the read-only venue.
      lookupTableSend.mockResolvedValue(
        tableResponse([venue, plan.assetIdentity.depositTokenMint])
      );
      simulateSend.mockResolvedValue({ value: { err: null, innerInstructions } });
      return simulateVaultPlan({
        deadline: createVaultDeadline(),
        expectedAssetIdentity: plan.assetIdentity,
        plan: { ...swapped, lookupTables: [...swapped.lookupTables] },
        owner: ownerAddress,
        fee: depositFee("sponsored", feePayerAddress),
        swapProbe,
        sponsoredSwapPrograms: programs,
      });
    }

    /** `swapped`, too large for v0 even with its tables, so a v1-capable build moves to v1. */
    const oversizedSwapped: EarnVaultTransactionPlan = {
      ...swapped,
      instructions: swapped.instructions.map((instruction, index) =>
        index === 0 ? { ...instruction, data: Buffer.alloc(1_300).toString("base64") } : instruction
      ),
    };

    it("resolves loaded addresses in message order and permits the vault's own CPI", async () => {
      lookupTableSend.mockResolvedValue(
        tableResponse([venue, plan.assetIdentity.depositTokenMint])
      );
      const probe = await simulateVaultPlan({
        deadline: createVaultDeadline(),
        expectedAssetIdentity: plan.assetIdentity,
        plan: swapped,
        owner: ownerAddress,
        fee: depositFee("sponsored", feePayerAddress),
      });
      if (!probe.ok) throw new Error(probe.error);
      expect(rpc.simulateTransaction.mock.calls[0]?.[1].innerInstructions).toBeUndefined();
      const { lookupTables, blockhash, lastValidBlockHeight } = probe.prepared;
      const reads = { lookupTables, blockhash, lastValidBlockHeight, version: 0 as const };
      const result = await simulateSwap(
        [
          { index: 0n, instructions: [{ programIdIndex: 6n }] },
          { index: 1, instructions: [{ programId: liquidity }] },
        ],
        reads
      );
      expect(result).toMatchObject({ ok: true, prepared: reads });
      expect(rpc.simulateTransaction).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ innerInstructions: true })
      );
      expect(lookupTableSend).toHaveBeenCalledOnce();
      expect(solanaRpc.getRecentBlockhash).toHaveBeenCalledOnce();
      expect(simulateSend).toHaveBeenCalledTimes(2);
    });

    it("checks a v1 swap's inner programs against its static accounts", async () => {
      lookupTableSend.mockResolvedValue(
        tableResponse([venue, plan.assetIdentity.depositTokenMint])
      );
      simulateSend.mockResolvedValue({
        value: {
          err: null,
          innerInstructions: [
            { index: 0, instructions: [{ programId: venue }] },
            { index: 1, instructions: [{ programId: liquidity }] },
          ],
        },
      });
      const result = await simulateVaultPlan({
        deadline: createVaultDeadline(),
        expectedAssetIdentity: plan.assetIdentity,
        plan: oversizedSwapped,
        owner: ownerAddress,
        fee: depositFee("sponsored", feePayerAddress),
        sponsoredSwapPrograms: programs,
        allowedVersion: 1,
      });
      expect(result).toMatchObject({ ok: true, prepared: { version: 1, lookupTables: {} } });
      // v0 is tried first with its tables; the oversized result moves to v1 without them.
      expect(lookupTableSend).toHaveBeenCalledOnce();
    });

    it("lets a payout swap's Lighthouse snapshot create its memory account", async () => {
      lookupTableSend.mockResolvedValue(
        tableResponse([venue, plan.assetIdentity.depositTokenMint])
      );
      simulateSend.mockResolvedValue({
        value: {
          err: null,
          innerInstructions: [
            { index: 0, instructions: [{ programId: venue }] },
            { index: 2, instructions: [{ programId: SYSTEM_PROGRAM_ADDRESS }] },
          ],
        },
      });
      const result = await simulateVaultPlan({
        deadline: createVaultDeadline(),
        expectedAssetIdentity: plan.assetIdentity,
        plan: {
          ...oversizedSwapped,
          instructions: [
            ...oversizedSwapped.instructions,
            {
              programAddress: LIGHTHOUSE_PROGRAM_ADDRESS,
              accounts: [
                { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
                { address: feePayerAddress, role: AccountRole.WRITABLE_SIGNER },
              ],
              data: "",
            },
          ],
        },
        owner: ownerAddress,
        fee: depositFee("sponsored", feePayerAddress),
        sponsoredSwapPrograms: programs,
        allowedVersion: 1,
      });
      expect(result).toMatchObject({ ok: true });
    });

    it("refuses a v1 swap whose inner programs include one not approved for its step", async () => {
      lookupTableSend.mockResolvedValue(
        tableResponse([venue, plan.assetIdentity.depositTokenMint])
      );
      simulateSend.mockResolvedValue({
        value: {
          err: null,
          innerInstructions: [
            { index: 0, instructions: [{ programId: venue }, { programId: liquidity }] },
          ],
        },
      });
      await expect(
        simulateVaultPlan({
          deadline: createVaultDeadline(),
          expectedAssetIdentity: plan.assetIdentity,
          plan: oversizedSwapped,
          owner: ownerAddress,
          fee: depositFee("sponsored", feePayerAddress),
          sponsoredSwapPrograms: programs,
          allowedVersion: 1,
        })
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        details: { reason: "atomic_swap_route_unavailable" },
      });
      // v0 is tried first with its tables; the oversized result moves to v1 without them.
      expect(lookupTableSend).toHaveBeenCalledOnce();
    });

    it.each([{ programId: liquidity }, { programIdIndex: 5 }])(
      "refuses an extra swap CPI even alongside an approved venue (%o)",
      async (unapproved) => {
        await expect(
          simulateSwap([{ index: 0, instructions: [{ programId: venue }, unapproved] }])
        ).rejects.toMatchObject({
          code: "BAD_REQUEST",
          details: {
            reason: "atomic_swap_route_unavailable",
            depositTokenMint: plan.assetIdentity.depositTokenMint,
          },
        });
      }
    );

    it.each([
      { trace: null },
      { trace: undefined },
      { trace: [] },
      { trace: [{ index: 0, instructions: [{ programId: JUPITER_AGGREGATOR_PROGRAM_ID }] }] },
      { trace: [{ index: 2, instructions: [{ programId: venue }] }] },
      { trace: [{ index: 0, instructions: [{ programIdIndex: 7 }] }] },
      { trace: [{ index: 0, instructions: [{ programIdIndex: 6, programId: liquidity }] }] },
    ])("fails closed on an unverifiable trace $trace", async ({ trace }) => {
      await expect(simulateSwap(trace)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    });
  });

  describe.each(["wallet-pays", "caller-provided", "sponsored", "provider-executed"] as const)(
    "%s direct deposits",
    (kind) => {
      // With the fixture's accounts and memo, these payloads reach 1,232
      // bytes exactly. A second fee payer costs 32 key and 64 signature bytes.
      const ownerPays = kind === "wallet-pays" || kind === "provider-executed";
      const payer = ownerPays ? ownerAddress : feePayerAddress;
      const overhead = kind === "provider-executed" ? 204 : 0;
      const extra = ownerPays ? overhead : 96;
      it.each([
        { dataBytes: 608 - extra, compact: false, reads: 0 },
        { dataBytes: 609 - extra, compact: true, reads: 0 },
        { dataBytes: 663 - extra, compact: true, reads: 0 },
        { dataBytes: 664 - extra, compact: true, reads: 1 },
      ])(
        "uses only the compression needed for $dataBytes data bytes",
        async ({ dataBytes, compact, reads }) => {
          const accounts = Array.from({ length: 10 }, (_, index) =>
            getAddressDecoder().decode(new Uint8Array(32).fill(index + 1))
          );
          const deposit: EarnVaultTransactionPlan = {
            ...plan,
            lookupTableIfOversized: lookupTable,
            instructions: [
              {
                programAddress: "11111111111111111111111111111111",
                accounts: [
                  { address: ownerAddress, role: AccountRole.READONLY_SIGNER },
                  ...accounts.map((key) => ({ address: key, role: AccountRole.READONLY })),
                ],
                data: Buffer.alloc(dataBytes).toString("base64"),
              },
            ],
          };
          const id = "earn_wallet_transaction_00000000-0000-4000-8000-000000000001";
          const fee = depositFee(kind, payer);
          const { plan: bound, compact: usedCompactMemo } = execution.bindDirectDeposit(
            deposit,
            id,
            ownerAddress,
            fee
          );
          expect(usedCompactMemo).toBe(compact);
          expect(bound.instructions).toEqual(
            execution.appendVaultRequestMemo(deposit, "strategy-deposit", id, { compact })
              .instructions
          );
          lookupTableSend.mockResolvedValue(tableResponse(accounts));
          const input = {
            deadline: createVaultDeadline(),
            expectedAssetIdentity: deposit.assetIdentity,
            plan: bound,
            owner: ownerAddress,
          };
          const simulation = await simulateVaultPlan({ ...input, fee });
          if (!simulation.ok) throw new Error(simulation.error);
          const unsigned = compileUnsignedVaultTransaction({
            ...input,
            feePayer: ownerPays ? undefined : payer,
            prepared: simulation.prepared,
          });
          if (kind !== "caller-provided") {
            const review = inSandbox(custodyTransactionSummary)({
              ...unsigned,
              walletId: "cwlt_deposit",
              providerExecuted: kind === "provider-executed",
              feeMode: ownerPays ? "wallet" : "sponsored",
            });
            expect(review.feePayer).toBe(payer);
            expect(review.feeKind).toBe(ownerPays ? "network_wallet" : "network_sponsored");
            expect(review.instructions).toMatchObject([
              {
                programAddress: SYSTEM_PROGRAM_ADDRESS,
                accounts: [
                  { address: ownerAddress, signer: true, writable: ownerPays },
                  ...accounts.map((address) => ({ address, signer: false, writable: false })),
                ],
                dataLength: dataBytes,
              },
              { name: "Memo", accounts: [] },
            ]);
          }
          expect(lookupTableSend).toHaveBeenCalledTimes(reads);
          expect(simulatedWire).toEqual([Buffer.from(unsigned.bytes).toString("base64")]);
          const transaction = getTransactionDecoder().decode(unsigned.bytes);
          if (dataBytes + extra === 608 || dataBytes + extra === 663)
            expect(unsigned.bytes.length + overhead).toBe(getTransactionSizeLimit(transaction));
          expect(Object.keys(transaction.signatures)).toEqual(
            ownerPays ? [ownerAddress] : [payer, ownerAddress]
          );
        }
      );
    }
  );

  it("rethrows an exhausted transport failure without simulating an unprepared plan", async () => {
    vi.useFakeTimers();
    const failure = rpcHttpError(503);
    lookupTableSend.mockRejectedValue(failure);

    // A missing RPC mock method used to satisfy a truthy-rejection assertion.
    // Require the exact transport error and real retries, not just any throw.
    const rejection = expect(simulate()).rejects.toBe(failure);
    await Promise.all([rejection, vi.runAllTimersAsync()]);

    expect(lookupTableSend).toHaveBeenCalledTimes(4);
    expect(simulateSend).not.toHaveBeenCalled();
  });

  it("does not retry a permanent lookup-table read failure", async () => {
    const failure = new Error("Invalid params: invalid account address");
    lookupTableSend.mockRejectedValue(failure);

    await expect(simulate()).rejects.toMatchObject({ code: "SOLANA_RPC_ERROR", cause: failure });

    expect(lookupTableSend).toHaveBeenCalledOnce();
    expect(simulateSend).not.toHaveBeenCalled();
  });

  it("recovers a transient read and uses the fetched table in the simulated transaction", async () => {
    vi.useFakeTimers();
    lookupTableSend
      .mockRejectedValueOnce(fetchFailedError())
      .mockResolvedValue(tableResponse([plan.assetIdentity.depositTokenMint]));

    const result = expect(simulate()).resolves.toMatchObject({
      ok: true,
      prepared: { lookupTables: { [lookupTable]: [plan.assetIdentity.depositTokenMint] } },
    });
    await Promise.all([result, vi.runAllTimersAsync()]);

    expect(rpc.getMultipleAccounts).toHaveBeenCalledWith([lookupTable], {
      encoding: "jsonParsed",
    });
    expect(lookupTableSend).toHaveBeenCalledTimes(2);
    expect(simulateSend).toHaveBeenCalledOnce();

    const transaction = getTransactionDecoder().decode(
      Buffer.from(simulatedWire.at(-1) ?? "", "base64")
    );
    const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    if (message.version !== 0) throw new Error("expected a v0 simulation transaction");
    expect(message.addressTableLookups).toEqual([
      { lookupTableAddress: lookupTable, readonlyIndexes: [0], writableIndexes: [] },
    ]);
    expect(message.staticAccounts).not.toContain(plan.assetIdentity.depositTokenMint);
    // The instruction must reference the loaded address, after all static accounts.
    expect(message.instructions[0]?.accountIndices).toEqual([message.staticAccounts.length]);
  });
});

it("labels the Kamino deposit only for its program and leaves opaque calls reviewable", () => {
  // Anchor deposit of 100 USDC. The same discriminator alone is insufficient to label a call.
  const data = Buffer.from("f223c68952e1f2b600e1f50500000000", "hex").toString("base64");
  const deposit = {
    ...plan,
    instructions: [KAMINO_DEVNET_KVAULT_PROGRAM_ID, JUPITER_AGGREGATOR_PROGRAM_ID].map(
      (programAddress) => ({
        programAddress,
        data,
        accounts: [{ address: ownerAddress, role: AccountRole.WRITABLE_SIGNER }],
      })
    ),
  };
  const unsigned = compileUnsignedVaultTransaction({
    deadline: createVaultDeadline(),
    expectedAssetIdentity: deposit.assetIdentity,
    plan: deposit,
    owner: ownerAddress,
    prepared: {
      plan: deposit,
      version: 0,
      lookupTables: {},
      blockhash,
      lastValidBlockHeight: 100n,
    },
  });
  const review = inSandbox(custodyTransactionSummary)({
    ...unsigned,
    walletId: "cwlt_kamino",
    providerExecuted: true,
    feeMode: "wallet",
  });
  expect(review.instructions).toMatchObject([
    { name: "deposit", programAddress: KAMINO_DEVNET_KVAULT_PROGRAM_ID, dataLength: 16 },
    { name: null, programAddress: JUPITER_AGGREGATOR_PROGRAM_ID, dataLength: 16 },
  ]);
  expect(review.instructions[0]?.dataSha256).toBe(review.instructions[1]?.dataSha256);
  expect(JSON.stringify(review)).not.toContain(data);
});

describe("v1 vault transactions", () => {
  const lookupTable = "11111111111111111111111111111113";

  function simulateAt(
    simulatedPlan: EarnVaultTransactionPlan,
    allowedVersion: 0 | 1
  ): ReturnType<typeof simulateVaultPlan> {
    return simulateVaultPlan({
      deadline: createVaultDeadline(),
      expectedAssetIdentity: simulatedPlan.assetIdentity,
      plan: simulatedPlan,
      owner: ownerAddress,
      fee: { kind: "caller-provided", feePayer: feePayerAddress },
      allowedVersion,
    });
  }

  function simulatedMessage() {
    const transaction = getTransactionDecoder().decode(
      Buffer.from(simulatedWire.at(-1) ?? "", "base64")
    );
    return getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  }

  /** A plan over the v0 limit: one instruction carries 1,300 bytes of data. */
  function oversized(): EarnVaultTransactionPlan {
    return {
      ...planForOwner(ownerAddress),
      instructions: [
        {
          programAddress: "11111111111111111111111111111111",
          accounts: [{ address: ownerAddress, role: AccountRole.READONLY_SIGNER }],
          data: Buffer.alloc(1_300).toString("base64"),
        },
      ],
    };
  }

  it("reads each lookup table once across retries that share their reads", async () => {
    lookupTableSend.mockResolvedValue(tableResponse([plan.assetIdentity.depositTokenMint]));
    const tabled = { ...planForOwner(ownerAddress), lookupTables: [lookupTable] };
    const tableReads = new Map();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const simulation = await simulateVaultPlan({
        deadline: createVaultDeadline(),
        expectedAssetIdentity: tabled.assetIdentity,
        plan: tabled,
        owner: ownerAddress,
        fee: { kind: "caller-provided", feePayer: feePayerAddress },
        tableReads,
      });
      if (!simulation.ok) throw new Error(simulation.error);
      expect(Object.keys(simulation.prepared.lookupTables)).toEqual([lookupTable]);
    }
    expect(lookupTableSend).toHaveBeenCalledOnce();
  });

  it("keeps a plan that fits v0 at v0 even when every signer takes v1", async () => {
    lookupTableSend.mockResolvedValue(tableResponse([plan.assetIdentity.depositTokenMint]));
    const tabled = { ...planForOwner(ownerAddress), lookupTables: [lookupTable] };
    const simulation = await simulateAt(tabled, 1);
    if (!simulation.ok) throw new Error(simulation.error);
    expect(simulation.prepared.version).toBe(0);
    expect(lookupTableSend).toHaveBeenCalledOnce();
    expect(simulatedMessage().version).toBe(0);
  });

  it("moves a plan its lookup tables leave oversized to v1, compiled without them", async () => {
    lookupTableSend.mockResolvedValue(tableResponse([plan.assetIdentity.depositTokenMint]));
    const tabled = { ...oversized(), lookupTables: [lookupTable] };
    const simulation = await simulateAt(tabled, 1);
    if (!simulation.ok) throw new Error(simulation.error);
    expect(simulation.prepared).toMatchObject({ version: 1, lookupTables: {} });
    // The tables are read once for the v0 attempt; the blockhash is kept for v1.
    expect(lookupTableSend).toHaveBeenCalledOnce();
    expect(solanaRpc.getRecentBlockhash).toHaveBeenCalledOnce();
    expect(simulateSend).toHaveBeenCalledOnce();
    expect(simulatedMessage().version).toBe(1);
    const unsigned = compileUnsignedVaultTransaction({
      deadline: createVaultDeadline(),
      expectedAssetIdentity: tabled.assetIdentity,
      plan: tabled,
      owner: ownerAddress,
      feePayer: feePayerAddress,
      prepared: simulation.prepared,
    });
    const message = getCompiledTransactionMessageDecoder().decode(
      getTransactionDecoder().decode(unsigned.bytes).messageBytes
    );
    expect(message.version).toBe(1);
    const review = inSandbox(custodyTransactionSummary)({
      ...unsigned,
      walletId: "cwlt_v1",
      providerExecuted: false,
      feeMode: "sponsored",
    });
    expect(review.feePayer).toBe(feePayerAddress);
    expect(review.instructions).toMatchObject([
      { programAddress: SYSTEM_PROGRAM_ADDRESS, dataLength: 1300 },
    ]);
  });

  it("carries the limits its own simulation measured into the compiled v1 message", async () => {
    simulateSend.mockResolvedValueOnce({
      value: { err: null, logs: [], unitsConsumed: 50_000n, loadedAccountsDataSize: 200_000 },
    });
    const simulation = await simulateAt(oversized(), 1);
    if (!simulation.ok) throw new Error(simulation.error);
    expect(simulation.prepared.computeBudget).toEqual({
      computeUnitLimit: 61_000,
      loadedAccountsDataSizeLimit: 256_384,
    });
    // One simulation measures and checks the program; no second round trip.
    expect(simulateSend).toHaveBeenCalledOnce();
  });

  it("fits a plan over the v0 limit into one v1 transaction", async () => {
    const large = oversized();
    await expect(simulateAt(large, 0)).rejects.toBeInstanceOf(VaultTransactionTooLargeError);
    await expect(simulateAt(large, 1)).resolves.toMatchObject({
      ok: true,
      prepared: { version: 1 },
    });
  });

  it("stays v0, with its lookup tables, unless every signer takes v1", async () => {
    lookupTableSend.mockResolvedValue(tableResponse([plan.assetIdentity.depositTokenMint]));
    const tabled = { ...planForOwner(ownerAddress), lookupTables: [lookupTable] };
    const simulation = await simulateAt(tabled, 0);
    if (!simulation.ok) throw new Error(simulation.error);
    expect(simulation.prepared.version).toBe(0);
    expect(lookupTableSend).toHaveBeenCalledOnce();
    expect(simulatedMessage().version).toBe(0);
  });
});

describe("strategy execution preparation", () => {
  it("reuses the swap probe's blockhash even when no lookup tables were needed", async () => {
    const input = {
      deadline: createVaultDeadline(),
      expectedAssetIdentity: plan.assetIdentity,
      plan: planForOwner(ownerAddress),
      owner: ownerAddress,
      fee: depositFee("caller-provided", feePayerAddress),
    };
    const probe = await simulateVaultPlan(input);
    if (!probe.ok) throw new Error(probe.error);
    const { lookupTables, blockhash, lastValidBlockHeight, version } = probe.prepared;
    const final = await simulateVaultPlan({
      ...input,
      swapProbe: { lookupTables, blockhash, lastValidBlockHeight, version },
    });
    expect(final).toMatchObject({ ok: true, prepared: { blockhash, lastValidBlockHeight } });
    expect(lookupTableSend).not.toHaveBeenCalled();
    expect(solanaRpc.getRecentBlockhash).toHaveBeenCalledOnce();
    expect(simulateSend).toHaveBeenCalledTimes(2);
  });

  it("reuses simulation preparation for the exact unsigned message without another RPC read", async () => {
    const simulation = await simulateVaultPlan({
      deadline: createVaultDeadline(),
      expectedAssetIdentity: plan.assetIdentity,
      plan,
      owner: ownerAddress,
      fee: { kind: "wallet-pays" },
    });
    if (!simulation.ok) throw new Error("expected simulation to succeed");
    compileUnsignedVaultTransaction({
      deadline: createVaultDeadline(),
      expectedAssetIdentity: plan.assetIdentity,
      plan,
      owner: ownerAddress,
      prepared: simulation.prepared,
    });
    expect(factory.createClusterRpc).toHaveBeenCalledTimes(1);
    expect(solanaRpc.getRecentBlockhash).toHaveBeenCalledTimes(1);
  });
});

describe("vault preparation reads that fail", () => {
  const simulate = () =>
    simulateVaultPlan({
      deadline: createVaultDeadline(5_000),
      expectedAssetIdentity: plan.assetIdentity,
      plan: { ...plan, lookupTables: ["11111111111111111111111111111113"] },
      owner: ownerAddress,
      fee: { kind: "wallet-pays" },
    });

  beforeEach(() => {
    vi.useFakeTimers();
    lookupTableSend.mockResolvedValue(tableResponse([plan.assetIdentity.depositTokenMint]));
  });

  describe.each([
    { read: "lookup tables", send: () => lookupTableSend },
    { read: "blockhash", send: () => vi.mocked(solanaRpc.getRecentBlockhash) },
    { read: "simulation", send: () => simulateSend },
  ])("$read", ({ send }) => {
    it.each([
      {
        failure: "a dropped connection",
        cause: fetchFailedError(),
        answer: { code: "RPC_UNAVAILABLE", statusCode: 503, reason: "upstream_unavailable" },
      },
      {
        failure: "a page that isn't JSON",
        cause: new SyntaxError("Unexpected token '<'"),
        answer: { code: "SOLANA_RPC_ERROR", statusCode: 502 },
      },
    ])("answers $failure as RPC's failure, not SDP's", async ({ cause, answer }) => {
      send().mockRejectedValue(cause);

      const rejection = expect(simulate()).rejects.toMatchObject({ ...answer, cause });
      await Promise.all([rejection, vi.runAllTimersAsync()]);
    });
  });

  it("answers a read that outlives the workflow's deadline as unavailable RPC", async () => {
    simulateSend.mockReturnValue(new Promise(() => undefined));

    const rejection = expect(simulate()).rejects.toMatchObject({
      code: "RPC_UNAVAILABLE",
      reason: "upstream_unavailable",
      cluster: "devnet",
      message: "Simulating the vault transaction timed out after 5000ms",
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await rejection;
  });
});

describe("vault execution deadline", () => {
  it("bounds blockhash work with the stage-labelled deadline", async () => {
    vi.useFakeTimers();
    vi.mocked(solanaRpc.getRecentBlockhash).mockReturnValue(new Promise(() => undefined));
    const result = simulateVaultPlan({
      deadline: createVaultDeadline(25),
      expectedAssetIdentity: plan.assetIdentity,
      plan,
      owner: ownerAddress,
      fee: { kind: "wallet-pays" },
    });
    const rejection = expect(result).rejects.toThrow(
      "Fetching the vault simulation blockhash timed out after 25ms"
    );

    await vi.advanceTimersByTimeAsync(25);
    await rejection;
  });

  it("bounds broadcast with the same stage-labelled deadline", async () => {
    vi.useFakeTimers();
    vi.mocked(solanaRpc.sendTransaction).mockReturnValue(new Promise(() => undefined));
    const result = broadcastVaultTransaction({
      deadline: createVaultDeadline(25),
      bytes: new Uint8Array([1, 2, 3]),
    });
    const rejection = expect(result).rejects.toThrow(
      "Broadcasting the vault transaction timed out after 25ms"
    );

    await vi.advanceTimersByTimeAsync(25);
    await rejection;
  });
});
