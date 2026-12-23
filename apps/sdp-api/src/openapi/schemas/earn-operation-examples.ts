import {
  dashboardOperationsPageSchema,
  OPERATION_NETWORK_FEE_KIND,
  type Operation,
  operationResponseSchema,
  operationsPageSchema,
} from "@sdp/types/operations";
import { SOL_MINT } from "@sdp/types/well-known-tokens";
import { successResponseSchema, withOpenApi } from "./base";
import {
  EARN_DEVNET_USDC_MINT,
  EARN_EXAMPLE_IDS,
  EARN_EXAMPLE_VAULT,
  EARN_OWNER_ADDRESS_EXAMPLE,
  EARN_POSITION_EXAMPLE,
  EARN_QUEUED_POSITION_EXAMPLE,
} from "./earn-examples";

/** Devnet USDC and the example position's share mint, as in the positions examples. */
const USDC = EARN_DEVNET_USDC_MINT;
const SHARES = EARN_EXAMPLE_VAULT.shareMint;
const OWNER = { ownerAddress: EARN_OWNER_ADDRESS_EXAMPLE };
const OWNER_NETWORK_FEE = {
  kind: OPERATION_NETWORK_FEE_KIND.wallet,
  mint: SOL_MINT,
  value: "0.000005",
};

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
    fees: [OWNER_NETWORK_FEE],
    options: [],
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
  amount: { mint: USDC, value: EARN_POSITION_EXAMPLE.tokenValue },
  minimum: null,
} as const;

const VEDA_DIRECT_EXIT = {
  ...DIRECT_EXIT,
  amount: { mint: USDC, value: "25.81" },
  minimum: { mint: USDC, value: "25.78419" },
} as const;

const QUEUED_EXIT = {
  id: "solver_queue",
  label: "Queued withdrawal",
  settlement: "delayed",
  estimatedSeconds: 86400,
  mechanism: "solver_queue",
  amount: { mint: USDC, value: "25.80" },
  minimum: null,
  discountBps: 25,
  fillWindowSeconds: 259200,
} as const;

