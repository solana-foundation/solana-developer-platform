import {
  ACTIVITY_SCOPES,
  UNIFIED_TRANSACTION_MODULE_CONTRACTS,
  UNIFIED_TRANSACTION_STATUSES,
  type UnifiedTransactionModule,
} from "@sdp/types/unified-transactions";
import { z } from "zod";

/** Rows per page the list offers; 25 is the default and carries no URL param. */
export const TRANSACTION_PAGE_SIZES = [10, 25, 50, 100] as const;
export const DEFAULT_TRANSACTION_PAGE_SIZE = 25;

const rawFiltersSchema = z.object({
  scope: z.enum(ACTIVITY_SCOPES).optional().catch(undefined),
  module: z.string().optional().catch(undefined),
  pageSize: z.coerce
    .number()
    .refine((value) => TRANSACTION_PAGE_SIZES.some((size) => size === value))
    .optional()
    .catch(undefined),
  kind: z.string().trim().min(1).optional().catch(undefined),
  status: z.enum(UNIFIED_TRANSACTION_STATUSES).optional().catch(undefined),
  custodyWalletId: z.string().trim().max(128).min(1).optional().catch(undefined),
  counterpartyId: z.string().trim().max(128).min(1).optional().catch(undefined),
  token: z.string().trim().max(128).min(1).optional().catch(undefined),
  search: z.string().trim().max(200).min(3).optional().catch(undefined),
  from: z.iso.date().optional().catch(undefined),
  to: z.iso.date().optional().catch(undefined),
  cursor: z.string().min(1).optional().catch(undefined),
  cursors: z.string().optional().catch(undefined),
});

export type TransactionFilters = Omit<z.infer<typeof rawFiltersSchema>, "module" | "cursors"> & {
  module?: UnifiedTransactionModule;
  cursors: string[];
};

type RawSearchParams = Record<string, string | string[] | undefined>;

function scalar(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

/**
 * Narrows a raw `?module=` value to a transaction module, so the workspace and
 * this parser interpret the param identically.
 *
 * @param value - The raw module value, if any.
 * @param modules - The modules the dashboard shows (`enabledTransactionModules`).
 * @returns The matching module, or undefined for an absent value or a module not shown.
 */
export function parseTransactionModule(
  value: string | null | undefined,
  modules: readonly UnifiedTransactionModule[]
): UnifiedTransactionModule | undefined {
  return modules.find((candidate) => candidate === value);
}

export function parseTransactionFilters(
  searchParams: RawSearchParams,
  modules: readonly UnifiedTransactionModule[]
): TransactionFilters {
  const parsed = rawFiltersSchema.parse(
    Object.fromEntries(Object.entries(searchParams).map(([key, value]) => [key, scalar(value)]))
  );
  const { module: requested, kind, pageSize, cursors: rawCursors, ...fields } = parsed;
  const rest = {
    ...fields,
    ...(pageSize === undefined || pageSize === DEFAULT_TRANSACTION_PAGE_SIZE ? {} : { pageSize }),
  };
  const cursors = rawCursors === undefined || rawCursors === "" ? [] : rawCursors.split(",");
  const module = parseTransactionModule(requested, modules);
  if (module !== undefined) {
    // Only the module's own kinds narrow it: another module's kind (a link from All) is dropped.
    const ownKind = UNIFIED_TRANSACTION_MODULE_CONTRACTS[module].kinds.some(
      (candidate) => candidate === kind
    );
    if (ownKind) return { ...rest, module, kind, cursors };
    return { ...rest, module, cursors };
  }
  // A kind belongs to its module (the API refuses one without it), so All never carries one.
  if (requested === undefined) return { ...rest, cursors };
  // The link named a module that is hidden or unknown: open All from its first page, since that
  // module's cursor would skip newer transactions on All.
  const { cursor: _discardedCursor, ...unpaged } = rest;
  return { ...unpaged, cursors: [] };
}

const TRANSACTION_URL_PARAM_KEYS = [
  "scope",
  "kind",
  "status",
  "custodyWalletId",
  "counterpartyId",
  "token",
  "search",
  "from",
  "to",
  "cursor",
] as const satisfies readonly (keyof Omit<TransactionFilters, "module" | "cursors">)[];

/**
 * Every URL param the transactions page owns, shaped for a shallow history
 * update: present filters carry their value and absent ones are null, so a
 * replaced filter set never leaves a stale param behind.
 *
 * @param filters - The filter set the URL should reflect.
 * @returns Param updates for `replaceDashboardSearchParams`.
 */
export function toTransactionUrlUpdates(
  filters: TransactionFilters
): Record<string, string | null> {
  return {
    module: filters.module === undefined ? null : filters.module,
    pageSize:
      filters.pageSize === undefined || filters.pageSize === DEFAULT_TRANSACTION_PAGE_SIZE
        ? null
        : String(filters.pageSize),
    ...Object.fromEntries(
      TRANSACTION_URL_PARAM_KEYS.map((key) => [
        key,
        filters[key] === undefined ? null : filters[key],
      ])
    ),
    cursors: filters.cursors.length === 0 ? null : filters.cursors.join(","),
  };
}

export function serializeTransactionFilters(filters: TransactionFilters): URLSearchParams {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(toTransactionUrlUpdates(filters))) {
    if (value !== null) query.set(key, value);
  }
  return query;
}

export function toTransactionsApiQuery(
  filters: TransactionFilters,
  limit: number
): URLSearchParams {
  const query = new URLSearchParams({ limit: String(limit) });
  const values = {
    scope: filters.scope ?? "organization",
    module: filters.module,
    kind: filters.kind,
    status: filters.status,
    custodyWalletId: filters.custodyWalletId,
    counterpartyId: filters.counterpartyId,
    token: filters.token,
    search: filters.search,
    // A URL date means a UTC reporting day, identical in the table and CSV export.
    createdAtFrom: filters.from === undefined ? undefined : `${filters.from}T00:00:00.000Z`,
    createdAtTo: filters.to === undefined ? undefined : `${filters.to}T23:59:59.999Z`,
    cursor: filters.cursor,
  };
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) query.set(key, value);
  }
  return query;
}
