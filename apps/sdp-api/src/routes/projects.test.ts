/**
 * Projects Routes E2E Tests
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db/client";
import { app } from "@/index";
import { createKVStoreSet } from "@/runtime/kv-redis";
import { TEST_ORG, TEST_USER } from "@/test/fixtures/organizations";
import { TEST_PRODUCTION_PROJECT, TEST_PROJECT } from "@/test/fixtures/tokens";
import { clerkHeaders, clerkHeadersWithoutProject } from "@/test/helpers/clerk";
import { signSeededClerkMember } from "@/test/helpers/clerk-member";
import { env } from "@/test/helpers/env";
import { archiveProject, DEFAULT_PROJECT_NAME, seedDefaultProjects } from "@/test/helpers/projects";
import { seedTestDatabase } from "@/test/mocks/db";

let clerkToken: string;

describe("Projects Routes", () => {
  beforeAll(async () => {
    await seedTestDatabase(env as Parameters<typeof seedTestDatabase>[0]);
  });

  afterAll(async () => {
    await seedTestDatabase(env as Parameters<typeof seedTestDatabase>[0]);
  });

  beforeEach(async () => {
    const db = getDb(env);
    const kv = createKVStoreSet(env);

    // Clear rate limit KV to prevent 429 errors between tests
    const keys = await kv.rateLimits.list();
    for (const key of keys.keys) {
      await kv.rateLimits.delete(key.name);
    }

    // Delete in FK-safe order: api_keys → project_members → projects.
    // The migration added ON DELETE RESTRICT from api_keys.project_id, so
    // projects can't be wiped until referring keys are gone.
    await db.prepare("DELETE FROM api_keys").run();
    await db.prepare("DELETE FROM project_members").run();
    await db.prepare("DELETE FROM projects").run();

    // Seed organization
    await db
      .prepare(
        "INSERT OR REPLACE INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, 'individual', 'active')"
      )
      .bind(TEST_ORG.id, TEST_ORG.name, TEST_ORG.slug)
      .run();

    // Seed user
    await db
      .prepare(
        "INSERT OR REPLACE INTO users (id, email, email_verified, status) VALUES (?, ?, 1, 'active')"
      )
      .bind(TEST_USER.id, TEST_USER.email)
      .run();

    // Seed an org-admin dashboard session.
    await db
      .prepare(
        `INSERT OR REPLACE INTO organization_members
         (id, organization_id, user_id, role, status)
         VALUES ('mem_test_projects', ?, ?, 'admin', 'active')`
      )
      .bind(TEST_ORG.id, TEST_USER.id)
      .run();
    clerkToken = await signSeededClerkMember(env, db, TEST_USER.id, TEST_ORG.id);

    await seedDefaultProjects(db, {
      organizationId: TEST_ORG.id,
      createdBy: TEST_USER.id,
      members: [TEST_USER.id],
      ids: { sandbox: TEST_PROJECT.id, production: TEST_PRODUCTION_PROJECT.id },
    });
  });

  describe("GET /v1/projects", () => {
    it("excludes production projects when the org has no enableProductionProject setting", async () => {
      await getDb(env)
        .prepare("UPDATE organizations SET settings = NULL WHERE id = ?")
        .bind(TEST_ORG.id)
        .run();
      const res = await app.request(
        "/v1/projects",
        {
          headers: clerkHeadersWithoutProject(clerkToken),
        },
        env
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      const ids = body.data.projects.map((project: { id: string }) => project.id);
      expect(ids).toContain(TEST_PROJECT.id);
      expect(ids).not.toContain(TEST_PRODUCTION_PROJECT.id);
    });

    it("includes production projects when the org settings have enableProductionProject", async () => {
      await getDb(env)
        .prepare("UPDATE organizations SET settings = ? WHERE id = ?")
        .bind(JSON.stringify({ enableProductionProject: true }), TEST_ORG.id)
        .run();
      const res = await app.request(
        "/v1/projects",
        {
          headers: clerkHeadersWithoutProject(clerkToken),
        },
        env
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      const ids = body.data.projects.map((project: { id: string }) => project.id);
      expect(ids).toContain(TEST_PROJECT.id);
      expect(ids).toContain(TEST_PRODUCTION_PROJECT.id);
    });

    it("excludes archived projects by default", async () => {
      const db = getDb(env);
      await db
        .prepare("UPDATE organizations SET settings = ? WHERE id = ?")
        .bind(JSON.stringify({ enableProductionProject: true }), TEST_ORG.id)
        .run();
      await archiveProject(db, TEST_PRODUCTION_PROJECT.id);

      const res = await app.request(
        "/v1/projects",
        { headers: clerkHeadersWithoutProject(clerkToken) },
        env
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.projects.map((project: { id: string }) => project.id)).toEqual([
        TEST_PROJECT.id,
      ]);
    });
  });

  describe("GET /v1/projects/:projectId", () => {
    it("returns a member's project details", async () => {
      const res = await app.request(
        `/v1/projects/${TEST_PROJECT.id}`,
        { headers: clerkHeadersWithoutProject(clerkToken) },
        env
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.project.id).toBe(TEST_PROJECT.id);
      expect(body.data.project.name).toBe(DEFAULT_PROJECT_NAME.sandbox);
    });
  });

  // Project members are managed by a signed-in person only (HOO-2099).
  describe("Project Members", () => {
    const projectId = TEST_PROJECT.id;

    it("lists project members", async () => {
      const res = await app.request(
        `/v1/projects/${projectId}/members`,
        {
          headers: clerkHeaders(clerkToken, projectId),
        },
        env
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.members).toBeInstanceOf(Array);
      // Creator should be added as admin
      expect(body.data.members.length).toBeGreaterThan(0);
    });
  });

  describe("PATCH /v1/projects/:projectId", () => {
    it("updates a member's project name and description", async () => {
      const res = await app.request(
        `/v1/projects/${TEST_PROJECT.id}`,
        {
          method: "PATCH",
          headers: clerkHeadersWithoutProject(clerkToken),
          body: JSON.stringify({ name: "Clerk Updated", description: "Updated description" }),
        },
        env
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.project).toMatchObject({
        id: TEST_PROJECT.id,
        name: "Clerk Updated",
        description: "Updated description",
      });
      const stored = await getDb(env)
        .prepare("SELECT name, description FROM projects WHERE id = ?")
        .bind(TEST_PROJECT.id)
        .first<{ name: string; description: string | null }>();
      expect(stored).toEqual({ name: "Clerk Updated", description: "Updated description" });
    });
  });
});
