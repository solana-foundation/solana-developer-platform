// @vitest-environment jsdom

import { isByokCustodyProvider } from "@sdp/types/custody";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as csrActions from "@/app/(session)/dashboard/[projectId]/wallets/setup/fireblocks-csr-actions";
import { dashboardDataResponse } from "@/test/dashboard-fetch";
import { dashboardRouter, resetDashboardNavigation } from "@/test/dashboard-navigation";
import { EnglishI18n } from "@/test/i18n";
import { setPageRequest } from "@/test/request-project";
import { FreshSWRCache } from "@/test/swr";

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("next/headers", () => import("@/test/next-headers"));
vi.mock("next/cache", () => import("@/test/next-cache"));
vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ orgId: "org_test", getToken: async () => "test-token" }),
}));

import { ConnectionCredentialsSection } from "./connection-credentials-section";
import type { CustodyCredentialLifecycle } from "./connection-detail.data";
import { type RotationState, rotatableLifecycle } from "./credential-actions";
import { RotateCredentialsModal } from "./rotate-credentials-modal";

beforeEach(() => {
  vi.spyOn(csrActions, "generateFireblocksCsrAction");
  vi.spyOn(csrActions, "loadFireblocksVaultsAction").mockResolvedValue({
    status: "success",
    vaults: [{ id: "0", name: "Treasury", hasSolanaWallet: true }],
    nextCursor: null,
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetDashboardNavigation();
});

const lifecycle: CustodyCredentialLifecycle = {
  providerCredential: {
    id: "pcred_original",
    provider: "privy",
    label: "Privy production app",
    scope: "project",
    projectId: "prj_1",
    status: "active",
    createdAt: "2026-09-09T14:20:00.000Z",
    displayMetadata: { appIdSuffix: "9f2a" },
    source: "stored",
  },
  rotationCandidate: null,
  impact: {
    projects: [{ id: "prj_1", name: "Acme Payments" }],
    connections: [{ id: "cconn_1", projectId: "prj_1", status: "active" }],
  },
  rollback: null,
};

function modal(
  onClose: (preserveAttempt: boolean) => void,
  currentLifecycle = lifecycle,
  canRotate = true
) {
  const provider = currentLifecycle.providerCredential.provider;
  if (!isByokCustodyProvider(provider)) throw new Error("Expected BYOK fixture");
  return (
    <EnglishI18n>
      <FreshSWRCache>
        <RotateCredentialsModal
          isOpen
          onClose={onClose}
          lifecycle={currentLifecycle}
          provider={provider}
          connectionId="cconn_1"
          canRotate={canRotate}
        />
      </FreshSWRCache>
    </EnglishI18n>
  );
}

function RotationHost({
  lifecycle: currentLifecycle,
}: {
  lifecycle: CustodyCredentialLifecycle | "restricted" | null;
}) {
  const [rotation, setRotation] = useState<RotationState>({ lifecycle: null, open: false });
  const rotatable = rotatableLifecycle(currentLifecycle, true, rotation);
  return (
    <>
      {rotatable ? (
        <button type="button" onClick={() => setRotation({ lifecycle: rotatable, open: true })}>
          Rotate secret
        </button>
      ) : null}
      <ConnectionCredentialsSection
        lifecycle={currentLifecycle}
        connection={{
          id: "cconn_1",
          provider: "privy",
          label: "Production signing",
          status: "active",
          completion: null,
          canComplete: false,
          canReplaceCredentials: false,
          canCancel: false,
        }}
        provider="privy"
        canManageCustody
        rotation={rotation}
        onRotationChange={setRotation}
      />
    </>
  );
}

function section(currentLifecycle: CustodyCredentialLifecycle | "restricted" | null) {
  return (
    <EnglishI18n>
      <RotationHost lifecycle={currentLifecycle} />
    </EnglishI18n>
  );
}

function mockApi() {
  setPageRequest("/dashboard/prj_test_sandbox/integrations/privy/connections/cconn_1");
  vi.stubEnv("SDP_API_BASE_URL", "https://api.example.test");
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  const rotation = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url) === "/api/dashboard/custody/setup")
        return dashboardDataResponse(200, { egressAddresses: ["192.0.2.10"] });
      if (String(url).endsWith("/rotate")) {
        return rotation(String(url), init);
      }
      // Fireblocks' fields read the Project's pending registration through the dashboard route.
      if (String(url) === "/api/dashboard/fireblocks/csr") {
        return dashboardDataResponse(200, {
          csr: {
            id: "fbcsr_11111111-1111-4111-8111-111111111111",
            csrPem: "public-csr",
            expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
          },
        });
      }
      throw new Error(`Unexpected API request: ${url}`);
    })
  );
  return rotation;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The rotate request the page sent `index`th, as sdp-api receives it. */
