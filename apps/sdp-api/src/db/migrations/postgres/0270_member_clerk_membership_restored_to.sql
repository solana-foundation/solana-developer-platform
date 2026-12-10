-- The Clerk user a creator's Clerk membership was restored to (ADR 0012). A
-- restoration happens once per Clerk user: if that Clerk user later lacks the
-- membership, an operator removed it, and the removal is mirrored, not undone.
ALTER TABLE organization_members ADD COLUMN clerk_membership_restored_to TEXT;
