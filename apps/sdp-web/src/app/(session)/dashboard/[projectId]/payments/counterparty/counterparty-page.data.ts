import {
  COUNTERPARTY_ENTITY_TYPES,
  type Counterparty,
  type CounterpartyResponse,
  type ListCounterpartiesResponse,
} from "@sdp/types/counterparties";
import type { PaginatedResponse } from "@sdp/types/pagination";
import type { CounterpartyAccountSummary } from "@sdp/types/payments";
import { z } from "zod";
import { dashboardRequest } from "@/lib/dashboard-fetch";
import type { SdpApiClient } from "@/lib/sdp-api";

const COUNTERPARTY_PAGE_SIZE = 10;

export async function fetchCounterparties(
  request: SdpApiClient["request"],
  options: { page?: number; pageSize?: number } = {}
): Promise<PaginatedResponse<Counterparty>> {
  const page = options.page ?? 1;
  const pageSize = options.pageSize ?? COUNTERPARTY_PAGE_SIZE;
  try {
    const response = await request(
      `/v1/counterparties?${new URLSearchParams({
        page: String(page),
        pageSize: String(pageSize),
      }).toString()}`
    );
    if (!response.ok) {
      const body = await response.text();
      return { ok: false, data: [], total: 0, error: body };
    }
    const json = (await response.json()) as { data?: ListCounterpartiesResponse };
    return {
      ok: true,
      data: json.data?.counterparties ?? [],
      total: json.data?.total ?? 0,
    };
  } catch (error) {
    return {
      ok: false,
      data: [],
      total: 0,
      ...(error instanceof Error ? { error: error.message } : {}),
    };
  }
}

/**
 * One counterparty read that tells a missing record from a failed read: the API answers 404 for
 * an archived counterparty as for one that never existed, so a record something still points at
 * (a recurring payment's recipient) is `missing` because it was archived (HOO-2634).
 */
export type CounterpartyLookup =
  | { kind: "found"; counterparty: Counterparty }
  | { kind: "missing" }
  | { kind: "failed" };

export async function lookupCounterparty(
  request: SdpApiClient["request"],
  counterpartyId: string
): Promise<CounterpartyLookup> {
  try {
    const response = await request(`/v1/counterparties/${encodeURIComponent(counterpartyId)}`);
    if (response.status === 404) {
      return { kind: "missing" };
    }
    if (!response.ok) {
      return { kind: "failed" };
    }

    const json = (await response.json()) as { data?: CounterpartyResponse };
    const counterparty = json.data?.counterparty;
    return counterparty ? { kind: "found", counterparty } : { kind: "failed" };
  } catch {
    return { kind: "failed" };
  }
}

export async function fetchCounterparty(
  request: SdpApiClient["request"],
  counterpartyId: string
): Promise<Counterparty | null> {
  const lookup = await lookupCounterparty(request, counterpartyId);
  return lookup.kind === "found" ? lookup.counterparty : null;
}

/** The most contacts the Contact list loads for local search and filtering. */
const CONTACT_DIRECTORY_CAP = 500;
/** The most saved addresses the Contact list loads for its Address column and address search. */
const CONTACT_ADDRESSES_CAP = CONTACT_DIRECTORY_CAP * 2;
const DIRECTORY_PAGE_SIZE = 100;

const directoryCounterpartySchema = z.object({
  id: z.string(),
  displayName: z.string(),
  entityType: z.enum(COUNTERPARTY_ENTITY_TYPES),
  externalId: z.string().nullable(),
  createdAt: z.string(),
}) satisfies z.ZodType<
  Pick<Counterparty, "id" | "displayName" | "entityType" | "externalId" | "createdAt">
>;

/** A Contact list row: what the list shows and searches of a contact. */
export type DirectoryCounterparty = z.infer<typeof directoryCounterpartySchema>;

const directoryPageSchema = z.object({
  data: z.object({ counterparties: z.array(directoryCounterpartySchema), total: z.number() }),
});

const directoryAddressSchema = z.object({
  counterpartyId: z.string(),
  address: z.string(),
}) satisfies z.ZodType<Pick<CounterpartyAccountSummary, "counterpartyId" | "address">>;

export type DirectoryAddress = z.infer<typeof directoryAddressSchema>;

const directoryAddressesPageSchema = z.object({
  data: z.object({ accounts: z.array(directoryAddressSchema), total: z.number() }),
});

/**
 * The project's saved addresses as the Contact list read them. `total` is the project's full
 * account count, so the list can say when the cap left some unloaded. A `failed` read keeps the
 * pages read before the failure, and the list says the rest could not be loaded.
 */
export type DirectoryAddresses =
  | { status: "read"; accounts: DirectoryAddress[]; total: number }
  | { status: "failed"; accounts: DirectoryAddress[]; total: number };

