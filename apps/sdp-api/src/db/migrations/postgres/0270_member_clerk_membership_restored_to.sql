-- Restoring a creator's lost Clerk membership (ADR 0012), once per Clerk user:
-- `clerk_membership_restored_to` names the Clerk user, and
-- `clerk_membership_restoration_status` (CLERK_MEMBERSHIP_RESTORATION_STATUSES
-- in @sdp/types) says where that restoration stands. A confirmed Clerk user that
-- lacks the membership again was removed by an operator, and the removal is
-- mirrored, not undone. `clerk_membership_restoration_claimed_at` records when
-- the claim was made.
ALTER TABLE organization_members ADD COLUMN clerk_membership_restored_to TEXT;
ALTER TABLE organization_members ADD COLUMN clerk_membership_restoration_status TEXT;
ALTER TABLE organization_members ADD COLUMN clerk_membership_restoration_claimed_at TIMESTAMPTZ;
