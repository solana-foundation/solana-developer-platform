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
      { mode: "byok", reason: "custody_provider_not_in_release_channel" },
    ],
    setup: { status: "not_connected" },
  },
  { family: "compliance", provider: "range", available: true },
  { family: "ramps", provider: "moonpay", available: false, reason: "provider_not_entitled" },
  { family: "earn", provider: "kamino", available: true },
  { family: "rpc", provider: "helius", available: true },
] as const satisfies readonly Integration[];

/**
 * The public document prunes families outside its release channel and names
 * only the Earn providers on the Earn shelf, the only ones the API lists.
 */
export const integrationsResponseSchema = withOpenApi(integrationsSchemaFor(EARN_SHELF_PROVIDERS), {
  description: `Every provider this deployment's release channel publishes for your environment. A provider the channel leaves out is omitted, and so is an Earn provider SDP does not offer, matching this document. Custody entries list the custody modes you can set the provider up in (empty when none) in \`modes\`, each refused mode with the first failed check in \`unavailableModes\`, and in \`setup\` how the provider reaches you: \`connected\` while you hold an active BYOK Connection, otherwise \`provided\` when SDP supplies it as Managed custody with nothing to set up, else \`not_connected\`. Every other provider entry carries \`available\`, plus \`reason\` naming the first failed check when unavailable. A provider is available only when the deployment's release channel includes it, SDP currently offers it, your organization is entitled to it, and the deployment holds its credentials for your environment. Custody \`modes\` include \`managed\` only in the Sandbox environment on a deployment that holds the provider's credentials; \`byok\` runs on your organization's own credentials and is the only mode Production can use. RPC entries are the managed RPC pool SDP supplies, in failover order.`,
  example: { environment: "production", providers: INTEGRATIONS_EXAMPLE_PROVIDERS },
});
