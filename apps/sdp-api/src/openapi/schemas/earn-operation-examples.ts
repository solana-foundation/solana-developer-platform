import {
  type Operation,
  type OperationRoute,
  operationResponseSchema,
} from "@sdp/types/operations";
import { VEDA_MAINNET_VAULTS } from "@sdp/types/veda-programs";
import { successResponseSchema, withOpenApi } from "./base";
import {
  EARN_DEVNET_USDC_MINT,
  EARN_EXAMPLE_IDS,
  EARN_EXAMPLE_VAULT,
  EARN_OWNER_ADDRESS_EXAMPLE,
} from "./earn-examples";

/** Devnet USDC and the example position's share mint, as in the positions examples. */
const USDC = EARN_DEVNET_USDC_MINT;
const SHARES = EARN_EXAMPLE_VAULT.shareMint;
const OWNER = { ownerAddress: EARN_OWNER_ADDRESS_EXAMPLE };

/** The route a withdrawal reports for the option it prepared. */
function routeOf({ id, settlement, estimatedSeconds, mechanism }: OperationRoute): OperationRoute {
  return { id, settlement, estimatedSeconds, mechanism };
}

/** An unsigned v0 transaction whose fee payer and signer is the example owner. */
const UNSIGNED_TRANSACTION =
  "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQACBX6MCIdgv94d3c8ywX8gm4JC7lKq8TH6zYjQ6ixtCwbyAcUXmthoicMvwQoemkkh8VYuH2cWunAQDIuT/GkDUJ0KYgMMHq4BIvb2PBZ0fI2yv1bG0iLGqFi+JMFe0tIQCTtELLORIVfxOpM9ATQoLQMrX/7NAaLb8bd5BgjfAC6nCWPLASE2WfQBsHH1iKEwbap6S3HQJ5LgWwCcHCsv79/MSQ6SjNLjhzuzQ/yV2jMXnKYPTb9GwsNukSmdVdTmuQEEBAABAgMQ8iPGiVLh8rYA4fUFAAAAAAA=";

const DEPOSIT_PREPARED: Operation = {
  id: "op_5f2a9c1e-8d4b-4f6a-9b3e-2c7d1a0e6f84",
  kind: "earn.deposit",
  status: "prepared",
  environment: "sandbox",
  intent: {
    kind: "earn.deposit",
    strategyId: EARN_EXAMPLE_IDS.strategy,
    source: OWNER,
    amount: { mint: USDC, value: "100" },
    slippageBps: 50,
  },
  actionId: "opa_0c8e1f4a-6b2d-4e9a-8f3c-5d7b9a1e2c40",
  version: 1,
  nextAction: {
    type: "sign_transaction",
    transaction: UNSIGNED_TRANSACTION,
    lastValidBlockHeight: "312345678",
    expiresAt: null,
  },
  terms: {
    inputAmount: { mint: USDC, value: "100" },
    description: "Deposit into the strategy",
    expiresAt: null,
    estimate: { mint: SHARES, value: "98.41" },
    // The example vault is devnet Kamino, whose program takes no share floor.
    minimum: null,
    fees: null,
    options: [],
    route: null,
  },
  buildRef: {
    kind: "earn.strategy_transaction",
    id: "earn_wallet_transaction_7d3e9b2a-1c5f-4a8e-b6d0-3f9a2e7c1b58",
  },
  resourceRef: null,
  canCancel: false,
  cancelRequestedAt: null,
  error: null,
  result: null,
  createdAt: "2026-11-20T15:00:00.000Z",
  updatedAt: "2026-11-20T15:00:00.000Z",
};

const DEPOSIT_QUEUED: Operation = {
  ...DEPOSIT_PREPARED,
  status: "queued",
  nextAction: { type: "wait", reason: "Execution queued" },
  updatedAt: "2026-11-20T15:00:20.000Z",
};

const DEPOSIT_COMPLETED: Operation = {
  ...DEPOSIT_PREPARED,
  status: "completed",
  nextAction: null,
  resourceRef: {
    kind: "earn.movement",
    id: "earn_movement_9a1c3e5b-7d2f-4b8a-a6e0-1c3d5f7b9e21",
  },
  result: {
    positionId: EARN_EXAMPLE_IDS.position,
    strategyId: EARN_EXAMPLE_IDS.strategy,
    signature:
      "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW",
    source: OWNER,
    settledAmount: { mint: USDC, value: "100" },
    settlementOutcome: "delivered",
  },
  updatedAt: "2026-11-20T15:00:41.000Z",
};

