import type { Arguments, ScopedMutator } from "swr";

const LIST_KEY = "dashboard-api-keys";
const DETAIL_KEY = "dashboard-api-key";

export const apiKeysQueryKeys = {
  list: () => LIST_KEY,
  detail: (keyId: string) => [DETAIL_KEY, keyId] as const,
  wallets: () => "dashboard-api-key-wallets",
  isApiKeysKey: (key: Arguments) =>
    key === LIST_KEY || (Array.isArray(key) && key[0] === DETAIL_KEY),
};

/**
 * Drops the list's and these keys' cached answers after a write, so the next page mounts from
 * its server seed. A revalidate is not enough: for a key with no mounted hook SWR keeps the
 * cached answer, and the cache beats `fallbackData`.
 */
export async function evictApiKeys(mutate: ScopedMutator, keyIds: readonly string[]) {
  await Promise.all([
    mutate(apiKeysQueryKeys.list(), undefined, { revalidate: false }),
    ...keyIds.map((keyId) =>
      mutate(apiKeysQueryKeys.detail(keyId), undefined, { revalidate: false })
    ),
  ]);
}
