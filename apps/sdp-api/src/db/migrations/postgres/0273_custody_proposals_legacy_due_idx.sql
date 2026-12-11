-- sdp:migration-mode: non-transactional
-- The canonical due index handles UTC strings in lexical order. This index
-- finds mixed spellings that the raw cutoff could miss.
CREATE INDEX CONCURRENTLY IF NOT EXISTS custody_proposals_legacy_due_idx
    ON custody_proposals (id)
    WHERE status = 'active'
      AND provider_phase IN ('unsent','submitting','absent','pending','executing')
      AND recheck_requested_at IS NULL
      AND next_check_at IS DISTINCT FROM sdp_format_timestamp(sdp_try_parse_timestamp(next_check_at));
