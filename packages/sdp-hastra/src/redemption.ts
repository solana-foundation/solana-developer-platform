import type {
  EarnVaultInstruction,
  EarnVaultParRedemptionLifecycleEvent,
  EarnVaultParRedemptionLifecycleInput,
  EarnVaultParRedemptionQuoteInput,
} from "@sdp/earn/types";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "@sdp/rpc/transaction-version";
import { type Address, address } from "@solana/kit";
import { z } from "zod";
import type { HastraClusterConfig } from "./addresses";
import {
  addressBytes,
  legacyTicketAddress,
  pda,
  publicKey,
  redemptionRequestAddress,
} from "./addresses";
import { canonicalAmount, formatAtoms } from "./amounts";
import { assertDiscriminator, discriminator, pubkeyAt, readU64 } from "./codec";
import {
  HASTRA_REQUEST_REUSE_COOLDOWN_BLOCKS,
  MAX_SIGNATURE_HISTORY_PAGES,
  RECENT_BLOCK_SLOT_SPAN,
  REDEMPTION_REQUEST_ACCOUNT_BYTES,
  SIGNATURE_HISTORY_PAGE_SIZE,
  SYSTEM_PROGRAM_ID,
  TOKEN_DECIMALS,
} from "./constants";
import { SdpHastraError } from "./errors";
import { prefundOwnerRentInstruction } from "./instructions";
import type { RpcAccount, RpcSignatureHistoryEntry, RpcTransactionLifecycle } from "./rpc";
import { getAccount, nonNegativeSafeInteger, rentExemptMinimum, rpcRequest } from "./rpc";
import { assertOwned } from "./state";
import type { HastraRuntime } from "./types";

/** `account` is the live read of `await legacyTicketAddress(owner)`. */
export async function decodeLegacyTicket(
  account: RpcAccount | null,
  config: HastraClusterConfig,
  owner: Address
): Promise<Address | null> {
  const ticket = await legacyTicketAddress(config.deployment, owner);
  if (!account) return null;
  assertOwned(account, config.deployment.vaultStakeProgramAddress, "Hastra legacy ticket");
  assertDiscriminator(account.data, "account", "UnbondingTicket");
  if (account.data.length < 64 || pubkeyAt(account.data, 8, "legacy ticket") !== owner) {
    throw new SdpHastraError(
      "PROGRAM_MISMATCH",
      "Hastra's legacy unbonding ticket is truncated or belongs to another owner."
    );
  }
  return ticket;
}

