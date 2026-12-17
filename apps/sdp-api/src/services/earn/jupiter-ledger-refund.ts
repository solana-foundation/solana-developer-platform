import { createHash, randomInt } from "node:crypto";

import type { EarnSwapLeg, EarnVaultInstruction } from "@sdp/earn/types";
import { createClusterRpc } from "@sdp/rpc/factory";
import { formatDecimalAmount, MAX_TOKEN_BASE_UNITS } from "@sdp/solana/amount";
import { EARN_DEPOSIT_SWAP_REFUSAL } from "@sdp/types/earn-deposit-eligibility";
import {
  JUPITER_AGGREGATOR_PROGRAM_ID as JUPITER,
  JUPITER_SWAP_SPONSORED_VENUES,
} from "@sdp/types/jupiter-swap-programs";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import {
  AccountRole,
  type Address,
  address,
  fetchEncodedAccount,
  getU64Encoder,
} from "@solana/kit";
import { getTokenDecoder, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { badRequest } from "@/lib/errors";
import type { Env } from "@/types/env";
import {
  COMPACT_SWAP_ROUTE,
  fetchJupiterSwapLeg,
  type JupiterSwapRequest,
  parseSwapInputAtoms,
} from "./jupiter-swap.service";
import type { VaultDeadline } from "./vault-deadline";

const USDC = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const USDT = WELL_KNOWN_TOKENS.USDT.mints["mainnet-beta"].address;
// biome-ignore lint/security/noSecrets: Public Lighthouse program address.
export const LIGHTHOUSE = "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95";
// biome-ignore lint/security/noSecrets: USDC/USDT Whirlpool.
const POOL = "4fuUiYxTQ6QCrdSq9ouBYcTM7bqSwYTSyLueGZLTy4T4";
// biome-ignore lint/security/noSecrets: Whirlpool USDC vault.
const VAULT_A = "4oY1eVHJrt7ywuFoQnAZwto4qcQip1QhYMAhD11PU4QL";
// biome-ignore lint/security/noSecrets: Whirlpool USDT vault.
const VAULT_B = "4dSG9tKHZR4CAictyEnH9XuGZyKapodWXq5xyg7uFwE9";
// biome-ignore lint/security/noSecrets: Whirlpool oracle.
const ORACLE = "3NxDBWt55DZnEwwQ2bhQ3xWG8Jd18TdUXAG4Zdr7jDai";
// Jupiter's public ledger pool, sampled the same way as its CPI client.
// https://github.com/jup-ag/jupiter-cpi/blob/12bc5f67b94a2c3edc74d6e721a19442124a0bad/src/lib.rs#L36-L46
const LEDGERS: readonly Address[] = [
  // biome-ignore lint/security/noSecrets: Shared Jupiter ledger address.
  address("HtncvpUBGhSrs48KtC58ntJcTDw53sn78Lpq71zVwiez"),
  // biome-ignore lint/security/noSecrets: Shared Jupiter ledger address.
  address("HxTk98CmBcxmtkrBWqRszYxrnDpqAsbitQBc2QjVBG3j"),
  // biome-ignore lint/security/noSecrets: Shared Jupiter ledger address.
  address("CnUPHtfUVw3D2s4FB8H6QBuLwoes8YxauVgDtFybm7rz"),
  // biome-ignore lint/security/noSecrets: Shared Jupiter ledger address.
  address("FhLPkpFmszHtSyyayj7KsXNZeBTqfQbUPmvgWAyJHBXh"),
];

// A zero-input Whirlpool swap fails and one USDC atom can buy zero USDT.
const RESERVE = 2n;

// Jupiter v6 IDL, routeWithTokenLedger and setTokenLedger (lines 86 and 482)
// https://github.com/jup-ag/jupiter-cpi/blob/12bc5f67b94a2c3edc74d6e721a19442124a0bad/idl.json#L86
// Both variants must describe the same single Whirlpool A-to-B step. V2
// represents 100% as a u16 in bps. The ledger variant uses a u8 percentage.
const ONE_WHIRLPOOL_A_TO_B = [1, 0, 0, 0, 17, 1];
const V2_ROUTE = Buffer.from([...ONE_WHIRLPOOL_A_TO_B, 0x10, 0x27, 0, 1]);
const LEDGER_ROUTE = Buffer.from([...ONE_WHIRLPOOL_A_TO_B, 100, 0, 1]);

const u64 = (amount: bigint) => Buffer.from(getU64Encoder().encode(amount));
const discriminator = (name: string) =>
  createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
const read = (key: string) => ({ address: key, role: AccountRole.READONLY });
const write = (key: string) => ({ address: key, role: AccountRole.WRITABLE });

export interface DepositSwapLeg extends EarnSwapLeg {
  refund?: { depositAmount: string; instructions: EarnVaultInstruction[] };
}

function noRoute(): never {
  throw badRequest(
    "No atomic USDT refund route is available. Fund the deposit with USDC or request a fresh quote.",
    { reason: EARN_DEPOSIT_SWAP_REFUSAL.noAtomicRoute, depositTokenMint: USDC }
  );
}

// The normal swap validator already binds the owner, wallet ATAs, mints, fee
// payer, amount and slippage. Only this exact route can be re-encoded safely.
function refundRoute(leg: EarnSwapLeg) {
  const ix = leg.instructions.at(-1);
  if (!ix || ix.programAddress !== JUPITER || ix.accounts.length !== 22) noRoute();
  const data = Buffer.from(ix.data, "base64");
  // One Whirlpool step (17), all 10,000 bps from token index 0 to 1.
  if (!data.subarray(0, 8).equals(discriminator("route_v2")) || !data.subarray(30).equals(V2_ROUTE))
    noRoute();
  const a = ix.accounts;
  const usdc = a[1].address;
  const usdt = a[2].address;
  const fixed = [
    read(JUPITER_SWAP_SPONSORED_VENUES.Whirlpool),
    read(TOKEN_PROGRAM_ADDRESS),
    read(a[0].address),
    write(POOL),
    write(usdc),
    write(VAULT_A),
    write(usdt),
    write(VAULT_B),
  ];
  if (
    !fixed.every(
      ({ address, role }, i) => a[i + 10].address === address && a[i + 10].role === role
    ) ||
    a[21].address !== ORACLE ||
    a[21].role !== AccountRole.READONLY ||
    a.slice(18, 21).some((key) => key.role !== AccountRole.WRITABLE)
  )
    noRoute();
  return { ix, usdc };
}

// Lighthouse AssertTokenAccount / Amount. The opening and closing checks
// protect pre-existing USDC, including a balance change after preparation.
function checkBalance(
  usdc: string,
  amount: bigint,
  comparison: "equal" | "atMost"
): EarnVaultInstruction {
  return {
    programAddress: LIGHTHOUSE,
    accounts: [read(usdc)],
    data: Buffer.concat([
      Buffer.from([9, 4, 2]),
      u64(amount),
      Buffer.of(comparison === "equal" ? 0 : 5),
    ]).toString("base64"),
  };
}

async function openingBalance(deadline: VaultDeadline, owner: string, usdc: string) {
  const account = await deadline.run("Reading the USDC refund balance", () =>
    fetchEncodedAccount(createClusterRpc(), address(usdc))
  );
  if (!account.exists) return 0n;
  if (account.programAddress !== TOKEN_PROGRAM_ADDRESS) noRoute();
  const token = getTokenDecoder().decode(account.data);
  if (token.mint !== USDC || token.owner !== owner) noRoute();
  return token.amount;
}

// Scope the reverse route and balance read to one preparation. A compact
// retry replaces the funding quote, leaving the refund pair and cap unchanged.
export function createDepositSwapBuilder(
  env: Env,
  deadline: VaultDeadline,
  request: JupiterSwapRequest,
  mode: "prepare" | "size"
): (compact: boolean) => Promise<DepositSwapLeg> {
  if (request.inputMint !== USDT || request.outputMint !== USDC) {
    return (compact) =>
      fetchJupiterSwapLeg(env, deadline, compact ? { ...request, ...COMPACT_SWAP_ROUTE } : request);
  }
  const loadRefund = async () => {
    // For 1,000 USDT at 2 bps, bound the refund to 0.20 USDC plus the
    // reserve and one USDC atom for vault rounding. Reject larger windfalls.
    const input = parseSwapInputAtoms(request.amount, 6);
    const cap = (input * BigInt(request.slippageBps) + 9999n) / 10000n + RESERVE + 1n;
    const probe = await fetchJupiterSwapLeg(env, deadline, {
      ...request,
      directWhirlpool: true,
      inputMint: USDC,
      outputMint: USDT,
      amount: formatDecimalAmount(cap, 6),
    });
    const { ix: reverse, usdc } = refundRoute(probe);
    const opening = mode === "size" ? 0n : await openingBalance(deadline, request.owner, usdc);
    if (opening + cap > MAX_TOKEN_BASE_UNITS) noRoute();
    return { reverse, usdc, opening, cap, tables: probe.lookupTableAddresses };
  };
  let refundRoutePromise: ReturnType<typeof loadRefund> | undefined;
  return async (compact) => {
    refundRoutePromise ??= loadRefund();
    const [funding, { reverse, usdc, opening, cap, tables }] = await Promise.all([
      fetchJupiterSwapLeg(env, deadline, compact ? { ...request, directWhirlpool: true } : request),
      refundRoutePromise,
    ]);
    const ix = funding.instructions.at(-1);
    if (!ix || ix.programAddress !== JUPITER) noRoute();
    const floor = parseSwapInputAtoms(funding.minOutAmount, 6);
    if (floor <= RESERVE) noRoute();
    const ledger = LEDGERS[randomInt(LEDGERS.length)];
    const snapshot = {
      programAddress: JUPITER,
      accounts: [write(ledger), read(usdc)],
      data: discriminator("set_token_ledger").toString("base64"),
    };
    // Jupiter v6 route_with_token_ledger takes no in_amount. It uses the
    // balance delta since snapshot, a percentage (not bps), and its own header.
    // Only copy the venue accounts. One USDT atom prevents a zero-output swap;
    // the preceding Lighthouse assertion bounds the USDC exposed to this trade.
    const a = reverse.accounts;
    const refund: EarnVaultInstruction = {
      programAddress: JUPITER,
      accounts: [
        read(TOKEN_PROGRAM_ADDRESS),
        a[0],
        a[1],
        a[2],
        read(JUPITER),
        read(USDT),
        read(JUPITER),
        read(ledger),
        a[8],
        a[9],
        ...a.slice(10),
      ],
      data: Buffer.concat([
        discriminator("route_with_token_ledger"),
        LEDGER_ROUTE,
        u64(1n),
        Buffer.alloc(3), // slippageBps (u16) and platformFeeBps (u8)
      ]).toString("base64"),
    };
    return {
      ...funding,
      lookupTableAddresses: [...new Set([...funding.lookupTableAddresses, ...tables])],
      instructions: [
        ...funding.instructions.slice(0, -1),
        checkBalance(usdc, opening, "equal"),
        snapshot,
        ix,
      ],
      refund: {
        depositAmount: formatDecimalAmount(floor - RESERVE, 6),
        instructions: [
          checkBalance(usdc, opening + cap, "atMost"),
          refund,
          checkBalance(usdc, opening, "equal"),
        ],
      },
    };
  };
}
