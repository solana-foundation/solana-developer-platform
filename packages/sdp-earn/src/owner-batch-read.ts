import type {
  EarnVaultOwnerHolding,
  EarnVaultOwnerPositionsRead,
  EarnVaultPositionSnapshot,
} from "./types";

export const OWNER_READ_ACCOUNTS_PER_REQUEST = 100;
export const OWNER_READ_CONCURRENCY = 4;

export interface OwnerHoldingAccounts<Account extends string = string> {
  accounts: readonly Account[];
}

export interface OwnerHoldingReadSteps<
  Holding,
  Derived extends OwnerHoldingAccounts,
  Batch,
  Position,
> {
  holdings: readonly Holding[];
  assertActive: () => void;
  derive: (holding: Holding) => Derived | Promise<Derived>;
  fetch: (accounts: Array<Derived["accounts"][number]>) => Promise<Batch>;
  read: (derived: Derived, batch: Batch) => Position | Promise<Position>;
  isolate: <T>(read: () => Promise<T>) => Promise<T>;
  scope?: (request: () => Promise<void>) => Promise<void>;
}

interface DerivedHolding<Derived> {
  index: number;
  derived: Derived;
}

function accountChunks<Derived extends OwnerHoldingAccounts>(
  holdings: ReadonlyArray<DerivedHolding<Derived>>
): Array<Array<DerivedHolding<Derived>>> {
  const chunks: Array<Array<DerivedHolding<Derived>>> = [];
  let current: Array<DerivedHolding<Derived>> = [];
  let accounts = new Set<string>();
  for (const holding of holdings) {
    const added = holding.derived.accounts.filter((account) => !accounts.has(account));
    if (current.length > 0 && accounts.size + added.length > OWNER_READ_ACCOUNTS_PER_REQUEST) {
      chunks.push(current);
      current = [];
      accounts = new Set();
    }
    current.push(holding);
    for (const account of holding.derived.accounts) accounts.add(account);
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export async function readOwnerHoldings<
  Holding,
  Derived extends OwnerHoldingAccounts,
  Batch,
  Position,
>(
  steps: OwnerHoldingReadSteps<Holding, Derived, Batch, Position>
): Promise<Array<PromiseSettledResult<Position>>> {
  steps.assertActive();
  const settled = new Array<PromiseSettledResult<Position>>(steps.holdings.length);
  const derivations = await Promise.all(
    steps.holdings.map(async (holding, index): Promise<Array<DerivedHolding<Derived>>> => {
      try {
        const derived = await steps.isolate(async () => steps.derive(holding));
        if (derived.accounts.length > OWNER_READ_ACCOUNTS_PER_REQUEST) {
          throw new RangeError(
            `A holding needs ${derived.accounts.length} accounts; one request reads at most ${OWNER_READ_ACCOUNTS_PER_REQUEST}.`
          );
        }
        return [{ index, derived }];
      } catch (reason) {
        settled[index] = { status: "rejected", reason };
        return [];
      }
    })
  );
  steps.assertActive();

  const chunks = accountChunks(derivations.flat());
  const queue = chunks.values();
  await Promise.all(
    Array.from({ length: Math.min(OWNER_READ_CONCURRENCY, chunks.length) }, async () => {
      for (const chunk of queue) {
        steps.assertActive();
        const request = async () => {
          const batch = await steps
            .isolate(() =>
              steps.fetch([...new Set(chunk.flatMap((holding) => holding.derived.accounts))])
            )
            .then(
              (value): PromiseSettledResult<Batch> => ({ status: "fulfilled", value }),
              (reason: unknown): PromiseSettledResult<Batch> => ({ status: "rejected", reason })
            );
          await Promise.all(
            chunk.map(async ({ index, derived }) => {
              try {
                if (batch.status === "rejected") throw batch.reason;
                settled[index] = {
                  status: "fulfilled",
                  value: await steps.isolate(async () => steps.read(derived, batch.value)),
                };
              } catch (reason) {
                settled[index] = { status: "rejected", reason };
              }
            })
          );
        };
        if (steps.scope) await steps.scope(request);
        else await request();
      }
    })
  );
  steps.assertActive();
  return settled;
}

export function toOwnerPositionsRead<Position>(
  holdings: readonly EarnVaultOwnerHolding[],
  results: ReadonlyArray<PromiseSettledResult<Position>>,
  toSnapshot: (position: Position) => EarnVaultPositionSnapshot,
  unreadable: (cause: unknown) => Error
): EarnVaultOwnerPositionsRead {
  const read: EarnVaultOwnerPositionsRead = { snapshots: [], failures: [] };
  holdings.forEach(({ owner, providerReference }, index) => {
    const result = results[index];
    if (result.status === "fulfilled") {
      read.snapshots.push(toSnapshot(result.value));
      return;
    }
    read.failures.push({ owner, providerReference, cause: result.reason });
  });
  if (holdings.length > 0 && read.snapshots.length === 0) {
    throw unreadable(read.failures[0]?.cause);
  }
  return read;
}