/** Withdraw all available shares from the funded Kamino position. */
const WITHDRAWAL_PREPARED: Operation = {
  id: "op_b7e2d4a1-3c9f-4e6b-8a2d-6f1e3c5a7b90",
  kind: "earn.withdraw",
  status: "prepared",
  environment: "sandbox",
  intent: {
    kind: "earn.withdraw",
    positionId: EARN_POSITION_EXAMPLE.id,
    amount: { kind: "all" },
  },
  actionId: "opa_4e6a8c2b-9d1f-4a3e-b5c7-0e2a4c6e8a13",
  version: 1,
  nextAction: {
    type: "sign_transaction",
    transaction: UNSIGNED_TRANSACTION,
    lastValidBlockHeight: "312401250",
    expiresAt: null,
  },
  terms: {
    inputAmount: { mint: SHARES, value: EARN_POSITION_EXAMPLE.withdrawableShares },
    description: DIRECT_EXIT.label,
    expiresAt: null,
    estimate: DIRECT_EXIT.amount,
    minimum: DIRECT_EXIT.minimum,
    fees: [OWNER_NETWORK_FEE],
    options: [DIRECT_EXIT],
    selectedOptionId: DIRECT_EXIT.id,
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

/** A Veda custody withdrawal after refreshing from the direct exit to the queue. */
const WITHDRAWAL_ROUTE_SWITCHED: Operation = {
  ...WITHDRAWAL_PREPARED,
  id: "op_5d1f3b7e-8a2c-4e9d-b6f0-1c3e5a7b9d24",
  intent: {
    kind: "earn.withdraw",
    positionId: "earn_position_718dfebe-7eff-452e-941e-03f2d86c159d",
    amount: { kind: "all" },
  },
  actionId: "opa_8a0c2e4b-6d8f-4b1a-a3c5-7e9b1d3f5a77",
  version: 2,
  nextAction: { type: "submit" },
  terms: {
    ...WITHDRAWAL_PREPARED.terms,
    inputAmount: { mint: EARN_QUEUED_POSITION_EXAMPLE.shareMint, value: "25.42" },
    description: QUEUED_EXIT.label,
    estimate: QUEUED_EXIT.amount,
    minimum: QUEUED_EXIT.minimum,
    options: [QUEUED_EXIT, VEDA_DIRECT_EXIT],
    selectedOptionId: QUEUED_EXIT.id,
  },
  buildRef: {
    kind: "earn.queued_transaction",
    id: "earn_wallet_withdrawal_request_transaction_5a7c9e1b-3d62-4c6a-8e0b-2d4f3c5e7a9b",
  },
  canCancel: true,
  updatedAt: "2026-11-21T09:30:12.000Z",
};

const WITHDRAWAL_CANCELLED: Operation = {
  ...WITHDRAWAL_ROUTE_SWITCHED,
  status: "cancelled",
  nextAction: null,
  resourceRef: {
    kind: "operation.preparation",
    id: "earn_wallet_withdrawal_request_transaction_5a7c9e1b-3d62-4c6a-8e0b-2d4f3c5e7a9b",
  },
  canCancel: false,
  cancelRequestedAt: "2026-11-21T09:31:05.000Z",
  updatedAt: "2026-11-21T09:31:05.000Z",
};

/** A devnet Veda request no solver paid in time, so it can be cancelled for its shares. */
const WITHDRAWAL_ESCROW_EXPIRED: Operation = {
  ...WITHDRAWAL_ROUTE_SWITCHED,
  id: "op_9300c970-88b6-4d86-bbaa-a096d3903869",
  actionId: "opa_385e00fc-4247-45bc-ae38-1cab0591ef82",
  version: 1,
  intent: {
    kind: "earn.withdraw",
    positionId: EARN_QUEUED_POSITION_EXAMPLE.id,
    amount: { kind: "all" },
    route: "solver_queue",
  },
  buildRef: {
    kind: "earn.queued_transaction",
    id: "earn_wallet_withdrawal_request_transaction_d13ac0fb-0ebd-4a51-b69c-c94be781483c",
  },
  status: "settling",
  nextAction: { type: "wait", reason: "Waiting for provider settlement" },
  resourceRef: {
    kind: "earn.withdrawal_request",
    id: "earn_vault_withdrawal_request_46ae8b30-5f20-4bfc-b51b-2459ce9d3e42",
  },
  canCancel: true,
  result: {
    positionId: EARN_QUEUED_POSITION_EXAMPLE.id,
    source: EARN_QUEUED_POSITION_EXAMPLE.source,
    signature:
      "3WfmfgfFTW7yNcvNjmyGvv8rAfNHqHsk26SAtX9vi1ocLiDF8oX3wkbJdaNmEGu4LsXHpvYBmmHGMHTNwHbpHfar",
    settledAmount: null,
    settlementOutcome: null,
    requestAmount: QUEUED_EXIT.amount,
    withdrawalRequest: {
      status: "expired_cancelable",
      paymentCanStartAt: "2026-11-22T09:30:45.000Z",
      sharesRecoverableAfter: "2026-11-25T09:30:45.000Z",
    },
  },
  updatedAt: "2026-11-25T09:31:00.000Z",
};

const CANCEL_EXPIRED = {
  id: "recover_expired_escrow:earn_vault_withdrawal_request_46ae8b30-5f20-4bfc-b51b-2459ce9d3e42",
  label: "Cancel withdrawal",
  settlement: "instant",
  estimatedSeconds: null,
  mechanism: "recover_expired_escrow",
  amount: { mint: EARN_QUEUED_POSITION_EXAMPLE.shareMint, value: "25.42" },
  minimum: { mint: EARN_QUEUED_POSITION_EXAMPLE.shareMint, value: "25.42" },
} as const;

/** The second operation, which returns that request's shares once its owner signs it. */
const CANCEL_PREPARED: Operation = {
  ...WITHDRAWAL_PREPARED,
  id: "op_c1a7e3f5-2b4d-4a6c-9e8f-7d5b3a1c0e92",
  intent: {
    kind: "earn.withdraw",
    positionId: EARN_QUEUED_POSITION_EXAMPLE.id,
    amount: { kind: "all" },
  },
  actionId: "opa_7b9d1f3a-5c2e-4d8b-a0f6-4e6c8a2b0d13",
  terms: {
    ...WITHDRAWAL_PREPARED.terms,
    inputAmount: CANCEL_EXPIRED.amount,
    description:
      "Cancel the expired withdrawal of 25.42 shares. The shares return to the wallet and nothing is paid out.",
    estimate: CANCEL_EXPIRED.amount,
    minimum: CANCEL_EXPIRED.minimum,
    options: [CANCEL_EXPIRED],
    selectedOptionId: CANCEL_EXPIRED.id,
  },
  buildRef: {
    kind: "earn.queued_transaction",
    id: "earn_wallet_withdrawal_request_transaction_e4b2a0c8-6f1d-4e3b-8a5c-9d7f1b3e5a26",
  },
  createdAt: "2026-11-25T09:40:00.000Z",
  updatedAt: "2026-11-25T09:40:00.000Z",
};

/** One realistic response per operation route, each checked against the public schema. */
export const EARN_OPERATION_EXAMPLES = {
  deposit: DEPOSIT_PREPARED,
  withdraw: WITHDRAWAL_PREPARED,
  submit: DEPOSIT_QUEUED,
  refresh: WITHDRAWAL_ROUTE_SWITCHED,
  cancel: WITHDRAWAL_CANCELLED,
  /** `/cancel` once the provider holds the withdrawal: a new operation, not the original. */
  cancelHeld: CANCEL_PREPARED,
  get: WITHDRAWAL_ESCROW_EXPIRED,
  list: { operations: [WITHDRAWAL_ESCROW_EXPIRED, DEPOSIT_COMPLETED], nextCursor: null },
} as const;

/** Describe the dashboard projection only on the internal contract. */
export function operationResponseExample(
  example: Operation | typeof EARN_OPERATION_EXAMPLES.list,
  publicOnly: boolean
) {
  const description = publicOnly
    ? undefined
    : "API keys receive available quote details in terms. Dashboard sessions omit transactionSummary, providerFee and minimumRemainingShares for compatibility with older tabs.";
  if ("operations" in example)
    return successResponseSchema(
      withOpenApi(publicOnly ? operationsPageSchema : dashboardOperationsPageSchema, {
        example,
        description,
      })
    );
  return successResponseSchema(
    withOpenApi(operationResponseSchema, { example: { operation: example }, description })
  );
}
