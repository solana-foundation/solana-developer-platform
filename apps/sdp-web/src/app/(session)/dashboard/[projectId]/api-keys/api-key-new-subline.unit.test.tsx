// @vitest-environment jsdom

import type { SdpEnvironment } from "@sdp/types/api-keys";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EnglishI18n } from "@/test/i18n";
import { NewApiKeySubline } from "./api-key-new-subline";

const workspace = vi.hoisted((): { sdpEnvironment: SdpEnvironment } => ({
  sdpEnvironment: "sandbox",
}));

vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useDashboardWorkspace: () => workspace,
}));

afterEach(() => {
  cleanup();
});

describe("NewApiKeySubline", () => {
  it.each<[SdpEnvironment, string]>([
    ["production", "For Production on mainnet."],
    ["sandbox", "For Sandbox on devnet."],
  ])("names the %s Project's environment and network", (environment, subline) => {
    workspace.sdpEnvironment = environment;
    const { container } = render(
      <EnglishI18n>
        <NewApiKeySubline />
      </EnglishI18n>
    );
    expect(container.textContent).toBe(subline);
  });
});
