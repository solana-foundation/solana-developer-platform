import { z } from "zod";
import type { ApiErrorBody, DashboardData } from "@/types";
import { coreOperationSchema, type EarnOperation } from "./core-operation";

export class ApiError extends Error {
  readonly status: number;
  /** How long the server asked us to wait before asking again. */
  readonly retryAfterMs: number | undefined;

  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export function getDashboard(): Promise<DashboardData> {
  return request<DashboardData>("/api/dashboard");
}

/**
 * Read the named operations, for watching work in flight cheaply.
 *
 * @param ids - Operation IDs to read, at most 100.
 * @returns The ones the demo wallet owns, in SDP's order.
 */
export async function getOperations(
  ids: readonly string[]
): Promise<EarnOperation[]> {
  const query = new URLSearchParams({ ids: ids.join(",") });
  const data = await request<unknown>(`/api/operations?${query}`);
  return z.object({ operations: z.array(coreOperationSchema) }).parse(data)
    .operations;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // Resolve against the origin, not the document URL: a page opened as
  // user:pass@host keeps those credentials in its URL, and fetch refuses them.
  const response = await fetch(new URL(path, window.location.origin), {
    ...init,
    headers: {
      Accept: "application/json",
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  const payload = (await response.json().catch(() => null)) as
    | ({ data?: T } & ApiErrorBody)
    | null;

  if (!response.ok) {
    const retryAfter = Number(response.headers.get("retry-after"));
    throw new ApiError(
      response.status,
      payload?.error?.message ?? `Request failed with ${response.status}`,
      Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1_000
        : undefined
    );
  }
  if (!payload?.data)
    throw new Error("The demo server returned an invalid response");
  return payload.data;
}
