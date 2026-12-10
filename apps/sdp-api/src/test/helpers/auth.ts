/**
 * Authentication test helpers
 */

import { TEST_API_KEY, TEST_SEEDED_API_KEY } from "@/test/fixtures/api-keys";
import { seedApiKeyRow } from "@/test/mocks/db";
import type { Env } from "@/types/env";

/** Seeds the shared test key and returns the Authorization header that presents it. */
export async function setupTestAuth(env: Env): Promise<{ header: string }> {
  await seedApiKeyRow(env, TEST_API_KEY, TEST_SEEDED_API_KEY);
  return { header: `Bearer ${TEST_API_KEY.raw}` };
}
