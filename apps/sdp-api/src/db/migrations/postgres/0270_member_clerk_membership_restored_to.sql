-- The Clerk user a creator's Clerk membership was restored to (ADR 0012). A
-- restoration happens once per Clerk user: once confirmed, if that Clerk user
-- lacks the membership again, an operator removed it, and the removal is
-- mirrored, not undone. `clerk_membership_restore_started_at` is set while a
-- restoration is claimed but not yet confirmed in Clerk.
ALTER TABLE organization_members ADD COLUMN clerk_membership_restored_to TEXT;
ALTER TABLE organization_members ADD COLUMN clerk_membership_restore_started_at TIMESTAMPTZ;