/**
 * `RedemptionRequest` is derived from only the owner, so a still-valid cancel
 * or same-amount operator completion from the prior cycle would also name the
 * recreated account. The program cannot distinguish cycles. Refuse reuse while
 * the last close sits in the most recent `HASTRA_REQUEST_REUSE_COOLDOWN_BLOCKS`
 * + 1 produced blocks (current included): until then a transaction signed
 * against that cycle can still land. Counting produced blocks rather than slots
 * or wall time stays exact across skipped slots and a halt.
 *
 * Only that window's history can decide this, so the scan stops at its oldest
 * slot. The caller has already proven no request open at finalized state, so
 * any older cycle has closed, and a close inside the window is seen before the
 * scan reaches its creation.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: the recent-block window and authenticated paged history form one fail-closed proof.
async function assertRedemptionRequestReuseSafe(
  runtime: HastraRuntime,
  config: HastraClusterConfig,
  requestAddress: string
): Promise<void> {
  // Read only once history exists: a wallet's first request needs no window.
  let boundary: number | undefined;
  let before: string | undefined;
  for (let page = 0; page < MAX_SIGNATURE_HISTORY_PAGES; page += 1) {
    const options: { commitment: "finalized"; limit: number; before?: string } = {
      commitment: "finalized",
      limit: SIGNATURE_HISTORY_PAGE_SIZE,
    };
    if (before) options.before = before;
    const history = await rpcRequest<RpcSignatureHistoryEntry[]>(
      runtime,
      "getSignaturesForAddress",
      [requestAddress, options],
      "REQUEST_UNREADABLE",
      "checking Hastra request-address history"
    );
    if (!Array.isArray(history)) {
      throw new SdpHastraError(
        "REQUEST_UNREADABLE",
        "The Solana RPC returned malformed Hastra request-address history."
      );
    }

    for (const entry of history) {
      if (
        !entry ||
        typeof entry !== "object" ||
        !Object.hasOwn(entry, "err") ||
        !nonNegativeSafeInteger(entry.slot)
      ) {
        throw new SdpHastraError(
          "REQUEST_UNREADABLE",
          "The Solana RPC returned malformed Hastra request history."
        );
      }
      boundary ??= await recentBlockWindowStart(runtime);
      // Newest first: everything from here on is older than the window.
      if (entry.slot < boundary) return;
      if (entry.err !== null) continue;
      if (typeof entry.signature !== "string" || entry.signature.length === 0) {
        throw new SdpHastraError(
          "REQUEST_UNREADABLE",
          "The Solana RPC returned malformed successful Hastra request history."
        );
      }
      const transaction = await rpcRequest<RpcTransactionLifecycle | null>(
        runtime,
        "getTransaction",
        [
          entry.signature,
          {
            commitment: "finalized",
            encoding: "json",
            maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
          },
        ],
        "REQUEST_UNREADABLE",
        "authenticating recent Hastra request history"
      );
      if (
        !transaction?.meta ||
        transaction.meta.err !== null ||
        !Array.isArray(transaction.meta.logMessages)
      ) {
        // A successful finalized signature can only be classified as unrelated
        // after its complete logs are available; skipping it could hide a close
        // inside the window.
        throw new SdpHastraError(
          "REQUEST_UNREADABLE",
          "The Solana RPC could not authenticate a successful Hastra request-history transaction."
        );
      }
      const events = await parseParLifecycleEvents(config, {
        providerReference: config.deployment.primeMint,
        requestAddress,
        logs: transaction.meta.logMessages,
        // Only event authenticity matters here; the block window, not wall
        // time, enforces expiry.
        blockTime: "0",
        shareDecimals: TOKEN_DECIMALS,
        assetDecimals: TOKEN_DECIMALS,
      });
      if (
        events.some(
          (event) => event.kind === "redemptionCancelled" || event.kind === "redemptionFulfilled"
        )
      ) {
        throw new SdpHastraError(
          "REDEMPTION_REFUSED",
          "This wallet's prior Hastra request closed too recently. Wait for its signed " +
            "transactions to expire before opening another request."
        );
      }
      if (events.some((event) => event.kind === "redemptionRequested")) {
        // A creation inside the window with no newer close, while finalized
        // state shows no request: state and history disagree.
        throw new SdpHastraError(
          "REQUEST_UNREADABLE",
          "The Solana RPC could not prove how the prior Hastra request closed."
        );
      }
    }
    if (history.length < SIGNATURE_HISTORY_PAGE_SIZE) return;
    const last = history.at(-1);
    if (typeof last?.signature !== "string" || last.signature.length === 0) {
      throw new SdpHastraError(
        "REQUEST_UNREADABLE",
        "The Solana RPC returned an unpageable Hastra request history."
      );
    }
    before = last.signature;
  }
  throw new SdpHastraError(
    "REQUEST_UNREADABLE",
    "Hastra request history inside the recent-block window is too large to prove safe reuse."
  );
}

/**
 * The oldest slot among the most recent `HASTRA_REQUEST_REUSE_COOLDOWN_BLOCKS`
 * + 1 finalized produced blocks, current included: the inclusive lower bound
 * of the reuse window. Two requests, made only when the address has history.
 */
async function recentBlockWindowStart(runtime: HastraRuntime): Promise<number> {
  const tip = slotSchema.safeParse(
    await rpcRequest<unknown>(
      runtime,
      "getSlot",
      [{ commitment: "finalized" }],
      "REQUEST_UNREADABLE",
      "reading the finalized Solana slot"
    )
  );
  if (!tip.success) {
    throw new SdpHastraError("REQUEST_UNREADABLE", "The Solana RPC returned a malformed slot.");
  }
  const window = HASTRA_REQUEST_REUSE_COOLDOWN_BLOCKS + 1;
  const blocks = recentBlocksSchema(tip.data, window).safeParse(
    await rpcRequest<unknown>(
      runtime,
      "getBlocks",
      [Math.max(0, tip.data - RECENT_BLOCK_SLOT_SPAN), tip.data, { commitment: "finalized" }],
      "REQUEST_UNREADABLE",
      "listing recent finalized Solana blocks"
    )
  );
  if (!blocks.success) {
    throw new SdpHastraError(
      "REQUEST_UNREADABLE",
      "The Solana RPC could not list the recent finalized blocks the reuse window needs."
    );
  }
  const start = blocks.data[blocks.data.length - window];
  if (start === undefined) {
    throw new SdpHastraError("REQUEST_UNREADABLE", "The recent-block window is empty.");
  }
  return start;
}

const slotSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** `getBlocks` up to `tip`: strictly ascending slots, ending at `tip`, at least `window` of them. */
const recentBlocksSchema = (tip: number, window: number) =>
  z
    .array(slotSchema)
    .min(window)
    .refine((slots) => slots.every((slot, index) => index === 0 || slot > (slots[index - 1] ?? -1)))
    .refine((slots) => slots.at(-1) === tip);

type ParRedemptionSource =
  | { kind: "shares"; shares: { text: string; atoms: bigint } }
  | { kind: "intermediate"; amount: { text: string; atoms: bigint } };

