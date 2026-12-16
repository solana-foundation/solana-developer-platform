import type { SafeProxyCaller } from "@sdp/types/safe-proxy";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import { z } from "zod";

export const digits = z.string().regex(/^[0-9]{1,100}$/);
export const token = z.string().regex(/^[A-Za-z0-9_-]{1,255}$/);

export const ENDPOINT_RESOURCE_NAMES = [
  "wallet",
  "vault",
  "asset",
  "transaction",
  "externalTxId",
] as const;
export type EndpointResourceName = (typeof ENDPOINT_RESOURCE_NAMES)[number];
export const endpointResourceNameSchema = z.enum(ENDPOINT_RESOURCE_NAMES);

export type EndpointResource = Readonly<Partial<Record<EndpointResourceName, string>>>;

/** Keep provider asset identifiers from the transfer body out of the audit resource. */
export type EndpointBody = EndpointResource & { transferAssetId?: string };

export interface AllowedEndpoint {
  method: "GET" | "POST";
  path: string;
  parameters: Readonly<Partial<Record<EndpointResourceName, z.ZodType<string>>>>;
  query: readonly string[];
  callers: readonly [SafeProxyCaller, ...SafeProxyCaller[]];
  requestHeaders: readonly string[];
  body?: z.ZodType<EndpointBody>;
}

export interface ProviderDeclaration {
  hosts: Readonly<Record<SolanaCluster, string | null>>;
  endpoints: readonly AllowedEndpoint[];
}
