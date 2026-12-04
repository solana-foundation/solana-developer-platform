import { z } from "zod";
import { SDP_ENVIRONMENTS } from "./api-keys";
import { PROVIDER_MODES } from "./custody";
import {
  complianceProviderAvailabilityEntrySchema,
  custodyProviderAvailabilityEntrySchema,
  EARN_PROVIDERS,
  type EarnProviderId,
  earnProviderAvailabilityEntrySchemaFor,
  rampProviderAvailabilityEntrySchema,
} from "./provider-access";
import { MANAGED_RPC_PROVIDERS } from "./rpc";

/**
 * How the provider reaches the caller's project. `connected`: the project holds
 * an active Connection and may still use BYOK. `provided`: otherwise, SDP
 * supplies the provider as Managed custody and there is nothing to set up.
 * `not_connected`: neither.
 */
export const custodySetupSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("connected"), mode: z.enum(PROVIDER_MODES) }),
  z.object({ status: z.literal("provided") }),
  z.object({ status: z.literal("not_connected") }),
]);
export type CustodySetup = z.infer<typeof custodySetupSchema>;

/** SDP supplies the managed RPC pool; there is nothing to set up. */
const rpcIntegrationSchema = z.object({
  family: z.literal("rpc"),
  provider: z.enum(MANAGED_RPC_PROVIDERS).exclude(["default"]),
  available: z.literal(true),
});

/**
 * One provider the caller's environment knows about: its provider availability
 * entry, plus the custody setup for custody providers and the managed RPC pool
 * in failover order. Earn entries name only `earnProviders`.
 */
function integrationSchemaFor(earnProviders: readonly EarnProviderId[]) {
  return z.discriminatedUnion("family", [
    custodyProviderAvailabilityEntrySchema.extend({ setup: custodySetupSchema }),
    complianceProviderAvailabilityEntrySchema,
    rampProviderAvailabilityEntrySchema,
    earnProviderAvailabilityEntrySchemaFor(earnProviders),
    rpcIntegrationSchema,
  ]);
}

/**
 * `GET /v1/integrations` with Earn entries naming only `earnProviders`. The
 * public document passes the Earn shelf's providers (`EARN_SHELF_PROVIDERS`),
 * the only ones the API lists.
 *
 * @param earnProviders - The Earn providers an Earn entry may name.
 * @returns The response schema.
 */
export function integrationsSchemaFor(earnProviders: readonly EarnProviderId[]) {
  return z.object({
    environment: z.enum(SDP_ENVIRONMENTS),
    providers: z.array(integrationSchemaFor(earnProviders)),
  });
}

export const integrationSchema = integrationSchemaFor(EARN_PROVIDERS);
export type Integration = z.infer<typeof integrationSchema>;
export type IntegrationFamily = Integration["family"];
export type CustodyIntegration = Extract<Integration, { family: "custody" }>;

/**
 * `GET /v1/integrations`: every provider the deployment's release channel
 * publishes for the caller's environment, in family order (custody,
 * compliance, ramps, earn, rpc) and each family's provider order. Earn lists
 * only the providers on the Earn shelf, but this schema accepts every
 * registered one, so a client parses an API built from an older or newer shelf.
 */
export const integrationsSchema = integrationsSchemaFor(EARN_PROVIDERS);
export type Integrations = z.infer<typeof integrationsSchema>;

const integrationModeSchema = z.enum(PROVIDER_MODES);

/**
 * What the dashboard's integrations pages show for a provider: one the project
 * can set up in `modes`, one SDP supplies, or one the project has set up in
 * `mode`.
 */
export const integrationDisplayStateSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("not_configured"),
    modes: z.tuple([integrationModeSchema], integrationModeSchema).readonly(),
  }),
  z.object({ status: z.literal("provided") }),
  z.object({ status: z.literal("connected"), mode: integrationModeSchema }),
]);
export type IntegrationDisplayState = z.infer<typeof integrationDisplayStateSchema>;
export type IntegrationDisplayStatus = IntegrationDisplayState["status"];

/** Whether the project sets an integration in each status up itself; SDP supplies a provided one. */
export const INTEGRATION_DISPLAY_STATUS_CONFIGURABLE = {
  not_configured: true,
  provided: false,
  connected: true,
} as const satisfies Record<IntegrationDisplayStatus, boolean>;

export function isConfigurableIntegrationDisplayState(state: IntegrationDisplayState): boolean {
  return INTEGRATION_DISPLAY_STATUS_CONFIGURABLE[state.status];
}
