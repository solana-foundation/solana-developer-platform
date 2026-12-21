import { apiTestSupport } from "@sdp/api/test-support";
import { EARN_DEPOSIT_TOKEN_SYMBOLS } from "@sdp/types/earn";
import { SOL_MINT, VEDA_DEVNET_USDC_SHARE_MINT, wellKnownMint } from "@sdp/types/well-known-tokens";
import { env, testChainCluster } from "#env-impl";

const { KORA_ENV_KEYS } = apiTestSupport;

/** The shim and devnet Kora both serve wrapped SOL first for fee payment. */
export const DEVNET_KORA_DEPOSIT_TOKENS = [
  SOL_MINT,
  ...EARN_DEPOSIT_TOKEN_SYMBOLS.flatMap((symbol) => {
    const mint = wellKnownMint(symbol, "devnet");
    return mint === undefined ? [] : [mint];
  }),
];
export const DEVNET_KORA_TOKENS = [...DEVNET_KORA_DEPOSIT_TOKENS, VEDA_DEVNET_USDC_SHARE_MINT];

/** The run's cluster's Kora env keys: the harness sponsors on `KORA_SURFPOOL_CLUSTER`'s cluster. */
const koraEnvKeys = KORA_ENV_KEYS[testChainCluster];

/** The env var that names {@link koraEndpoint}'s URL, for "missing" messages. */
export const KORA_URL_ENV_KEY = koraEnvKeys.serviceUrl;

const koraUrl = env[koraEnvKeys.serviceUrl]?.trim();

/**
 * The Kora this run targets: the `KORA_SURFPOOL_CLUSTER` cluster's `KORA_<CLUSTER>_*` trio, or null.
 * Read from env rather than `resolveKoraEndpoint`, which needs a cluster scope that helpers
 * never open.
 */
export const koraEndpoint = koraUrl
  ? {
      rpcUrl: koraUrl,
      apiKey: env[koraEnvKeys.apiKey],
      identityTokenAudience: env[koraEnvKeys.identityTokenAudience],
    }
  : null;

/**
 * The Kora this run targets, for suites that cannot run without one.
 *
 * @returns The `KORA_SURFPOOL_CLUSTER` cluster's Kora endpoint.
 * @throws When that cluster has no `KORA_<CLUSTER>_URL`.
 */
export function requireKoraEndpoint(): NonNullable<typeof koraEndpoint> {
  if (koraEndpoint === null) {
    throw new Error(`${KORA_URL_ENV_KEY} is required for the Kora integration suites.`);
  }
  return koraEndpoint;
}
