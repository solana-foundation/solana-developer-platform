-- The alert email topics each admin turned off for themselves (`ALERT_EMAIL_TOPICS` in
-- @sdp/types/admin-alerts). Empty, the default, sends every alert, so a membership stores only its
-- admin's opt-outs. A constant default adds the column without rewriting the table, and a revision
-- before it never reads the column.
ALTER TABLE organization_members
    ADD COLUMN IF NOT EXISTS muted_alert_topics TEXT[] NOT NULL DEFAULT '{}';
