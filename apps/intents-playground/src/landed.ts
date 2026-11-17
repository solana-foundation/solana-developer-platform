// What a landed transaction changed, read from the surfnet through the dev server's `/rpc`: each
// token balance by owner and mint, and the SOL of each account that the transaction names.

import { MINTS } from "@/known";

export interface BalanceChange {
  owner: string;
  /// A mint, or `SOL`.
  asset: string;
  /// A signed decimal, such as `-1.5`.
  delta: string;
}

interface TokenBalance {
  owner?: string;
  mint: string;
  uiTokenAmount: { amount: string; decimals: number };
}

interface LandedTransaction {
  transaction: { message: { accountKeys: string[] } };
  meta: {
    fee: number;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: TokenBalance[];
    postTokenBalances?: TokenBalance[];
    loadedAddresses?: { writable: string[]; readonly: string[] };
  };
}

const READS = 10;
const READ_INTERVAL_MS = 400;

/// The changes of a landed transaction. The RPC lists a transaction a moment after it confirms, so
/// this reads again until it does.
export async function balanceChanges(signature: string): Promise<BalanceChange[]> {
  for (let read = 0; read < READS; read += 1) {
    const landed = await getTransaction(signature);

    if (landed !== null) return changesOf(landed);

    await new Promise((resolve) => setTimeout(resolve, READ_INTERVAL_MS));
  }

  return [];
}

async function getTransaction(signature: string): Promise<LandedTransaction | null> {
  const response = await fetch("/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getTransaction",
      params: [
        signature,
        { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" },
      ],
    }),
  });
  const body = (await response.json()) as { result?: LandedTransaction | null };

  return body.result ?? null;
}

/// The fee payer's fee is not a change that the intent made, so its SOL change leaves the fee out.
function changesOf({ transaction, meta }: LandedTransaction): BalanceChange[] {
  const keys = [
    ...transaction.message.accountKeys,
    ...(meta.loadedAddresses?.writable ?? []),
    ...(meta.loadedAddresses?.readonly ?? []),
  ];
  const sol = keys.flatMap((owner, index) => {
    const fee = index === 0 ? meta.fee : 0;
    const lamports =
      BigInt(meta.postBalances[index] ?? 0) - BigInt(meta.preBalances[index] ?? 0) + BigInt(fee);

    return lamports === 0n ? [] : [{ owner, asset: "SOL", delta: decimal(lamports, 9) }];
  });

  return [...tokenChanges(meta.preTokenBalances ?? [], meta.postTokenBalances ?? []), ...sol];
}

function tokenChanges(before: TokenBalance[], after: TokenBalance[]): BalanceChange[] {
  const key = (balance: TokenBalance) => `${balance.owner ?? ""} ${balance.mint}`;
  const amounts = new Map<string, { balance: TokenBalance; delta: bigint }>();

  for (const [balances, sign] of [
    [before, -1n],
    [after, 1n],
  ] as const) {
    for (const balance of balances) {
      const delta =
        (amounts.get(key(balance))?.delta ?? 0n) + sign * BigInt(balance.uiTokenAmount.amount);
      amounts.set(key(balance), { balance, delta });
    }
  }

  return [...amounts.values()]
    .filter(({ delta }) => delta !== 0n)
    .map(({ balance, delta }) => ({
      owner: balance.owner ?? "",
      asset: MINTS.find((mint) => mint.address === balance.mint)?.symbol ?? balance.mint,
      delta: decimal(delta, balance.uiTokenAmount.decimals),
    }));
}

/// `-1500000` with 6 decimals as `-1.5`.
function decimal(units: bigint, decimals: number): string {
  const sign = units < 0n ? "-" : "+";
  const magnitude = units < 0n ? -units : units;
  const scale = 10n ** BigInt(decimals);
  const fraction = (magnitude % scale).toString().padStart(decimals, "0").replace(/0+$/, "");

  return `${sign}${magnitude / scale}${fraction === "" ? "" : `.${fraction}`}`;
}
