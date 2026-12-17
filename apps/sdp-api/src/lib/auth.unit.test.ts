import { describe, expect, it } from "vitest";
import { TEST_ORG, TEST_USER } from "@/test/fixtures/organizations";
import { TEST_PROJECT } from "@/test/fixtures/tokens";
import { type ApiKeyContext, requireAuthProjectId } from "./auth";

const base = {
  id: TEST_USER.id,
  organizationId: TEST_ORG.id,
  projectId: TEST_PROJECT.id,
  environment: "dashboard",
  walletAccess: { scope: "all" } as const,
};

describe("requireAuthProjectId", () => {
  const member: ApiKeyContext = {
    ...base,
    authType: "clerk",
    apiKeyId: null,
    userId: TEST_USER.id,
    role: "member",
    grants: null,
  };

  it("returns the project the auth context is scoped to", () => {
    expect(requireAuthProjectId(member)).toBe(TEST_PROJECT.id);
  });

  it("rejects an auth context with no project scope as a bad request", () => {
    expect(() => requireAuthProjectId({ ...member, projectId: null })).toThrow(
      expect.objectContaining({
        name: "AppError",
        code: "BAD_REQUEST",
        statusCode: 400,
        message: "Project scope is required",
      })
    );
  });
});
