import { EARN_SHELF_PROVIDERS } from "@sdp/types/earn-shelf";
import { type Integration, integrationsSchemaFor } from "@sdp/types/integrations";
import { withOpenApi } from "./base";

const INTEGRATIONS_EXAMPLE_PROVIDERS = [
  {
    family: "custody",
    provider: "privy",
    modes: ["byok"],
    unavailableModes: [{ mode: "managed", reason: "custody_mode_not_allowed" }],
    setup: { status: "connected", mode: "byok" },
  },
  {
    family: "custody",
    provider: "fireblocks",
    modes: [],
    unavailableModes: [
      { mode: "managed", reason: "custody_mode_not_allowed" },
      { mode: "byok", reason: "provider_not_entitled" },
    ],
    setup: { status: "not_connected" },
  },
  { family: "ramps", provider: "moonpay", available: false, reason: "provider_not_entitled" },
  { family: "earn", provider: "kamino", available: true },
  { family: "rpc", provider: "helius", available: true },
] as const satisfies readonly Integration[];

/**
 * The public document prunes families outside its release channel and names
 * only the Earn providers on the Earn shelf, the only ones the API lists.
 */
export const integrationsResponseSchema = withOpenApi(integrationsSchemaFor(EARN_SHELF_PROVIDERS), {
  description:
    "Custody setup is `connected` for an active BYOK connection, `provided` for managed custody, or `not_connected`. Production requires BYOK. Check `unavailableModes` or `reason` for restrictions. RPC providers appear in failover order.",
  example: { environment: "production", providers: INTEGRATIONS_EXAMPLE_PROVIDERS },
});