const DIRECT_EXIT = {
  id: "direct",
  label: "Instant withdrawal",
  settlement: "instant",
  estimatedSeconds: null,
  mechanism: "direct",
  amount: { mint: USDC, value: "25.81" },
  minimum: { mint: USDC, value: "25.68" },
} as const;

/** SDP picked the example vault's instant exit: no route choice, just a transaction to sign. */
const WITHDRAWAL_PREPARED: Operation = {
  id: "op_b7e2d4a1-3c9f-4e6b-8a2d-6f1e3c5a7b90",
  kind: "earn.withdraw",
  status: "prepared",
  environment: "sandbox",
  intent: { kind: "earn.withdraw", positionId: EARN_EXAMPLE_IDS.position, amount: { kind: "all" } },
  actionId: "opa_4e6a8c2b-9d1f-4a3e-b5c7-0e2a4c6e8a13",
  version: 1,
  nextAction: {
    type: "sign_transaction",
    transaction: UNSIGNED_TRANSACTION,
    lastValidBlockHeight: "312401250",
    expiresAt: null,
  },
  terms: {
    inputAmount: { mint: SHARES, value: "25.42" },
    description: DIRECT_EXIT.label,
    expiresAt: null,
    estimate: DIRECT_EXIT.amount,
    minimum: DIRECT_EXIT.minimum,
    fees: null,
    options: [DIRECT_EXIT],
    route: routeOf(DIRECT_EXIT),
  },
  buildRef: {
    kind: "earn.strategy_transaction",
    id: "earn_wallet_transaction_3c5e7a9b-2d4f-4c6a-8e0b-5a7c9e1b3d62",
  },
  resourceRef: null,
  canCancel: false,
  cancelRequestedAt: null,
  error: null,
  result: null,
  createdAt: "2026-11-21T09:30:00.000Z",
  updatedAt: "2026-11-21T09:30:00.000Z",
};

/**
 * A production USDC PRIME holding. Veda's PRIME vaults have no instant exit, so SDP sends
 * every withdrawal from them through the vault's solver queue.
 */
const [PRIME] = VEDA_MAINNET_VAULTS;
if (PRIME === undefined) throw new Error("The queued examples need a pinned Veda mainnet vault");
const PRIME_POSITION = "earn_position_6c2e4a8b-0d1f-4e3a-b5c7-9e1a3c5e7b20";
const PRIME_REQUEST = "earn_vault_withdrawal_request_1f3b5d7e-9a2c-4e6b-8d0f-2a4c6e8b0d13";

const QUEUED_EXIT = {
  id: "solver_queue:5:259200",
  label: "Queued withdrawal (5 bps discount, 3-day window)",
  settlement: "delayed",
  estimatedSeconds: null,
  mechanism: "solver_queue",
  amount: { mint: PRIME.assetMint, value: "25.80" },
  minimum: null,
} as const;

/** The queue accepted the request and holds the shares; the provider hasn't paid out yet. */
const QUEUED_WITHDRAWAL_SETTLING: Operation = {
  id: "op_d4f6a8c0-2e4b-4c6d-8f0a-1b3d5f7a9c42",
  kind: "earn.withdraw",
  status: "settling",
  environment: "production",
  intent: { kind: "earn.withdraw", positionId: PRIME_POSITION, amount: { kind: "all" } },
  actionId: "opa_6b8d0f2a-4c6e-4a8b-9d1f-3e5a7c9e1b64",
  version: 1,
  nextAction: { type: "wait", reason: "Waiting for provider settlement" },
  terms: {
    inputAmount: { mint: PRIME.shareMint, value: "25.42" },
    description: QUEUED_EXIT.label,
    expiresAt: null,
    estimate: QUEUED_EXIT.amount,
    minimum: null,
    fees: null,
    options: [QUEUED_EXIT],
    route: routeOf(QUEUED_EXIT),
  },
  buildRef: {
    kind: "earn.queued_transaction",
    id: "earn_wallet_withdrawal_request_transaction_8c0e2a4b-6d8f-4a1c-b3e5-7f9a1c3e5b86",
  },
  resourceRef: { kind: "earn.withdrawal_request", id: PRIME_REQUEST },
  canCancel: false,
  cancelRequestedAt: null,
  error: null,
  result: {
    positionId: PRIME_POSITION,
    signature:
      "3GxVfaUBBduShtCHr1kBH8NVnuKtkD1crasy565YpmUDWHohFjXjmE7GgqukKKuWZxfDSFyMqhTWA4dSL5ytmX4t",
    source: OWNER,
    settledAmount: null,
    settlementOutcome: null,
  },
  createdAt: "2026-11-21T10:00:00.000Z",
  updatedAt: "2026-11-21T10:00:35.000Z",
};

