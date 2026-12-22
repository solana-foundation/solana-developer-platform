import {
  type CustomerTotals,
  customerTotalsSchema,
  type EarnCorePosition,
  type EarnCustomersResponse,
  type EarnCustomerView,
  type EarnDiscoveryResponse,
  type EarnPositionsResponse,
} from "@sdp/types/earn-core";
import { earnDepositEligibilitySchema } from "@sdp/types/earn-deposit-eligibility";
import {
  dashboardOperationsPageSchema,
  OPERATION_FEATURES,
  OPERATION_FEATURES_HEADER,
  type Operation,
  type OperationIntent,
  type OperationStatusFilter,
  operationResponseSchema,
  operationSchema,
  type RefreshOperation,
  readableOperationNextActionSchema,
  type SubmitOperation,
} from "@sdp/types/operations";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { z } from "zod";
import {
  earnCorePositionSchema,
  earnCustomersResponseSchema,
  earnDiscoveryResponseSchema,
  earnPositionsResponseSchema,
} from "./earn-response-schemas";

/** Transport owns authentication and project scope; the client never sees credentials. */
export type EarnTransport = (path: string, init?: RequestInit) => Promise<Response>;

// A replay or a rolling deployment can still return a retired route choice.
const readableOperation = operationSchema.extend({
  nextAction: readableOperationNextActionSchema.nullable(),
});
const operationResponse = operationResponseSchema.extend({ operation: readableOperation });
const operationsPage = dashboardOperationsPageSchema.extend({
  operations: readableOperation.array(),
});

const OPERATION_READ_HEADERS = {
  [OPERATION_FEATURES_HEADER]: [
    OPERATION_FEATURES.custodyDeadline,
    OPERATION_FEATURES.payoutTerms,
    OPERATION_FEATURES.payoutMovement,
    OPERATION_FEATURES.requestAmount,
  ].join(", "),
};

/** Writes answer with the operation too, so they ask for its optional payout fields. */
const OPERATION_WRITE_HEADERS = {
  [OPERATION_FEATURES_HEADER]: [
    OPERATION_FEATURES.payoutTerms,
    OPERATION_FEATURES.payoutMovement,
    OPERATION_FEATURES.withdrawalCancellation,
  ].join(", "),
};

/** Filters refer to strategies, while admission remains a server decision. */
export interface EarnDiscoveryQuery {
  id?: string;
  provider?: string;
  depositMint?: string;
  sourceKind?: string;
  apyType?: string;
  minApy?: string;
  maxApy?: string;
  liquidityTerm?: string;
  /** Dashboard sessions only: the mainnet preview on Earn's Strategies tab. API keys get a 400. */
  cluster?: SolanaCluster;
  page?: number;
  pageSize?: number;
}

/** A unified holding read can include project aggregates without a request per owner. */
export interface EarnPositionsQuery {
  walletId?: string;
  ownerAddress?: string;
  sourceType?: "wallet" | "address";
  discover?: boolean;
  limit?: number;
  before?: string;
  afterMovementIds?: string;
  includeSummary?: boolean;
  /** Dashboard only. Include balances for wallets and strategies this project prepared deposits for. */
  includeCustomerRoutes?: boolean;
  /** Dashboard only. Add each position's `suggestedPayoutMint`, as a detail read returns it. */
  includePayoutSuggestions?: boolean;
}

export interface EarnCustomersQuery {
  view: EarnCustomerView;
  provider?: string;
  providerReference?: string;
  search?: string;
  ownerAddress?: string;
  page: number;
  pageSize: number;
}

/** A single holding uses the same movement-verification floor as the list. */
export type EarnPositionQuery = Pick<EarnPositionsQuery, "afterMovementIds">;

/** Recovery filters are independent of the initiating dashboard surface. */
export interface EarnOperationsQuery {
  includeLegacy?: "true";
  scope?: import("@sdp/types/unified-transactions").ActivityScope;
  operationIds?: string;
  kind?: Operation["kind"];
  status?: OperationStatusFilter;
  ownerAddress?: string;
  walletId?: string;
  positionId?: string;
  strategyId?: string;
  movementId?: string;
  limit?: number;
  cursor?: string;
}

/** An HTTP failure preserves its status and retry hint for callers' recovery policy. */
export class EarnApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    readonly retryAfterSeconds?: number,
    /** The API's `error.details`, such as the routes still open after a refused withdrawal. */
    readonly details?: Readonly<Record<string, unknown>>
  ) {
    super(message);
    this.name = "EarnApiError";
  }
}

function queryPath(path: string, query: object): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined) params.set(name, String(value));
  }
  return params.size === 0 ? path : `${path}?${params}`;
}

/** The API's error envelope. A body that isn't one leaves the status to speak for itself. */
const errorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string().optional(),
    message: z.string().optional(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});

/**
 * The dashboard's typed Earn contract, shared by its data hooks and action dialogs.
 * Preparing returns terms; callers submit the advertised action after review.
 */
