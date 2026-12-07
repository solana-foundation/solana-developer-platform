import { afterEach, describe, expect, it, vi } from "vitest";
import { ClerkOrganizationsService } from "@/services/clerk-organizations.service";
import { env } from "@/test/helpers/env";

describe("ClerkOrganizationsService.updateOrganizationPrivateMetadata", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Clerk rejects `private_metadata` on PATCH /organizations/{id} with a 422.
  it("replaces private metadata through the organization metadata endpoint", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ id: "org_1", private_metadata: {} }));
    const service = new ClerkOrganizationsService({ ...env, CLERK_SECRET_KEY: "sk_test_1" });

    await service.updateOrganizationPrivateMetadata("org_1", { sdp: { tier: "individual" } });

    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe("https://api.clerk.com/v1/organizations/org_1/metadata");
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(String(init?.body))).toEqual({
      private_metadata: { sdp: { tier: "individual" } },
    });
  });
});

describe("ClerkOrganizationsService.updateOrganizationName", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const clerkError = (status: number) =>
    Response.json({ errors: [{ code: "x", message: "x" }] }, { status });

  function rename(readName: () => Promise<string> = async () => "Acme Holdings") {
    return new ClerkOrganizationsService({
      ...env,
      CLERK_SECRET_KEY: "sk_test_1",
    }).updateOrganizationName({ organizationId: "org_1", readName });
  }

  it("retries a rate limit and a Clerk server error, then lands the rename", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(clerkError(429))
      .mockResolvedValueOnce(clerkError(503))
      .mockResolvedValueOnce(Response.json({ id: "org_1", name: "Acme Holdings" }));

    await rename();

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    for (const [url, init] of fetchSpy.mock.calls) {
      expect(url).toBe("https://api.clerk.com/v1/organizations/org_1");
      expect(JSON.parse(String(init?.body))).toEqual({ name: "Acme Holdings" });
    }
  });

  it("retries with the name SDP holds now, so a later rename is not overwritten", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(clerkError(429))
      .mockResolvedValueOnce(Response.json({ id: "org_1" }));
    const names = ["Acme Holdings", "Acme Group", "Acme Group"];

    await rename(async () => {
      const name = names.shift();
      if (name === undefined) throw new Error("Unexpected name read");
      return name;
    });

    expect(fetchSpy.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { name: "Acme Holdings" },
      { name: "Acme Group" },
    ]);
  });

  it("pushes again when another rename committed while Clerk took this one", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ id: "org_1" }));
    const names = ["Acme Holdings", "Acme Group", "Acme Group"];

    await rename(async () => {
      const name = names.shift();
      if (name === undefined) throw new Error("Unexpected name read");
      return name;
    });

    expect(fetchSpy.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { name: "Acme Holdings" },
      { name: "Acme Group" },
    ]);
  });

  it("stops pushing when the name keeps changing", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ id: "org_1" }));
    let read = 0;

    await expect(
      rename(async () => {
        read += 1;
        return `Acme ${read}`;
      })
    ).rejects.toMatchObject({
      code: "INTERNAL_ERROR",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  it("gives up after three attempts", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => clerkError(502));

    await expect(rename()).rejects.toMatchObject({ clerkStatus: 502 });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("does not retry a refusal or a timeout", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(clerkError(422));
    await expect(rename()).rejects.toMatchObject({ clerkStatus: 422 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    fetchSpy.mockReset().mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
    await expect(rename()).rejects.toMatchObject({ name: "TimeoutError" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
