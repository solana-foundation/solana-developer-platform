-- When Clerk's organization.deleted soft-deleted the organization. An
-- organization deleted before this column takes its last update, which the
-- deletion set. One the previous image deletes during rollout stays null, so
-- readers still fall back to updated_at.
ALTER TABLE organizations ADD COLUMN deleted_at TEXT;

UPDATE organizations SET deleted_at = updated_at
 WHERE status = 'deleted' AND deleted_at IS NULL;
