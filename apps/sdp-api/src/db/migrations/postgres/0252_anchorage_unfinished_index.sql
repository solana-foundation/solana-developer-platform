-- sdp:migration-mode: non-transactional
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_custody_connections_anchorage_unfinished
  ON custody_connections(organization_id, project_id, provider)
  WHERE provider = 'anchorage' AND project_id IS NOT NULL
    AND status IN ('pending', 'checking');