/** The Contact list's one read: the directory up to its cap, and the saved addresses. */
export interface CounterpartyDirectory {
  counterparties: DirectoryCounterparty[];
  /** The directory's full size; more than `counterparties.length` when the read was capped. */
  total: number;
  addresses: DirectoryAddresses;
}

/**
 * Sends one page request of the directory read: to the API from the server, through the
 * dashboard's proxy from the browser. Both read the same pages and parse them alike.
 */
type DirectoryPageRequest = (
  resource: "counterparties" | "accounts",
  query: URLSearchParams
) => Promise<Response>;

function directoryPageQuery(page: number): URLSearchParams {
  return new URLSearchParams({ page: String(page), pageSize: String(DIRECTORY_PAGE_SIZE) });
}

async function readDirectoryPage(
  send: DirectoryPageRequest,
  page: number
): Promise<z.infer<typeof directoryPageSchema>["data"]> {
  const response = await send("counterparties", directoryPageQuery(page));
  if (!response.ok) {
    throw new Error(`Contacts read failed (${response.status}): ${await response.text()}`);
  }
  return directoryPageSchema.parse(await response.json()).data;
}

/**
 * Every counterparty up to the cap, read in pages of 100. The list API has no search or type
 * filter, so the Contact list loads the directory once and searches it locally.
 */
async function readDirectoryCounterparties(
  send: DirectoryPageRequest
): Promise<Pick<CounterpartyDirectory, "counterparties" | "total">> {
  const first = await readDirectoryPage(send, 1);
  const pages = Math.ceil(Math.min(first.total, CONTACT_DIRECTORY_CAP) / DIRECTORY_PAGE_SIZE);
  const rest = await Promise.all(
    Array.from({ length: Math.max(0, pages - 1) }, (_, index) => readDirectoryPage(send, index + 2))
  );
  // The pages are offsets into a list ordered by creation time alone, so a contact created in
  // the same instant as its neighbour can land on two pages; keep the first copy.
  const seen = new Set<string>();
  const counterparties = [first, ...rest]
    .flatMap((page) => page.counterparties)
    .filter((counterparty) => {
      if (seen.has(counterparty.id)) return false;
      seen.add(counterparty.id);
      return true;
    });
  return { counterparties: counterparties.slice(0, CONTACT_DIRECTORY_CAP), total: first.total };
}

/** The project's saved Solana addresses across every counterparty, one page at a time. */
async function readDirectoryAddresses(send: DirectoryPageRequest): Promise<DirectoryAddresses> {
  const accounts: DirectoryAddress[] = [];
  let total = 0;
  for (let page = 1; accounts.length < CONTACT_ADDRESSES_CAP; page += 1) {
    let body: unknown;
    try {
      const response = await send("accounts", directoryPageQuery(page));
      if (!response.ok) return { status: "failed", accounts, total };
      body = await response.json();
    } catch {
      // The request or its body never arrived: the addresses read so far stay, and the list says
      // the rest could not be loaded. A body that arrives but breaks the schema still throws below.
      return { status: "failed", accounts, total };
    }
    const { data } = directoryAddressesPageSchema.parse(body);
    total = data.total;
    accounts.push(...data.accounts);
    if (data.accounts.length < DIRECTORY_PAGE_SIZE || accounts.length >= total) break;
  }
  return {
    status: "read",
    accounts: accounts.slice(0, CONTACT_ADDRESSES_CAP),
    total: Math.max(total, accounts.length),
  };
}

async function readDirectory(send: DirectoryPageRequest): Promise<CounterpartyDirectory> {
  const [directory, addresses] = await Promise.all([
    readDirectoryCounterparties(send),
    readDirectoryAddresses(send),
  ]);
  return { ...directory, addresses };
}

/**
 * The Contact list's read on the server, for the page to seed: it resolves to exactly what
 * {@link fetchCounterpartyDirectoryFromBrowser} does, and rejects when the directory cannot be
 * read.
 */
export function readCounterpartyDirectory(
  request: SdpApiClient["request"]
): Promise<CounterpartyDirectory> {
  return readDirectory((resource, query) =>
    request(
      resource === "counterparties"
        ? `/v1/counterparties?${query.toString()}`
        : `/v1/counterparties/accounts?${query.toString()}`
    )
  );
}

/** The Contact list's read from the browser, through the dashboard's proxy. */
export function fetchCounterpartyDirectoryFromBrowser(): Promise<CounterpartyDirectory> {
  return readDirectory((resource, query) =>
    dashboardRequest(
      resource === "counterparties"
        ? `/api/dashboard/counterparty?${query.toString()}`
        : `/api/dashboard/counterparty/accounts?${query.toString()}`,
      { method: "GET", cache: "no-store" }
    )
  );
}
