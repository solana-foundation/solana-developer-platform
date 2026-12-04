-- When Clerk's organization.deleted soft-deleted the organization. Null for
-- organizations deleted before this column, and for any the previous image
-- deletes during rollout; readers fall back to updated_at.
ALTER TABLE organizations ADD COLUMN deleted_at TEXT;
