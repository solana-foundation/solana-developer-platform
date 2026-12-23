import * as clerkServer from "@clerk/nextjs/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasOrganizationChoices } from "./organization-choices.server";

type Invitation = "pending" | "revoked";

const client = clerkServer.createClerkClient({});
const PARTIAL = { partial: true, deep: true } as const;
const request = { userId: "user_test", refusedOrganizationId: "org_refused" };

function stubClerkLists(memberships: string[], invitations: Invitation[]): void {
  vi.mocked(vi.spyOn(client.users, "getOrganizationMembershipList"), PARTIAL).mockImplementation(
    async ({ userId, limit }) => ({
      data: memberships
        .filter(() => userId === "user_test")
        .slice(0, limit)
        .map((id) => ({ organization: { id } })),
    })
  );
  vi.mocked(vi.spyOn(client.users, "getOrganizationInvitationList"), PARTIAL).mockImplementation(
    async ({ userId, status }) => ({
      data: invitations
        .filter((sent) => userId === "user_test" && (status === undefined || sent === status))
        .map((sent) => ({ status: sent })),
    })
  );
}

describe("hasOrganizationChoices", () => {
  beforeEach(() => {
    vi.spyOn(clerkServer, "clerkClient").mockResolvedValue(client);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each<[string, string[], Invitation[], boolean]>([
    ["with a pending invitation", [], ["pending"], true],
    ["in an organization besides the refused one", ["org_refused", "org_other"], [], true],
    ["in only the refused organization", ["org_refused"], [], false],
    ["with no organization and no pending invitation", [], ["revoked"], false],
  ])("answers for a person %s", async (_person, memberships, invitations, expected) => {
    stubClerkLists(memberships, invitations);

    expect(await hasOrganizationChoices(request)).toBe(expected);
  });

  it.each(["getOrganizationMembershipList", "getOrganizationInvitationList"] as const)(
    "rejects when Clerk fails %s",
    async (read) => {
      stubClerkLists(["org_other"], ["pending"]);
      vi.spyOn(client.users, read).mockRejectedValue(new Error("Clerk unavailable"));

      await expect(hasOrganizationChoices(request)).rejects.toThrow("Clerk unavailable");
    }
  );
});
