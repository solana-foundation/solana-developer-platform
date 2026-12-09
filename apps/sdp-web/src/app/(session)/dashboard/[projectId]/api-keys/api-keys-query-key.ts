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

export async function evictApiKeys(mutate: ScopedMutator, keyIds: readonly string[]) {
  await Promise.all([
    mutate(apiKeysQueryKeys.list(), undefined, { revalidate: false }),
    ...keyIds.map((keyId) =>
      mutate(apiKeysQueryKeys.detail(keyId), undefined, { revalidate: false })
    ),
  ]);
}
