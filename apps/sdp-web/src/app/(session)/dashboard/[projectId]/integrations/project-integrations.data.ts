import type {
  CustodyIntegration,
  IntegrationDisplayState,
  Integrations,
} from "@sdp/types/integrations";
import type { KnownCustodyProvider } from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import { integrationDisplayState } from "./integration-display-state";

export interface DisplayedCustodyIntegration {
  integration: CustodyIntegration;
  state: IntegrationDisplayState;
}

/** The custody provider with the state the catalog lists it in, or null when the catalog does not list it. */
export function findCustodyIntegration(
  integrations: Integrations,
  provider: KnownCustodyProvider
): DisplayedCustodyIntegration | null {
  for (const integration of integrations.providers) {
    if (integration.family === "custody" && integration.provider === provider) {
      const state = integrationDisplayState(integration);
      return state === null ? null : { integration, state };
    }
  }
  return null;
}