export function createEarnClient(transport: EarnTransport) {
  async function read(path: string, init?: RequestInit): Promise<unknown> {
    const response = await transport(path, init);
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const envelope = errorEnvelopeSchema.safeParse(body);
      const error = envelope.success ? envelope.data.error : undefined;
      const retry = Number(response.headers.get("Retry-After"));
      throw new EarnApiError(
        response.status,
        error?.code,
        error?.message ?? `SDP request failed (${response.status})`,
        Number.isFinite(retry) && retry > 0 ? retry : undefined,
        error?.details
      );
    }
    if (!body || typeof body !== "object" || !("data" in body)) {
      throw new Error("Invalid SDP response envelope");
    }
    return body.data;
  }

  async function mutate(
    path: string,
    body: unknown,
    idempotencyKey: string,
    signal?: AbortSignal
  ): Promise<Operation> {
    if (!idempotencyKey) throw new Error("An idempotency key is required");
    const data = await read(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
        ...OPERATION_WRITE_HEADERS,
      },
      body: JSON.stringify(body),
      signal,
    });
    return operationResponse.parse(data).operation;
  }

  function operationPath(id: string, action = ""): string {
    return `/v1/operations/${encodeURIComponent(id)}${action}`;
  }

  return {
    async depositEligibility(query: { strategyId: string; walletId: string; swapMints?: string }) {
      return earnDepositEligibilitySchema.parse(
        await read(queryPath("/v1/earn/deposit-eligibility", query), { cache: "no-store" })
      );
    },
    /** Dashboard only. UTC days, both included; without either, all time. */
    async customerTotals(query: { from?: string; to?: string }): Promise<CustomerTotals> {
      return customerTotalsSchema.parse(await read(queryPath("/v1/earn/customer-totals", query)));
    },
    async discovery(
      query: EarnDiscoveryQuery = {},
      signal?: AbortSignal
    ): Promise<EarnDiscoveryResponse> {
      return earnDiscoveryResponseSchema.parse(
        await read(queryPath("/v1/earn/discovery", query), { signal })
      );
    },
    async positions(
      query: EarnPositionsQuery = {},
      signal?: AbortSignal
    ): Promise<EarnPositionsResponse> {
      return earnPositionsResponseSchema.parse(
        await read(queryPath("/v1/earn/positions", query), { signal })
      );
    },
    async customers(
      query: EarnCustomersQuery,
      signal?: AbortSignal
    ): Promise<EarnCustomersResponse> {
      return earnCustomersResponseSchema.parse(
        await read(queryPath("/v1/earn/customers", query), { signal })
      );
    },
    async position(
      id: string,
      query: EarnPositionQuery = {},
      signal?: AbortSignal
    ): Promise<EarnCorePosition> {
      return earnCorePositionSchema.parse(
        await read(queryPath(`/v1/earn/positions/${encodeURIComponent(id)}`, query), { signal })
      );
    },
    deposit(
      intent: Omit<Extract<OperationIntent, { kind: "earn.deposit" }>, "kind">,
      idempotencyKey: string,
      signal?: AbortSignal
    ) {
      return mutate("/v1/earn/deposit", intent, idempotencyKey, signal);
    },
    withdraw(
      intent: Omit<Extract<OperationIntent, { kind: "earn.withdraw" }>, "kind">,
      idempotencyKey: string,
      signal?: AbortSignal
    ) {
      return mutate("/v1/earn/withdraw", intent, idempotencyKey, signal);
    },
    async operations(query: EarnOperationsQuery = {}, signal?: AbortSignal) {
      const page = operationsPage.parse(
        await read(queryPath("/v1/operations", query), {
          signal,
          headers: OPERATION_READ_HEADERS,
        })
      );
      // Keep display metadata outside the strict operation wire format.
      const { ownerWallets, ...result } = page;
      if (!ownerWallets) return result;
      return {
        ...result,
        operations: result.operations.map((operation) => {
          const activityWallet = ownerWallets[operation.id];
          return activityWallet ? { ...operation, activityWallet } : operation;
        }),
      };
    },
    async operation(id: string, signal?: AbortSignal): Promise<Operation> {
      return operationResponse.parse(
        await read(operationPath(id), { signal, headers: OPERATION_READ_HEADERS })
      ).operation;
    },
    submit(id: string, action: SubmitOperation, idempotencyKey: string, signal?: AbortSignal) {
      return mutate(operationPath(id, "/submit"), action, idempotencyKey, signal);
    },
    refresh(id: string, action: RefreshOperation, idempotencyKey: string, signal?: AbortSignal) {
      return mutate(operationPath(id, "/refresh"), action, idempotencyKey, signal);
    },
    cancel(id: string, idempotencyKey: string, signal?: AbortSignal) {
      return mutate(operationPath(id, "/cancel"), {}, idempotencyKey, signal);
    },
  };
}

/** The client has no provider-specific signing or financial state machine. */
export type EarnClient = ReturnType<typeof createEarnClient>;
