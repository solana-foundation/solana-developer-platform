import assert from "node:assert/strict";
import { it } from "node:test";
import { SOLANA_CLUSTERS } from "@sdp/types/well-known-tokens";
import { SERVED_CLUSTER } from "@/test/helpers/clusters";
import {
  DURABLE_NONCE_BODY,
  fromVault,
  SIGN_ONLY_BODY,
  TRANSFER_BODY,
} from "@/test/helpers/fireblocks-bodies";
import { matchEndpoint } from "./match";
import { PRIVY } from "./privy";

const TRANSACTIONS = ["fireblocks", "POST", "/v1/transactions"] as const;

const REFUSED_PROGRAM_CALLS = [
  [
    "signOnly false without a durable nonce",
    '"operation":"PROGRAM_CALL","extraParameters":{"signOnly":false}',
  ],
  [
    "signOnly false with the durable nonce disabled",
    '"operation":"PROGRAM_CALL","extraParameters":{"signOnly":false,"useDurableNonce":false}',
  ],
  [
    "signOnly false with a non-boolean durable nonce",
    '"operation":"PROGRAM_CALL","extraParameters":{"signOnly":false,"useDurableNonce":1}',
  ],
  ["signOnly omitted", '"operation":"PROGRAM_CALL","extraParameters":{}'],
  ["signOnly not a boolean", '"operation":"PROGRAM_CALL","extraParameters":{"signOnly":"true"}'],
  ["no extraParameters", '"operation":"PROGRAM_CALL"'],
  [
    "a second nested key that differs from signOnly only in case",
    '"operation":"PROGRAM_CALL","extraParameters":{"signOnly":true,"SignOnly":false}',
  ],
] as const;

const cases = [
  ["refuses an undeclared provider", "acme", "GET", "/v1/wallets", "", "provider_not_allowed"],
  ["refuses a non-canonical path", "privy", "GET", "/v1/./wallets", "", "endpoint_not_allowed"],
  [
    "refuses a path parameter outside its format",
    "fireblocks",
    "GET",
    "/v1/vault/accounts/vault-1",
    "",
    "endpoint_not_allowed",
  ],
  [
    "refuses an undeclared query name",
    "fireblocks",
    "GET",
    "/v1/vault/accounts_paged?other=1",
    "",
    "endpoint_not_allowed",
  ],
  ["refuses a wrong method", "privy", "POST", "/v1/wallets/wal_1", "", "endpoint_not_allowed"],
  [
    "refuses a body-rule value not allowed",
    ...TRANSACTIONS,
    fromVault('"operation":"RAW"'),
    "body_not_allowed",
  ],
  [
    "refuses a second key that differs from the ruled field only in case",
    ...TRANSACTIONS,
    fromVault('"operation":"TRANSFER","Operation":"PROGRAM_CALL"'),
    "body_not_allowed",
  ],
  [
    "refuses a ruled body not in the exact form JSON.stringify writes",
    ...TRANSACTIONS,
    fromVault('"operation":"BURN","operation":"TRANSFER"'),
    "body_not_allowed",
  ],
  [
    "allows a read with path parameters and a declared query name",
    "fireblocks",
    "GET",
    "/v1/vault/accounts/12/SOL_TEST/addresses_paginated?limit=5",
    "",
    "/v1/vault/accounts/{vault}/{asset}/addresses_paginated for api cron",
  ],
  ...REFUSED_PROGRAM_CALLS.map(
    ([what, body]) =>
      [
        `refuses PROGRAM_CALL with ${what}`,
        ...TRANSACTIONS,
        fromVault(body),
        "body_not_allowed",
      ] as const
  ),
  [
    "refuses a sign-only PROGRAM_CALL with no vault source",
    ...TRANSACTIONS,
    '{"operation":"PROGRAM_CALL","extraParameters":{"signOnly":true}}',
    "body_not_allowed",
  ],
  [
    "refuses TRANSFER with no vault source",
    ...TRANSACTIONS,
    '{"operation":"TRANSFER"}',
    "body_not_allowed",
  ],
  [
    "refuses TRANSFER from a source other than a vault account",
    ...TRANSACTIONS,
    '{"operation":"TRANSFER","source":{"type":"EXCHANGE_ACCOUNT","id":"41"}}',
    "body_not_allowed",
  ],
  [
    "matches a sign-only PROGRAM_CALL to its own endpoint",
    ...TRANSACTIONS,
    SIGN_ONLY_BODY,
    "/v1/transactions for api cron",
  ],
  [
    "matches the durable-nonce PROGRAM_CALL the provider executes to its own endpoint",
    ...TRANSACTIONS,
    DURABLE_NONCE_BODY,
    "/v1/transactions for api cron",
  ],
  [
    "refuses a durable-nonce PROGRAM_CALL with no vault source",
    ...TRANSACTIONS,
    '{"operation":"PROGRAM_CALL","extraParameters":{"signOnly":false,"useDurableNonce":true}}',
    "body_not_allowed",
  ],
  [
    "matches TRANSFER to its own endpoint",
    ...TRANSACTIONS,
    TRANSFER_BODY,
    "/v1/transactions for api",
  ],
] as const;

for (const [name, provider, method, path, body, expected] of cases) {
  it(`matchEndpoint ${name}`, () => {
    const result = matchEndpoint({ provider, cluster: SERVED_CLUSTER, method, path, body });
    const got = result.allowed
      ? `${result.endpoint.path} for ${result.endpoint.callers.join(" ")}`
      : result.code;
    assert.equal(got, expected);
  });
}

it("matchEndpoint yields the host a provider declares for the cluster and refuses a cluster it has none for", () => {
  const wallets = { provider: "privy", method: "GET", path: "/v1/wallets", body: "" };
  const outcome = (cluster: string) => {
    const result = matchEndpoint({ ...wallets, cluster });
    return result.allowed ? { cluster: result.cluster, host: result.host } : result.code;
  };
  const declared = SOLANA_CLUSTERS.map((cluster) => {
    const host = PRIVY.hosts[cluster];
    return host === null ? "cluster_not_allowed" : { cluster, host };
  });
  assert.deepEqual([...SOLANA_CLUSTERS, "cluster-x9"].map(outcome), [
    ...declared,
    "cluster_not_allowed",
  ]);
});

it("matchEndpoint names the wallet or vault an allowed call acts on, from its path or its body", () => {
  const resource = (provider: string, method: string, path: string, body: string) => {
    const result = matchEndpoint({ provider, cluster: SERVED_CLUSTER, method, path, body });
    assert.ok(result.allowed, `${method} ${path} is allowed`);
    return result.resource;
  };
  assert.deepEqual(
    [
      resource("privy", "POST", "/v1/wallets/wal_9/rpc", '{"method":"signTransaction"}'),
      resource("fireblocks", "GET", "/v1/vault/accounts/12/SOL_TEST/addresses_paginated", ""),
      resource(...TRANSACTIONS, SIGN_ONLY_BODY),
      resource(...TRANSACTIONS, DURABLE_NONCE_BODY),
      resource(...TRANSACTIONS, TRANSFER_BODY),
      resource("privy", "GET", "/v1/wallets", ""),
    ],
    [
      { wallet: "wal_9" },
      { vault: "12", asset: "SOL_TEST" },
      { vault: "41" },
      { vault: "41" },
      { vault: "41" },
      {},
    ]
  );
});
