import { createHash } from "node:crypto";
import type { Action } from "@sdp/types/actions";
import type { DatabaseClient } from "@/db/client";
import { formatSfApiKey, SF_API_KEY_PREFIX } from "@/lib/api-key-format";
import { hashApiKey } from "@/lib/api-key-hash";
import type { Env } from "@/types/env";

/** A test key's `api_keys` row id and the `sf_` key a request presents for it. */
export interface TestApiKeyMaterial {
  /** `api_keys.id`. */
  id: string;
  /** The full `sf_<key id>_<secret><checksum>` a request presents. */
  raw: string;
  /** `api_keys.key_prefix`: `sf_<key id>`. */
  prefix: string;
  /** `api_keys.public_id`: the key ID. */
  publicId: string;
  /** The part `api_keys.key_hash` is the hash of. */
  secret: string;
}

/**
 * A well-formed `sf_` key for the `api_keys` row `id`, the same on every run:
 * its key ID and secret are digests of the row id, so two rows never share
 * either.
 */
export function testApiKey(id: string): TestApiKeyMaterial {
  const digest = (part: string) => createHash("sha256").update(`${part}:${id}`).digest("hex");
  // Lowercase hex is valid base62, so a digest slice is a valid secret.
  const publicId = digest("key id").slice(0, 16);
  const secret = digest("secret").slice(0, 43);
  return {
    id,
    raw: formatSfApiKey({ keyId: publicId, secret }),
    prefix: `${SF_API_KEY_PREFIX}${publicId}`,
    publicId,
    secret,
  };
}

/** The `api_keys.key_hash` auth looks a test key up by. */
export function testApiKeyHash(env: Env, key: TestApiKeyMaterial): Promise<string> {
  return hashApiKey(key.secret, env.API_KEY_PEPPER);
}

export interface SeedProjectApiKeyInput {
  key: TestApiKeyMaterial;
  organizationId: string;
  projectId: string;
  createdBy: string;
  grants: readonly Action[];
}

/**
 * Seed an active API key bound to one project, hashed the way auth will look it up.
 *
 * @param db - Test database client.
 * @param env - Test environment; supplies the hashing pepper.
 * @param input - Key material and the project it belongs to.
 * @param input.key - The key's row id and `sf_` key.
 * @param input.organizationId - Organization that owns the key.
 * @param input.projectId - Project the key is bound to.
 * @param input.createdBy - User recorded as the creator.
 * @param input.grants - The key's grants.
 */
export async function seedProjectApiKey(
  db: DatabaseClient,
  env: Env,
  input: SeedProjectApiKeyInput
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO api_keys
         (id, organization_id, project_id, created_by, name, key_prefix, public_id, key_hash,
          grants, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
       ON CONFLICT (id) DO NOTHING`
    )
    .bind(
      input.key.id,
      input.organizationId,
      input.projectId,
      input.createdBy,
      input.key.id,
      input.key.prefix,
      input.key.publicId,
      await testApiKeyHash(env, input.key),
      [...input.grants]
    )
    .run();
}