function sentRotation(rotation: ReturnType<typeof mockApi>, index: number) {
  const call = rotation.mock.calls[index];
  if (call === undefined) throw new Error(`No rotate request #${index + 1}`);
  const [url, init] = call;
  if (init === undefined) throw new Error("A rotate request always sends a RequestInit");
  return {
    url,
    idempotencyKey: new Headers(init.headers).get("Idempotency-Key"),
    body: init.body,
  };
}

async function submitCredentials(appSecret = "test-app-secret") {
  await userEvent.type(screen.getByLabelText("App ID"), "test-app-id");
  await userEvent.type(screen.getByLabelText("New Privy app secret"), appSecret);
  await userEvent.click(screen.getByRole("button", { name: "Rotate for 1 connections" }));
}

describe("rotation recovery", () => {
  it.each([408, 429, 503, "transport", "retry_unknown"])(
    "retries %s with the original fields, key and credential after props refresh",
    async (outcome) => {
      const rotation = mockApi();
      if (outcome === "transport") {
        rotation.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      } else {
        rotation.mockResolvedValueOnce(
          typeof outcome === "number"
            ? Response.json({ error: { message: "Timed out" } }, { status: outcome })
            : Response.json({
                data: {
                  providerCredential: { id: "pcred_candidate" },
                  rotation: { status: outcome },
                },
              })
        );
      }
      rotation.mockResolvedValueOnce(
        Response.json({
          data: { providerCredential: { id: "pcred_new" }, rotation: { status: "success" } },
        })
      );
      const onClose = vi.fn();
      const view = render(modal(onClose));
      expect(screen.getByRole("button", { name: "Show outbound IP addresses" })).toBeTruthy();
      await submitCredentials();
      await waitFor(() => expect(dashboardRouter.refresh).toHaveBeenCalledTimes(1));

      view.rerender(
        modal(onClose, {
          ...lifecycle,
          providerCredential: { ...lifecycle.providerCredential, id: "pcred_new" },
        })
      );
      expect(screen.getByLabelText("App ID")).toHaveProperty("disabled", true);
      expect(screen.getByLabelText("New Privy app secret")).toHaveProperty("disabled", true);
      expect(screen.getByRole("button", { name: "Close" })).toHaveProperty("disabled", false);
      expect(onClose).not.toHaveBeenCalled();

      await userEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(rotation).toHaveBeenCalledTimes(2);
      const first = sentRotation(rotation, 0);
      expect(first).toEqual({
        url: "https://api.example.test/internal/dashboard/custody/provider-credentials/pcred_original/rotate",
        idempotencyKey: expect.stringMatching(UUID),
        body: JSON.stringify({
          provider: "privy",
          fields: { appId: "test-app-id", appSecret: "test-app-secret" },
        }),
      });
      // The retry is the same request under the same key, so the API replays the first answer.
      expect(sentRotation(rotation, 1)).toEqual(first);
      expect(screen.getByLabelText("New Privy app secret")).toHaveProperty("value", "");
    }
  );

  it.each([null, "restricted"] as const)(
    "keeps an unresolved rotation open when refreshed lifecycle is %s",
    async (unavailableLifecycle) => {
      const rotation = mockApi();
      rotation.mockResolvedValueOnce(
        Response.json({ error: { message: "Timed out" } }, { status: 503 })
      );
      rotation.mockResolvedValueOnce(
        Response.json({
          data: { providerCredential: { id: "pcred_new" }, rotation: { status: "success" } },
        })
      );
      const view = render(section(lifecycle));
      await userEvent.click(screen.getByRole("button", { name: "Rotate secret" }));
      await submitCredentials();
      await waitFor(() => expect(dashboardRouter.refresh).toHaveBeenCalledTimes(1));

      view.rerender(section(unavailableLifecycle));
      expect(screen.getByRole("dialog", { name: "Rotate credentials" })).toBeTruthy();
      view.rerender(
        section({
          ...lifecycle,
          providerCredential: { ...lifecycle.providerCredential, status: "retired" },
        })
      );
      await userEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(rotation).toHaveBeenCalledTimes(2);
      expect(sentRotation(rotation, 1)).toEqual(sentRotation(rotation, 0));
    }
  );

  it.each([400, 403, "failed"])(
    "starts a corrected intent with a new key only after %s refusal",
    async (outcome) => {
      const rotation = mockApi();
      rotation.mockResolvedValueOnce(
        typeof outcome === "number"
          ? Response.json({ error: { message: "Invalid credentials" } }, { status: outcome })
          : Response.json({
              data: {
                providerCredential: { id: "pcred_candidate" },
                rotation: { status: outcome, code: "invalid_credentials" },
              },
            })
      );
      rotation.mockResolvedValueOnce(
        Response.json({
          data: { providerCredential: { id: "pcred_new" }, rotation: { status: "success" } },
        })
      );
      const onClose = vi.fn();
      render(modal(onClose));
      await submitCredentials();
      await waitFor(() => expect(dashboardRouter.refresh).toHaveBeenCalledTimes(1));
      expect(screen.getByLabelText("New Privy app secret")).toHaveProperty("value", "");
      expect(screen.getByLabelText("New Privy app secret")).toHaveProperty("disabled", false);
      expect(screen.getByRole("button", { name: "Cancel" })).toHaveProperty("disabled", false);
      expect(onClose).not.toHaveBeenCalled();

      await userEvent.type(screen.getByLabelText("New Privy app secret"), "corrected-secret");
      await userEvent.click(screen.getByRole("button", { name: "Rotate for 1 connections" }));
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(rotation).toHaveBeenCalledTimes(2);
      const original = sentRotation(rotation, 0);
      const corrected = sentRotation(rotation, 1);
      expect(corrected).toEqual({
        url: original.url,
        idempotencyKey: expect.stringMatching(UUID),
        body: JSON.stringify({
          provider: "privy",
          fields: { appId: "test-app-id", appSecret: "corrected-secret" },
        }),
      });
      expect(corrected.idempotencyKey).not.toBe(original.idempotencyKey);
    }
  );

  it("blocks editing and closing while the first rotation is in flight", async () => {
    const rotation = mockApi();
    const pendingRotation = Promise.withResolvers<Response>();
    rotation.mockReturnValueOnce(pendingRotation.promise);
    const onClose = vi.fn();
    render(modal(onClose));
    await submitCredentials();
    await waitFor(() => expect(rotation).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText("App ID")).toHaveProperty("disabled", true);
    expect(screen.getByLabelText("New Privy app secret")).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Close" })).toHaveProperty("disabled", true);
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).not.toHaveBeenCalled();
    pendingRotation.resolve(
      Response.json({
        data: { providerCredential: { id: "pcred_new" }, rotation: { status: "success" } },
      })
    );
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("allows only the unresolved retry after rotation permission changes", async () => {
    const rotation = mockApi();
    rotation.mockResolvedValueOnce(
      Response.json({ error: { message: "Timed out" } }, { status: 503 })
    );
    rotation.mockResolvedValueOnce(
      Response.json({
        data: {
          providerCredential: { id: "pcred_candidate" },
          rotation: { status: "failed", code: "invalid_credentials" },
        },
      })
    );
    const onClose = vi.fn();
    const view = render(modal(onClose));
    await submitCredentials();
    await waitFor(() => expect(dashboardRouter.refresh).toHaveBeenCalledTimes(1));

    view.rerender(modal(onClose, lifecycle, false));
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(dashboardRouter.refresh).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText("New Privy app secret")).toHaveProperty("value", "");
    expect(screen.getByLabelText("App ID")).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Rotate for 1 connections" })).toHaveProperty(
      "disabled",
      true
    );
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(rotation).toHaveBeenCalledTimes(2);
  });

  it.each([
    { status: 401, refreshed: "unavailable", close: "footer" },
    { status: 403, refreshed: "restricted", close: "escape" },
    { status: 409, refreshed: "retired", close: "header" },
    { status: 409, refreshed: "candidate", close: "backdrop" },
  ])(
    "resumes the original attempt after HTTP $status, $close close and $refreshed refresh",
    async ({ status, refreshed, close }) => {
      const rotation = mockApi();
      rotation.mockResolvedValueOnce(
        Response.json({ error: { message: "Timed out" } }, { status: 503 })
      );
      rotation.mockResolvedValueOnce(
        Response.json({ error: { message: "Replay refused" } }, { status })
      );
      rotation.mockResolvedValueOnce(
        Response.json({
          data: { providerCredential: { id: "pcred_new" }, rotation: { status: "success" } },
        })
      );
      const view = render(section(lifecycle));
      await userEvent.click(screen.getByRole("button", { name: "Rotate secret" }));
      await submitCredentials();
      await waitFor(() => expect(dashboardRouter.refresh).toHaveBeenCalledTimes(1));
      await userEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(dashboardRouter.refresh).toHaveBeenCalledTimes(2));

      expect(screen.getByLabelText("New Privy app secret")).toHaveProperty(
        "value",
        "test-app-secret"
      );
      expect(screen.getByLabelText("New Privy app secret")).toHaveProperty("disabled", true);
      if (close === "escape") {
        await userEvent.keyboard("{Escape}");
      } else if (close === "header") {
        await userEvent.click(
          within(screen.getByRole("dialog")).getByRole("button", { name: "Close modal" })
        );
      } else if (close === "backdrop") {
        await userEvent.click(screen.getAllByRole("button", { name: "Close modal" })[0]);
      } else {
        await userEvent.click(screen.getByRole("button", { name: "Close" }));
      }
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByLabelText("New Privy app secret")).toBeNull();
      expect(screen.queryByRole("button", { name: "Rotate secret" })).toBeNull();

      view.rerender(
        section(
          refreshed === "unavailable"
            ? null
            : refreshed === "restricted"
              ? "restricted"
              : refreshed === "retired"
                ? {
                    ...lifecycle,
                    providerCredential: {
                      ...lifecycle.providerCredential,
                      id: "pcred_refreshed",
                      status: "retired",
                    },
                  }
                : {
                    ...lifecycle,
                    rotationCandidate: {
                      ...lifecycle.providerCredential,
                      id: "pcred_candidate",
                      status: "pending",
                    },
                  }
        )
      );
      expect(rotation).toHaveBeenCalledTimes(2);
      await userEvent.click(screen.getByRole("button", { name: "Resume rotation" }));
      expect(screen.getByLabelText("App ID")).toHaveProperty("value", "test-app-id");
      expect(screen.getByLabelText("App ID")).toHaveProperty("disabled", true);
      expect(screen.getByLabelText("New Privy app secret")).toHaveProperty(
        "value",
        "test-app-secret"
      );
      expect(screen.getByLabelText("New Privy app secret")).toHaveProperty("disabled", true);
      await userEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(screen.queryByRole("button", { name: "Resume rotation" })).toBeNull();
      expect(rotation).toHaveBeenCalledTimes(3);
      const first = sentRotation(rotation, 0);
      expect(first.idempotencyKey).toMatch(UUID);
      expect(sentRotation(rotation, 1)).toEqual(first);
      expect(sentRotation(rotation, 2)).toEqual(first);
    }
  );

  it("allows a corrected intent only after the resumed attempt explicitly fails", async () => {
    const rotation = mockApi();
    rotation.mockResolvedValueOnce(
      Response.json({ error: { message: "Timed out" } }, { status: 503 })
    );
    rotation.mockResolvedValueOnce(
      Response.json({
        data: {
          providerCredential: { id: "pcred_candidate" },
          rotation: { status: "failed", code: "invalid_credentials" },
        },
      })
    );
    rotation.mockResolvedValueOnce(
      Response.json({
        data: { providerCredential: { id: "pcred_new" }, rotation: { status: "success" } },
      })
    );
    render(section(lifecycle));
    await userEvent.click(screen.getByRole("button", { name: "Rotate secret" }));
    await submitCredentials();
    await waitFor(() => expect(dashboardRouter.refresh).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    await userEvent.click(screen.getByRole("button", { name: "Resume rotation" }));
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(dashboardRouter.refresh).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText("New Privy app secret")).toHaveProperty("value", "");
    expect(screen.getByLabelText("New Privy app secret")).toHaveProperty("disabled", false);
    await userEvent.type(screen.getByLabelText("New Privy app secret"), "corrected-secret");
    await userEvent.click(screen.getByRole("button", { name: "Rotate for 1 connections" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button", { name: "Resume rotation" })).toBeNull();
    expect(rotation).toHaveBeenCalledTimes(3);
    const original = sentRotation(rotation, 0);
    const corrected = sentRotation(rotation, 2);
    expect(sentRotation(rotation, 1)).toEqual(original);
    expect(corrected.idempotencyKey).not.toBe(original.idempotencyKey);
    expect(corrected.body).toBe(
      JSON.stringify({
        provider: "privy",
        fields: { appId: "test-app-id", appSecret: "corrected-secret" },
      })
    );
  });

  it("discards an unsubmitted draft on Cancel instead of offering to resume it", async () => {
    const rotation = mockApi();
    render(section(lifecycle));
    await userEvent.click(screen.getByRole("button", { name: "Rotate secret" }));
    await userEvent.type(screen.getByLabelText("App ID"), "draft-app-id");
    await userEvent.type(screen.getByLabelText("New Privy app secret"), "draft-secret");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "Resume rotation" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Rotate secret" }));
    expect(screen.getByLabelText("App ID")).toHaveProperty("value", "");
    expect(screen.getByLabelText("New Privy app secret")).toHaveProperty("value", "");
    expect(screen.getByLabelText("New Privy app secret")).toHaveProperty("disabled", false);
    expect(rotation).not.toHaveBeenCalled();
  });
});

it("rotates Fireblocks credentials using a generated key reference and the pinned vault", async () => {
  const rotation = mockApi();
  rotation.mockResolvedValue(Response.json({ data: { rotation: { status: "success" } } }));
  const onClose = vi.fn();
  render(
    modal(onClose, {
      ...lifecycle,
      providerCredential: { ...lifecycle.providerCredential, provider: "fireblocks" },
    })
  );
  const user = userEvent.setup();
  await waitFor(() =>
    expect(screen.getByLabelText("API user ID")).toHaveProperty("disabled", false)
  );
  await user.click(screen.getByRole("button", { name: "Show outbound IP addresses" }));
  expect(await screen.findByText("192.0.2.10")).toBeTruthy();
  await user.type(screen.getByLabelText("API user ID"), "next-api-user");
  await user.click(screen.getByRole("button", { name: "Load vaults" }));
  await user.click(await screen.findByRole("radio", { name: /Treasury/ }));
  await user.click(screen.getByRole("button", { name: "Rotate for 1 connections" }));
  await waitFor(() => expect(onClose).toHaveBeenCalledWith(false));
  expect(JSON.parse(String(sentRotation(rotation, 0).body))).toEqual({
    provider: "fireblocks",
    fields: {
      apiKey: "next-api-user",
      signingKeyId: "fbcsr_11111111-1111-4111-8111-111111111111",
      vaultAccountId: "0",
    },
  });
});

it.each([
  ["privy", "app secret", "https://dashboard.privy.io", "Open Privy"],
  ["fireblocks", "API user", "https://console.fireblocks.io", "Open Fireblocks"],
] as const)(
  "says up front that rotating %s leaves the old credential working at the provider",
  (provider, credential, consoleUrl, linkName) => {
    render(
      modal(vi.fn(), {
        ...lifecycle,
        providerCredential: { ...lifecycle.providerCredential, provider },
      })
    );
    const notice = screen.getByText(new RegExp(`SDP stops using the current ${credential}`));
    expect(notice.textContent).toMatch(/until you delete it/);
    expect(screen.getByRole("link", { name: linkName }).getAttribute("href")).toBe(consoleUrl);
  }
);
