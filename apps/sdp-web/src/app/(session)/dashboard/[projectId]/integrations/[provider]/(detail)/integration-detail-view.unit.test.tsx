import {
  isModuleInReleaseChannel,
  SDP_RAMP_PROVIDER_MATURITY,
  type SdpReleaseChannel,
} from "@sdp/types/release-channels";
import { prerender } from "react-dom/static";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DisplayedCustodyIntegration } from "@/app/(session)/dashboard/[projectId]/integrations/project-integrations.data";
import {
  type CustodyConnectionListItem,
  summarizeProviderConnections,
} from "@/app/(session)/dashboard/[projectId]/wallets/connections/connections.data";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { SANDBOX_PROJECT } from "@/test/projects";
import { resetRequestProject, setPageRequest } from "@/test/request-project";
import { type CustodyConnectionsContext, IntegrationDetailView } from "./integration-detail-view";

vi.mock("next/headers", () => import("@/test/next-headers"));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock(
  "@/app/(session)/dashboard/[projectId]/wallets/connections/use-selected-project-name",
  () => ({ useSelectedProjectName: () => "Acme Payments" })
);

const PROJECT_PATH = `/dashboard/${SANDBOX_PROJECT.id}`;

function notConfigured(
  provider: DisplayedCustodyIntegration["integration"]["provider"]
): DisplayedCustodyIntegration {
  return {
    integration: {
      family: "custody",
      provider,
      modes: ["managed"],
      unavailableModes: [],
      setup: { status: "not_connected" },
    },
    state: { status: "not_configured", modes: ["managed"] },
  };
}

const PRIVY_CONNECTED: DisplayedCustodyIntegration = {
  integration: {
    family: "custody",
    provider: "privy",
    modes: ["managed", "byok"],
    unavailableModes: [],
    setup: { status: "connected", mode: "byok" },
  },
  state: { status: "connected", mode: "byok" },
};
const PRIVY_PROVIDED: DisplayedCustodyIntegration = {
  integration: { ...PRIVY_CONNECTED.integration, setup: { status: "provided" } },
  state: { status: "provided" },
};
const PARA_NOT_CONFIGURED = notConfigured("para");
const FIREBLOCKS_NOT_CONFIGURED = notConfigured("fireblocks");

function makeConnection(id: string, isRuntimeExecutionAllowed: boolean): CustodyConnectionListItem {
  return {
    id,
    provider: "privy",
    label: "Treasury signing",
    status: "active",
    isRuntimeExecutionAllowed,
    createdAt: "2026-08-10T09:00:00.000Z",
    activatedAt: "2026-08-10T09:05:00.000Z",
    lastCheck: { status: "success", at: "2026-08-10T09:05:00.000Z", failureCode: null },
    pendingWalletLabel: null,
  };
}

async function render({
  displayed,
  releaseChannel,
  canManageCustody,
  custodyConnections,
}: {
  displayed: DisplayedCustodyIntegration;
  releaseChannel: SdpReleaseChannel;
  canManageCustody: boolean;
  custodyConnections: CustodyConnectionsContext;
}): Promise<string> {
  vi.stubEnv("SDP_RELEASE_CHANNEL", releaseChannel);
  const { prelude } = await prerender(
    <I18nProvider locale="en" messages={getMessages("en")}>
      <IntegrationDetailView
        integration={displayed.integration}
        state={displayed.state}
        custodyConnections={custodyConnections}
        canManageCustody={canManageCustody}
      />
    </I18nProvider>
  );
  return new Response(prelude).text();
}

function renderWithoutConnections(
  displayed: DisplayedCustodyIntegration,
  canManageCustody: boolean
): Promise<string> {
  return render({
    displayed,
    releaseChannel: "experimental",
    canManageCustody,
    custodyConnections: null,
  });
}

function recordLine(markup: string, label: string): string | null {
  const match = new RegExp(`>${label}(?:(?!</dt>).)*</dt><dd[^>]*>(.*?)</dd>`).exec(markup);
  // The cell's text between its tags; markup is trusted render output, not sanitized input.
  return match ? match[1].split(/<[^>]+>/).join("") : null;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  resetRequestProject();
  setPageRequest(`${PROJECT_PATH}/integrations/privy`);
});

