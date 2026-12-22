import type { DatabaseExecutor } from "@/db/client";

/** Whether the organization has accepted this version of the SDP Terms of Use. */
export async function hasAcceptedTerms(
  db: DatabaseExecutor,
  organizationId: string,
  termsVersion: string
): Promise<boolean> {
  const row = await db.queryOne(
    `SELECT 1 FROM organization_terms_acceptances
      WHERE organization_id = ? AND terms_version = ? AND status = 'accepted'`,
    [organizationId, termsVersion]
  );
  return row !== null;
}

/**
 * Records an acceptance. The first one of a version stands, so two admins accepting at once keep
 * one record.
 *
 * @returns Whether this call recorded it.
 */
export async function insertTermsAcceptance(
  db: DatabaseExecutor,
  acceptance: { organizationId: string; termsVersion: string; userId: string }
): Promise<boolean> {
  const inserted = await db.execute(
    `INSERT INTO organization_terms_acceptances
       (organization_id, terms_version, accepted_by_user_id)
     VALUES (?, ?, ?)
     ON CONFLICT (organization_id, terms_version) DO NOTHING`,
    [acceptance.organizationId, acceptance.termsVersion, acceptance.userId]
  );
  return inserted > 0;
}