export function parRedemptionSource(input: EarnVaultParRedemptionQuoteInput): ParRedemptionSource {
  if (input.shares !== undefined && input.intermediateAmount === undefined) {
    return { kind: "shares", shares: canonicalAmount(input.shares, "Share amount") };
  }
  if (input.intermediateAmount !== undefined && input.shares === undefined) {
    return {
      kind: "intermediate",
      amount: canonicalAmount(input.intermediateAmount, "wYLDS amount"),
    };
  }
  throw new SdpHastraError(
    "INVALID_AMOUNT",
    "A Hastra par request redeems either PRIME shares or held wYLDS, exactly one of the two."
  );
}

/**
 * The live request account, or `null` when no request is open. Anyone can send
 * lamports to the owner-derived PDA, which leaves a system-owned account with
 * no data. Only vault-mint can allocate or assign the PDA, and
 * `request_redeem`'s Anchor `init` tops such an account up and creates the
 * request over it, so it is not a request.
 */
export function openRequestAccount(account: RpcAccount | null): RpcAccount | null {
  if (account?.owner === SYSTEM_PROGRAM_ID && account.data.length === 0) return null;
  return account;
}

/**
 * The request half both par sources share, so neither can skip it: one open
 * request per owner, the reuse cooldown for its nonce-less PDA, and the
 * sponsor's prefund of the rent `request_redeem` charges the owner.
 */
export async function admitParRequest(args: {
  runtime: HastraRuntime;
  config: HastraClusterConfig;
  owner: Address;
  sponsor: Address | undefined;
}): Promise<{ request: Address; prefund: EarnVaultInstruction | undefined }> {
  const request = await redemptionRequestAddress(args.config.deployment, args.owner);
  // One finalized read decides both questions: no request is open, and the
  // reuse proof below may start from finalized history. Alpenglow finalizes
  // in about one slot, so a confirmed read would buy nothing.
  const current = await getAccount(args.runtime, request, "REQUEST_UNREADABLE", "finalized");
  if (openRequestAccount(current) !== null) {
    throw new SdpHastraError(
      "REDEMPTION_REFUSED",
      "This wallet already has an open Hastra redemption request; complete or cancel it first."
    );
  }
  await assertRedemptionRequestReuseSafe(args.runtime, args.config, request);
  // The reuse check above proves no request open at build time, so a
  // sponsor's prefund is one account's rent and the program's create consumes
  // it at execution. Lamports someone already sent to the PDA lower what the
  // create takes, and the owner keeps that difference. A PDA created in between leaves the owner the
  // prefund as dust, the same bounded residual the Veda allowed-user prefund
  // accepts.
  if (!args.sponsor) return { request, prefund: undefined };
  const requestRentLamports = await rentExemptMinimum(
    args.runtime,
    REDEMPTION_REQUEST_ACCOUNT_BYTES,
    "redemption-request"
  );
  return {
    request,
    prefund: prefundOwnerRentInstruction(args.sponsor, args.owner, BigInt(requestRentLamports)),
  };
}

interface RedemptionRequestState {
  owner: string;
  amount: bigint;
  mint: string;
  bump: number;
}

export async function decodeRedemptionRequest(
  account: RpcAccount,
  config: HastraClusterConfig,
  requestAddress: string
): Promise<RedemptionRequestState> {
  assertOwned(account, config.deployment.vaultMintProgramAddress, "Hastra redemption request");
  assertDiscriminator(account.data, "account", "RedemptionRequest");
  if (account.data.length < REDEMPTION_REQUEST_ACCOUNT_BYTES) {
    throw new SdpHastraError("REQUEST_UNREADABLE", "Hastra's redemption request is truncated.");
  }
  const request = {
    owner: pubkeyAt(account.data, 8, "redemption request"),
    amount: readU64(account.data, 40, "redemption request"),
    mint: pubkeyAt(account.data, 48, "redemption request"),
    bump: account.data[80] ?? -1,
  };
  const derived = await redemptionRequestAddress(config.deployment, address(request.owner));
  if (
    derived !== requestAddress ||
    request.mint !== config.deployment.wYldsMint ||
    request.bump !==
      (
        await pda(
          address(config.deployment.vaultMintProgramAddress),
          "redemption_request",
          addressBytes(address(request.owner))
        )
      )[1] ||
    request.amount === 0n
  ) {
    throw new SdpHastraError(
      "REQUEST_UNREADABLE",
      "Hastra's redemption request does not match its deterministic owner, mint, or amount."
    );
  }
  return request;
}

