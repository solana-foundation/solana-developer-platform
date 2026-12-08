-- sdp:migration-mode: non-transactional
-- Movement history pages by the existing project cursor without walking drafts.
CREATE INDEX CONCURRENTLY IF NOT EXISTS operations_project_movement_history
    ON operations (organization_id, project_id, environment, created_at DESC, id DESC)
    WHERE status <> 'prepared';
