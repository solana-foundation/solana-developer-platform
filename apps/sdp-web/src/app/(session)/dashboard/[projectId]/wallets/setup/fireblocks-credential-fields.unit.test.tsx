// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as csrActions from "@/app/(session)/dashboard/[projectId]/wallets/setup/fireblocks-csr-actions";
import { getMessages, type Messages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import {
  dashboardDataResponse,
  dashboardErrorResponse,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { FreshSWRCache } from "@/test/swr";
import { FireblocksCredentialFields } from "./fireblocks-credential-fields";

const ready = vi.fn();
const pending = vi.fn();
function fields(messages: Messages, mount = 0) {
  return (
    <I18nProvider locale="en" messages={messages}>
      <FireblocksCredentialFields key={mount} onReadyChange={ready} onPendingChange={pending} />
    </I18nProvider>
  );
}
function pendingCsr(expiresInMs: number) {
  return {
    id: "fbcsr_test",
    csrPem: "public-csr",
    expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
  };
}
/** The registration the fields would submit, or the test fails. */
function signingKeyId(container: HTMLElement): string {
  const input = container.querySelector('input[name="signingKeyId"]');
  if (!(input instanceof HTMLInputElement)) throw new Error("No signing key field");
  return input.value;
}
function stubRegistration(answer: () => Response | Promise<Response>) {
  const registration = vi.fn(answer);
  stubDashboardFetch(({ path }) => {
    if (path === "/api/dashboard/custody/setup")
      return dashboardDataResponse(200, { egressAddresses: ["192.0.2.10"] });
    if (path === "/api/dashboard/fireblocks/csr") return registration();
    throw new Error(`Unexpected request: ${path}`);
  });
  return registration;
}

beforeEach(() => {
  ready.mockReset();
  pending.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("reads the registration once when a route render hands the provider new messages", async () => {
  const fetchMock = stubRegistration(() => dashboardDataResponse(200, { csr: null }));
  const view = render(fields(getMessages("en")), { wrapper: FreshSWRCache });
  await waitFor(() => expect(pending).toHaveBeenLastCalledWith(false));
  view.rerender(fields({ ...getMessages("en") }));
  await act(async () => {});
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("tells the host it is not ready, and pending only while the read is in flight", async () => {
  const answer = Promise.withResolvers<Response>();
  stubRegistration(() => answer.promise);
  render(fields(getMessages("en")), { wrapper: FreshSWRCache });
  expect(ready).toHaveBeenCalledWith(false);
  expect(pending).toHaveBeenLastCalledWith(true);
  expect(pending).not.toHaveBeenCalledWith(false);
  answer.resolve(dashboardDataResponse(200, { csr: pendingCsr(86_400_000) }));
  await waitFor(() => expect(pending).toHaveBeenLastCalledWith(false));
  expect(screen.getByRole("button", { name: "Download CSR" })).toBeTruthy();
});

it.each([
  ["an error answer", () => dashboardErrorResponse(503, "Upstream unavailable")],
  // The route streams sdp-api's envelope; a bare body means the answer was not read as sent.
  ["a body outside the data envelope", () => Response.json({ csr: pendingCsr(86_400_000) })],
])("shows a failed read for %s and settles pending", async (_case, answer) => {
  const fetchMock = stubRegistration(answer);
  render(fields(getMessages("en")), { wrapper: FreshSWRCache });
  expect(await screen.findByRole("alert")).toHaveProperty(
    "textContent",
    "Could not generate your CSR. Try again."
  );
  await waitFor(() => expect(pending).toHaveBeenLastCalledWith(false));
  expect(screen.queryByRole("button", { name: "Download CSR" })).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("marks a registration that expires while the form is open and withdraws it", async () => {
  // Only the clock and timeouts are faked; time still passes, so the read and RTL's waits settle.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
  stubRegistration(() => dashboardDataResponse(200, { csr: pendingCsr(60_000) }));
  const { container } = render(fields(getMessages("en")), { wrapper: FreshSWRCache });
  await screen.findByRole("button", { name: "Download CSR" });
  expect(signingKeyId(container)).toBe("fbcsr_test");
  ready.mockClear();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(screen.getByRole("alert")).toHaveProperty(
    "textContent",
    "This registration has expired. Generate a new CSR to continue."
  );
  expect(ready).toHaveBeenCalledWith(false);
  expect(signingKeyId(container)).toBe("");
  expect(screen.getByRole("button", { name: "Generate and download CSR" })).toBeTruthy();
});

it("offers a new registration, not the cached one, when the read after a remount fails", async () => {
  // jsdom has no object URLs; the generated CSR downloads through one.
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL() {
        return "blob:csr";
      }
      static revokeObjectURL() {}
    }
  );
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  vi.spyOn(csrActions, "generateFireblocksCsrAction").mockResolvedValue({
    status: "success",
    csr: { ...pendingCsr(86_400_000), id: "fbcsr_generated" },
  });
  const read = vi
    .fn<() => Response>()
    .mockReturnValueOnce(dashboardDataResponse(200, { csr: pendingCsr(86_400_000) }))
    .mockReturnValueOnce(dashboardErrorResponse(503, "Upstream unavailable"));
  stubRegistration(() => read());
  const view = render(fields(getMessages("en")), { wrapper: FreshSWRCache });
  await screen.findByRole("button", { name: "Download CSR" });
  expect(signingKeyId(view.container)).toBe("fbcsr_test");

  // A rejected attempt remounts the fields under the same cache, which still holds that answer.
  ready.mockClear();
  view.rerender(fields(getMessages("en"), 1));
  expect(await screen.findByRole("alert")).toHaveProperty(
    "textContent",
    "Could not generate your CSR. Try again."
  );
  await waitFor(() => expect(pending).toHaveBeenLastCalledWith(false));
  const generate = screen.getByRole("button", { name: "Generate and download CSR" });
  expect(generate).toHaveProperty("disabled", false);
  expect(signingKeyId(view.container)).toBe("");
  expect(ready).not.toHaveBeenCalledWith(true);
  expect(read).toHaveBeenCalledTimes(2);

  await userEvent.setup().click(generate);
  await screen.findByRole("button", { name: "Download CSR" });
  expect(signingKeyId(view.container)).toBe("fbcsr_generated");
  expect(screen.queryByRole("alert")).toBeNull();
});