describe("IntegrationDetailView", () => {
  it("gives a connected custody provider without a connections list a manage action", async () => {
    const markup = await renderWithoutConnections(PRIVY_CONNECTED, true);
    expect(markup).toContain('data-state-band="ok"');
    expect(markup).toContain("Connected");
    expect(markup).toContain(`href="${PROJECT_PATH}/wallets"`);
    expect(markup).toContain("Manage");
  });

  it("routes a custody provider that is not configured into setup", async () => {
    const markup = await renderWithoutConnections(PARA_NOT_CONFIGURED, true);
    expect(markup).toContain('data-state-band="neutral"');
    expect(markup).toContain("Not configured");
    expect(markup).toContain("Configure");
    expect(markup).toContain(`${PROJECT_PATH}/wallets/setup?provider=para`);
  });

  it("offers no setup action to a member who cannot manage custody", async () => {
    const markup = await renderWithoutConnections(PARA_NOT_CONFIGURED, false);
    expect(markup).toContain("Not configured");
    expect(markup).not.toContain("/wallets/setup");
  });

  it("says a provider without self-service setup is set up by the deployment's operator", async () => {
    const markup = await renderWithoutConnections(PARA_NOT_CONFIGURED, true);
    expect(recordLine(markup, "Set up by")).toBe("Your SDP operator");
    expect(markup).toContain("Provisioned per deployment.");
  });

  it("puts the signing count in the band and the list below it, with no band action", async () => {
    const signing = makeConnection("conn_test_a91c", true);
    const markup = await render({
      displayed: PRIVY_CONNECTED,
      releaseChannel: "experimental",
      canManageCustody: true,
      custodyConnections: {
        result: { connections: [signing], pagination: { limit: 20, offset: 0, total: 2 } },
        filters: { page: 1 },
        summary: summarizeProviderConnections({
          connections: [signing, makeConnection("conn_test_b72d", false)],
          complete: true,
        }),
        walletsByConnection: {},
        walletsUnavailable: false,
      },
    });
    expect(markup).toContain("1 of 2 connections can sign in Acme Payments.");
    expect(markup).toContain('data-connection-id="conn_test_a91c"');
    expect(markup).not.toContain(`href="${PROJECT_PATH}/wallets"`);
  });

  it.each([
    [true, true],
    [false, false],
  ])(
    "offers Create wallet on a provided provider beside its connections only to a custody manager (%s)",
    async (canManageCustody, offered) => {
      const markup = await render({
        displayed: PRIVY_PROVIDED,
        releaseChannel: "experimental",
        canManageCustody,
        custodyConnections: "restricted",
      });
      expect(markup).toContain("Provided by SDP");
      expect(markup.includes(`${PROJECT_PATH}/wallets/setup?provider=privy`)).toBe(offered);
      expect(markup.includes("Create wallet")).toBe(offered);
    }
  );

  it("tells a viewer who cannot read connections why, without a band action", async () => {
    const markup = await render({
      displayed: PRIVY_CONNECTED,
      releaseChannel: "experimental",
      canManageCustody: false,
      custodyConnections: "restricted",
    });
    expect(markup).toContain("You can view connections in this project.");
    expect(markup).not.toContain("data-connection-id");
    expect(markup).not.toContain(`href="${PROJECT_PATH}/wallets"`);
  });

  it("shows only the facts that help choose a provider, leaving setup inputs to the setup flow", async () => {
    const markup = await renderWithoutConnections(PRIVY_CONNECTED, true);
    expect(recordLine(markup, "Family")).toBe("Custody");
    expect(recordLine(markup, "Kind")).toBe("API");
    expect(recordLine(markup, "Set up by")).toBe("You, with your Privy app");
    expect(recordLine(markup, "Resources")).toBe("View documentation");
    // Setup inputs and rows every provider shares are not details.
    expect(recordLine(markup, "App ID")).toBeNull();
    expect(recordLine(markup, "App secret")).toBeNull();
    expect(recordLine(markup, "Transaction signing")).toBeNull();
    expect(recordLine(markup, "Additional wallets")).toBeNull();
    // Privy creates more wallets after the first, so the single-wallet limit is not shown.
    expect(recordLine(markup, "Wallets")).toBeNull();
  });

  it("links the Fireblocks guide only where the channel runs its BYOK setup", async () => {
    const docsOn = async (releaseChannel: SdpReleaseChannel) =>
      /href="([^"]*)"[^>]*>View documentation</.exec(
        await render({
          displayed: FIREBLOCKS_NOT_CONFIGURED,
          releaseChannel,
          canManageCustody: true,
          custodyConnections: null,
        })
      )?.[1];

    expect(await docsOn("experimental")).toMatch(/\/wallet-operations\/fireblocks$/);
    // Beta runs Fireblocks BYOK too, so it links the guide.
    expect(await docsOn("beta")).toMatch(/\/wallet-operations\/fireblocks$/);
    // Stable runs no Fireblocks custody mode and does not publish the guide.
    expect(await docsOn("stable")).not.toMatch(/fireblocks/);
  });

  it("lists no use whose module the release channel leaves out", async () => {
    const labels = getMessages("en").DashboardCustody;
    const usesOn = async (releaseChannel: SdpReleaseChannel) => {
      const markup = await render({
        displayed: PRIVY_CONNECTED,
        releaseChannel,
        canManageCustody: true,
        custodyConnections: null,
      });
      const uses = recordLine(markup, "Used for");
      if (uses === null) throw new Error(`no uses on ${releaseChannel}`);
      return uses.split(", ");
    };

    expect(await usesOn("experimental")).toEqual(
      expect.arrayContaining([labels.issuance, labels.transfers, labels.compliance])
    );
    const stable = await usesOn("stable");
    expect(stable).toContain(labels.transfers);
    for (const [use, module] of [
      ["issuance", "issuance"],
      ["compliance", "issuance"],
    ] as const) {
      expect(stable.includes(labels[use]), use).toBe(
        isModuleInReleaseChannel("stable", module, SDP_RAMP_PROVIDER_MATURITY)
      );
    }
  });
});
