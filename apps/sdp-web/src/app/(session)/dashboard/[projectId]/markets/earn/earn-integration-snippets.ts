import type { EarnStrategy } from "@sdp/types/earn";
import { EARN_WITHDRAWAL_EXIT_ROUTE_IDS } from "@sdp/types/earn-withdrawal-routes";
import { DEFAULT_SDP_API_URL } from "@sdp/types/site";

/** The same server-side strategy and operation contract serves both Earn products. */
export interface EarnIntegrationSections {
  client: string;
  deposit: string;
  portfolio: string;
  withdraw: string;
  asyncWithdraw: string;
}

/** Strategy identity is the only integration-specific value embedded in the sample. */
export type EarnIntegrationStrategy = Pick<
  EarnStrategy,
  "id" | "depositSlippage" | "withdrawalSlippage"
>;

/** Copyable code keeps credentials server-side and leaves signing with the owner. */
export function buildEarnIntegrationSections(
  strategy: EarnIntegrationStrategy,
  apiBaseUrl = DEFAULT_SDP_API_URL
): EarnIntegrationSections {
  const client = `const SDP_API_URL = ${JSON.stringify(apiBaseUrl)};
const STRATEGY_ID = ${JSON.stringify(strategy.id)};

// Run this module on your server. The API key never reaches a customer browser.
// Store each idempotency key before sending, and reuse it for uncertain retries.
async function sdp(path: string, init: RequestInit = {}) {
  const apiKey = process.env.SDP_API_KEY;
  if (!apiKey) throw new Error("SDP_API_KEY is required");
  const headers: Record<string, string> = {
    Authorization: \`Bearer \${apiKey}\`,
    Accept: "application/json",
  };
  if (init.body) headers["Content-Type"] = "application/json";
  const response = await fetch(\`\${SDP_API_URL}\${path}\`, {
    ...init,
    headers: { ...headers, ...init.headers },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error?.message ?? \`SDP \${response.status}\`);
  if (!body?.data) throw new Error("Invalid SDP response");
  return body.data;
}

function post(path: string, input: unknown, idempotencyKey: string) {
  return sdp(path, {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey },
    body: JSON.stringify(input),
  });
}

export async function listEarnStrategies() {
  const strategies = [];
  const seen = new Set<string>();
  for (let page = 1; page <= 100; page += 1) {
    const data = await sdp(\`/v1/earn/discovery?page=\${page}&pageSize=100\`);
    for (const strategy of data.strategies) {
      if (!seen.has(strategy.id)) { seen.add(strategy.id); strategies.push(strategy); }
    }
    if (strategies.length >= data.total) return strategies;
    if (data.strategies.length < 100) throw new Error("Incomplete strategy catalogue");
  }
  throw new Error("Strategy pagination exceeded its safety limit");
}`;

  const deposit = `/** Prepare only. Show returned terms before asking the customer to sign. */
export async function prepareEarnDeposit(input: {
  ownerAddress: string;
  amount: { mint: string; value: string };
  idempotencyKey: string;
  slippageBps?: number;
  feePayer?: string;
}) {
  const { ownerAddress, amount, idempotencyKey, slippageBps, feePayer } = input;
  const body: {
    strategyId: string;
    source: { ownerAddress: string };
    amount: { mint: string; value: string };
    slippageBps?: number;
    feePayer?: string;
  } = { strategyId: STRATEGY_ID, source: { ownerAddress }, amount };
  if (slippageBps !== undefined) body.slippageBps = slippageBps;
  if (feePayer) body.feePayer = feePayer;
  const { operation } = await post("/v1/earn/deposit", body, idempotencyKey);
  return operation;
}

/** Submit only the reviewed action/version, using the exact returned message. */
export async function submitEarnOperation(input: {
  operationId: string;
  actionId: string;
  version: number;
  idempotencyKey: string;
  signedTransaction?: string;
}) {
  const { operationId, idempotencyKey, ...action } = input;
  return (await post(\`/v1/operations/\${encodeURIComponent(operationId)}/submit\`, action, idempotencyKey)).operation;
}

// Customer flow: prepare -> review operation.terms -> sign nextAction.transaction
// in the customer's wallet -> submitEarnOperation with that signed transaction.
// Any compatible Solana wallet can sign; no SDP wallet registration is needed.
// Send its base64-encoded signed transaction as signedTransaction.
// A separate fee payer must co-sign. Never alter the message before submitting.
// Optional: an existing connected wallet uses source: { walletId } instead.
// Submit without signedTransaction; SDP requests signing from its provider.
// Submission returns 202 once durable work is accepted; signing and broadcast run asynchronously.
// A funding swap and deposit share one atomic transaction, or preparation refuses the route.
// Show the Solana network fee and its payer from terms.fees when quoted.
// Show terms.swap.quotedOutput and terms.swap.depositAmount when present.
// If nextAction.type is sign_in_provider, show its instructions and keep polling.`;

  const portfolio = `export async function getEarnOperation(operationId: string) {
  return (await sdp(\`/v1/operations/\${encodeURIComponent(operationId)}\`)).operation;
}

async function collectEarnPages(path: string, collection: "positions" | "operations") {
  const rows = [];
  const seen = new Set<string>();
  let before: string | undefined;
  for (let page = 0; page < 100; page += 1) {
    const query = new URLSearchParams({ limit: "100" });
    if (before) query.set(collection === "operations" ? "cursor" : "before", before);
    const data = await sdp(\`\${path}\${path.includes("?") ? "&" : "?"}\${query}\`);
    rows.push(...data[collection]);
    if (!data.nextCursor) return rows;
    if (seen.has(data.nextCursor)) throw new Error("Pagination did not advance");
    seen.add(data.nextCursor);
    before = data.nextCursor;
  }
  throw new Error("Pagination exceeded its safety limit");
}

export function listEarnPositions(ownerAddress: string) {
  return collectEarnPages(\`/v1/earn/positions?sourceType=address&ownerAddress=\${encodeURIComponent(ownerAddress)}&discover=true\`, "positions");
}

export function listEarnActivity(ownerAddress: string) {
  return collectEarnPages(\`/v1/operations?ownerAddress=\${encodeURIComponent(ownerAddress)}\`, "operations");
}

// discover=true includes verified holdings in integrated strategies for this explicit owner.
// Check coverage and discovery.unavailableStrategyCount; this is not every protocol on Solana.
// Discovered acquisition dates and unknown cost basis are never inferred.
// Absent shares/value mean unavailable, never zero. Values retain token units.
// Poll active operations through signing, chain confirmation and provider settlement.
// Only completed means the expected shares or payout were actually delivered.`;

  const withdraw = `/** The position binds its owner, strategy and underlying provider vault. */
export async function prepareEarnWithdrawal(input: {
  positionId: string;
  amount: { kind: "all" } | { kind: "shares"; value: string }
    | { kind: "token" | "intermediate"; mint: string; value: string };
  idempotencyKey: string;
  slippageBps?: number;
  feePayer?: string;
  /** Optional: an exit from terms.options to take instead of SDP's pick. */
  route?: ${EARN_WITHDRAWAL_EXIT_ROUTE_IDS.map((id) => JSON.stringify(id)).join(" | ")};
}) {
  const { idempotencyKey, ...intent } = input;
  return (await post("/v1/earn/withdraw", intent, idempotencyKey)).operation;
}

// SDP prepares the best open route itself, instant first, and terms.selectedOptionId names it.
// terms.options lists it first, then every other open route with its settlement and
// estimate. To take another, prepare again with route set, or refresh a custody
// wallet's operation with that optionId. nextAction.type is select_option only when
// a recovery pays nothing, so the caller picks; refresh with the chosen optionId.
// A delayed route's submitted request, such as a queue escrow, is not a completed payout.`;

  const asyncWithdraw = `/** Discard an unsubmitted preparation only when SDP advertises canCancel. */
export async function cancelEarnOperation(
  operation: { id: string; canCancel: boolean },
  idempotencyKey: string
) {
  if (!operation.canCancel) throw new Error("This operation cannot be cancelled");
  return (await post(\`/v1/operations/\${encodeURIComponent(operation.id)}/cancel\`, {}, idempotencyKey)).operation;
}

/** Prepare another advertised route, or refreshed terms, before any accepted submission. */
export async function refreshEarnOperation(input: {
  operationId: string;
  actionId: string;
  version: number;
  optionId?: string;
  idempotencyKey: string;
}) {
  const { operationId, idempotencyKey, ...action } = input;
  return (await post(\`/v1/operations/\${encodeURIComponent(operationId)}/refresh\`, action, idempotencyKey)).operation;
}

// Resume the same operation after reload. Do not create a replacement because
// signing timed out or RPC history is missing. Once /submit is accepted,
// cancellation and refresh are unavailable; track the same operation.
// Refresh an unsubmitted custody preparation with its current actionId and version.
// A withdrawal keeps its reviewed route unless you pass an advertised optionId.
// An owner can choose an option before SDP exposes a transaction to sign.
// A refresh prepares a new transaction. Review its terms before submitting.`;
  return { client, deposit, portfolio, withdraw, asyncWithdraw };
}

/** One complete module, using the same source as each integration-guide section. */
export function buildEarnServerIntegration(
  strategy: EarnIntegrationStrategy,
  apiBaseUrl?: string
): string {
  return Object.values(buildEarnIntegrationSections(strategy, apiBaseUrl)).join("\n\n");
}