function programEventLogs(
  logs: readonly string[] | null,
  expectedProgram: string
): readonly Buffer[] {
  if (!logs) return [];
  const stack: string[] = [];
  const data: Buffer[] = [];
  for (const log of logs) {
    const invocation = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[(\d+)\]$/.exec(log);
    if (invocation) {
      const depth = Number(invocation[2]);
      if (!Number.isSafeInteger(depth) || depth < 1 || depth > stack.length + 1) {
        stack.length = 0;
        continue;
      }
      stack.length = depth - 1;
      stack.push(invocation[1] ?? "");
      continue;
    }
    const completion = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) (?:success|failed:.*)$/.exec(log);
    if (completion) {
      if (stack.at(-1) === completion[1]) stack.pop();
      else stack.length = 0;
      continue;
    }
    if (stack.at(-1) === expectedProgram && log.startsWith("Program data: ")) {
      try {
        data.push(Buffer.from(log.slice("Program data: ".length), "base64"));
      } catch {
        // A malformed provider log is not an event.
      }
    }
  }
  return data;
}

const REQUESTED_EVENT_DISCRIMINATOR = discriminator("event", "RedemptionRequested");
const CANCELLED_EVENT_DISCRIMINATOR = discriminator("event", "RedemptionCancelled");
const FULFILLED_EVENT_DISCRIMINATOR = discriminator("event", "RedeemCompleted");

export async function parseParLifecycleEvents(
  config: HastraClusterConfig,
  input: EarnVaultParRedemptionLifecycleInput
): Promise<readonly EarnVaultParRedemptionLifecycleEvent[]> {
  if (input.shareDecimals !== TOKEN_DECIMALS || input.assetDecimals !== TOKEN_DECIMALS) {
    throw new SdpHastraError(
      "REQUEST_UNREADABLE",
      "Hastra lifecycle events were requested with a mint scale other than six decimals."
    );
  }
  const requestedAddress = publicKey("requestAddress", input.requestAddress, "REQUEST_UNREADABLE");
  type ParsedLifecycleEvent =
    | {
        kind: "redemptionRequested" | "redemptionCancelled";
        requestAddress: string;
        owner: string;
        intermediateMint: string;
        intermediateAmount: string;
      }
    | {
        kind: "redemptionFulfilled";
        requestAddress: string;
        owner: string;
        intermediateMint: string;
        intermediateAmount: string;
        assetsPaid: string;
      };
  const decoded: ParsedLifecycleEvent[] = [];
  for (const data of programEventLogs(input.logs, config.deployment.vaultMintProgramAddress)) {
    if (data.length < 8) continue;
    const eventDiscriminator = data.subarray(0, 8);
    let kind: "redemptionRequested" | "redemptionCancelled" | "redemptionFulfilled" | null = null;
    const ownerOffset = 8;
    let amountOffset = 40;
    let mintOffset = 48;
    let vaultOffset = 80;
    if (eventDiscriminator.equals(REQUESTED_EVENT_DISCRIMINATOR)) {
      kind = "redemptionRequested";
      // RedemptionRequested names vault_token_mint before mint; the cancel
      // and completion events name mint before vault.
      mintOffset = 80;
      vaultOffset = 48;
    } else if (eventDiscriminator.equals(CANCELLED_EVENT_DISCRIMINATOR)) {
      kind = "redemptionCancelled";
    } else if (eventDiscriminator.equals(FULFILLED_EVENT_DISCRIMINATOR)) {
      kind = "redemptionFulfilled";
      amountOffset = 72; // user + admin precede amount
      mintOffset = 80;
      vaultOffset = 112;
    }
    if (!kind || data.length < vaultOffset + 32) continue;
    const owner = pubkeyAt(data, ownerOffset, `${kind} event`);
    const requestAddress = await redemptionRequestAddress(config.deployment, address(owner));
    if (requestAddress !== requestedAddress) continue;
    const amount = readU64(data, amountOffset, `${kind} event`);
    const mint = pubkeyAt(data, mintOffset, `${kind} event`);
    const vault = pubkeyAt(data, vaultOffset, `${kind} event`);
    if (mint !== config.deployment.wYldsMint || vault !== config.depositMint || amount === 0n) {
      throw new SdpHastraError(
        "REQUEST_UNREADABLE",
        `Hastra's ${kind} event names an unexpected mint or amount.`
      );
    }
    const base = {
      requestAddress,
      owner,
      intermediateMint: mint,
      intermediateAmount: formatAtoms(amount),
    };
    if (kind === "redemptionFulfilled") {
      decoded.push({ kind, ...base, assetsPaid: formatAtoms(amount) });
    } else {
      decoded.push({ kind, ...base });
    }
  }
  if (decoded.length === 0) return [];
  if (input.blockTime === null || !/^\d+$/.test(input.blockTime)) {
    throw new SdpHastraError(
      "REQUEST_UNREADABLE",
      "A finalized Hastra lifecycle event has no trustworthy block time."
    );
  }
  const occurredAt = input.blockTime;
  return decoded.map((event): EarnVaultParRedemptionLifecycleEvent => ({ ...event, occurredAt }));
}
