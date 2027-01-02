/** The operation fields this example reads; the API returns more. */
export interface Operation {
  id: string;
  status: string;
  actionId: string;
  version: number;
  terms: unknown;
  nextAction: { type: string; transaction?: string } | null;
  result: { positionId: string; settledAmount: { mint: string; value: string } | null } | null;
  error: { code: string; message: string } | null;
}

/** A `POST /v1/earn/deposit` body. */
export interface Deposit {
  strategyId: string;
  source: { ownerAddress: string };
  amount: { mint: string; value: string };
  slippageBps?: number;
}

/** A `POST /v1/earn/withdraw` body that takes out the whole position. */
export interface Withdrawal {
  positionId: string;
  amount: { kind: "all" };
}

/** What deposits and withdrawals both need. */
export interface FlowOptions {
  apiUrl: string;
  /** Your SDP API key. Keep it on your server. */
  apiKey: string;
  /**
   * Generate once per deposit or withdrawal and save it before calling. Calling
   * again with the same key replays the same requests instead of moving funds twice.
   */
  idempotencyKey: string;
  /** Show `operation.terms`, then return `transaction` signed by the owner, base64. */
  sign: (transaction: string, operation: Operation) => Promise<string>;
  fetch?: typeof fetch;
  pollIntervalMs?: number;
  maxPolls?: number;
}

export interface DepositOptions extends FlowOptions {
  deposit: Deposit;
}

export interface WithdrawOptions extends FlowOptions {
  withdrawal: Withdrawal;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Prepares, signs, submits and polls one operation. */
async function run(
  preparePath: string,
  body: Deposit | Withdrawal,
  {
    apiUrl,
    apiKey,
    idempotencyKey,
    sign,
    fetch: send = fetch,
    pollIntervalMs = 2_000,
    maxPolls = 60,
  }: FlowOptions
): Promise<Operation> {
  /** On a 429, waits as long as SDP asks, then sends the same request once more. */
  async function request(url: URL, init: RequestInit) {
    const response = await send(url, init);
    const retryAfter = response.headers.get("Retry-After");
    if (response.status !== 429 || retryAfter === null) return response;
    await sleep(Number(retryAfter) * 1_000);
    return send(url, init);
  }

  async function call(path: string, write?: { body: object; key: string }) {
    const response = await request(new URL(path, apiUrl), {
      method: write ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(write && { "Content-Type": "application/json", "Idempotency-Key": write.key }),
      },
      body: write && JSON.stringify(write.body),
    });
    if (!response.ok)
      throw new Error(`SDP ${response.status} on ${path}: ${await response.text()}`);
    const { operation } = ((await response.json()) as { data: { operation: Operation } }).data;
    return { operation, replayed: response.headers.get("Idempotent-Replayed") === "true" };
  }

  const prepared = await call(preparePath, { body, key: `${idempotencyKey}:prepare` });
  let operation = prepared.operation;
  const path = `/v1/operations/${encodeURIComponent(operation.id)}`;
  // The replay can contain a signing prompt for work SDP has already accepted.
  if (prepared.replayed && operation.nextAction?.type === "sign_transaction") {
    operation = (await call(path)).operation;
  }

  const next = operation.nextAction;
  if (next?.type === "sign_transaction" && next.transaction !== undefined) {
    const { actionId, version } = operation;
    const signedTransaction = await sign(next.transaction, operation);
    operation = (
      await call(`${path}/submit`, {
        body: { actionId, version, signedTransaction },
        key: `${idempotencyKey}:submit`,
      })
    ).operation;
  }
  for (let poll = 0; poll < maxPolls && operation.nextAction?.type === "wait"; poll += 1) {
    await sleep(pollIntervalMs);
    operation = (await call(path)).operation;
  }
  return operation;
}

/**
 * Prepares, signs, submits and polls one Earn deposit.
 *
 * @param options - The deposit, the API key and the owner's `sign`.
 * @returns The last operation read. Pass its `result.positionId` to `withdraw`.
 */
export function deposit({ deposit: body, ...options }: DepositOptions): Promise<Operation> {
  return run("/v1/earn/deposit", body, options);
}

/**
 * Prepares, signs, submits and polls one Earn withdrawal.
 *
 * @param options - The withdrawal, the API key and the owner's `sign`.
 * @returns The last operation read.
 */
export function withdraw({ withdrawal, ...options }: WithdrawOptions): Promise<Operation> {
  return run("/v1/earn/withdraw", withdrawal, options);
}
