import {
  SAFE_PROXY_CREDENTIAL_ID_PATTERN,
  SAFE_PROXY_VERSION_NUMBER_PATTERN,
} from "@sdp/types/safe-proxy";
import { z } from "zod";

export const gcpProjectIdSchema = z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/);
export const secretPrefixSchema = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
export const credentialIdSchema = z.string().regex(SAFE_PROXY_CREDENTIAL_ID_PATTERN);
export const versionNumberSchema = z
  .string()
  .regex(SAFE_PROXY_VERSION_NUMBER_PATTERN)
  .transform(Number);

/** Where one store keeps its credentials. Every ref it issues or accepts names this project and prefix. */
export interface SecretLocation {
  projectId: string;
  secretPrefix: string;
}

export interface CredentialVersionId {
  credentialId: string;
  version: number;
}

export function secretId(location: SecretLocation, credentialId: string): string {
  return `${location.secretPrefix}-${credentialId}`;
}

export function secretName(location: SecretLocation, credentialId: string): string {
  return `projects/${location.projectId}/secrets/${secretId(location, credentialId)}`;
}

export function versionName(location: SecretLocation, id: CredentialVersionId): string {
  return `${secretName(location, id.credentialId)}/versions/${id.version}`;
}

/**
 * An exact version ref inside this location, or null. `projects` lists every spelling of the
 * location's project the store accepts (Secret Manager answers with the project number).
 */
export function parseVersionRef(
  ref: string,
  location: SecretLocation,
  projects: readonly string[]
): CredentialVersionId | null {
  const match = /^projects\/([^/]+)\/secrets\/([^/]+)\/versions\/([^/]+)$/.exec(ref);
  if (match === null) return null;
  const [, project, secret, version] = match;
  if (!projects.includes(project)) return null;
  const prefix = `${location.secretPrefix}-`;
  if (!secret.startsWith(prefix)) return null;
  const credentialId = credentialIdSchema.safeParse(secret.slice(prefix.length));
  const number = versionNumberSchema.safeParse(version);
  if (!credentialId.success || !number.success) return null;
  return { credentialId: credentialId.data, version: number.data };
}