const RECOVERY_OPTION = {
  id: `recover_expired_escrow:${PRIME_REQUEST}`,
  label: "Recover expired escrowed shares",
  settlement: "instant",
  estimatedSeconds: null,
  mechanism: "recover_expired_escrow",
  amount: { mint: PRIME.shareMint, value: "25.42" },
  minimum: { mint: PRIME.shareMint, value: "25.42" },
} as const;

/** The queued request expired unfilled. Returning its shares is the owner's call, never SDP's. */
const RECOVERY_CHOICE: Operation = {
  id: "op_e5a7c9e1-3b5d-4f7a-9c1e-2d4f6a8c0e53",
  kind: "earn.withdraw",
  status: "prepared",
  environment: "production",
  intent: { kind: "earn.withdraw", positionId: PRIME_POSITION, amount: { kind: "all" } },
  actionId: "opa_2c4e6a8b-0d2f-4b6d-8a0c-4e6a8c0e2b75",
  version: 1,
  nextAction: { type: "select_option" },
  terms: {
    inputAmount: null,
    description: "Choose an option before reviewing its transaction",
    expiresAt: null,
    estimate: null,
    minimum: null,
    fees: null,
    options: [RECOVERY_OPTION],
    route: null,
  },
  buildRef: { kind: "earn.withdrawal_options", id: "choices_2b4d6f8a-1c3e-4a5b-9d7f-8e0a2c4e6a35" },
  resourceRef: null,
  canCancel: true,
  cancelRequestedAt: null,
  error: null,
  result: null,
  createdAt: "2026-11-25T09:30:00.000Z",
  updatedAt: "2026-11-25T09:30:00.000Z",
};

const RECOVERY_SELECTED: Operation = {
  ...RECOVERY_CHOICE,
  actionId: "opa_8a0c2e4b-6d8f-4b1a-a3c5-7e9b1d3f5a77",
  version: 2,
  nextAction: {
    type: "sign_transaction",
    transaction: UNSIGNED_TRANSACTION,
    lastValidBlockHeight: "318402260",
    expiresAt: null,
  },
  terms: {
    ...RECOVERY_CHOICE.terms,
    inputAmount: RECOVERY_OPTION.amount,
    description: RECOVERY_OPTION.label,
    estimate: RECOVERY_OPTION.amount,
    minimum: RECOVERY_OPTION.minimum,
    options: [RECOVERY_OPTION],
    route: routeOf(RECOVERY_OPTION),
  },
  buildRef: {
    kind: "earn.queued_transaction",
    id: "earn_wallet_withdrawal_request_transaction_5b7d9f1a-3c5e-4d7f-9b1d-3f5a7c9e1d27",
  },
  canCancel: false,
  updatedAt: "2026-11-25T09:30:12.000Z",
};

const RECOVERY_CANCELLED: Operation = {
  ...RECOVERY_CHOICE,
  status: "cancelled",
  nextAction: null,
  canCancel: false,
  cancelRequestedAt: "2026-11-25T09:31:05.000Z",
  updatedAt: "2026-11-25T09:31:05.000Z",
};

/** One realistic response per operation route, each checked against the public schema. */
export const EARN_OPERATION_EXAMPLES = {
  deposit: DEPOSIT_PREPARED,
  withdraw: WITHDRAWAL_PREPARED,
  submit: DEPOSIT_QUEUED,
  refresh: RECOVERY_SELECTED,
  cancel: RECOVERY_CANCELLED,
  get: DEPOSIT_COMPLETED,
  list: { operations: [QUEUED_WITHDRAWAL_SETTLING], nextCursor: null },
} as const;

/** The shared operation envelope, carrying one route's example. */
export function operationResponseExample(operation: Operation) {
  return successResponseSchema(withOpenApi(operationResponseSchema, { example: { operation } }));
}
