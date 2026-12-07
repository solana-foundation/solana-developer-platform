-- Custody policy alerts (0255) get their own cursor and a delivery status a revision before them
-- never claims, so they can ship in the same release as the reader that renders them.
--
-- `custody_policy`: a revision before these alerts moves the `money` cursor without reading
-- refusals. With their own cursor, the windows it closed (during the rollout, or after a rollback)
-- are read once a revision that knows them runs. Seeded at the money cursor, so nothing before
-- this migration emails.
--
-- `queued`: a delivery of a kind not every serving revision renders. It is `pending` to a revision
-- that claims `queued`; one before it claims only `pending`, so it never claims a kind it cannot
-- render. See `KINDS_EVERY_REVISION_RENDERS` in services/admin-alerts/content.ts.
ALTER TABLE admin_alert_cursors
    DROP CONSTRAINT admin_alert_cursors_source_check,
    ADD CONSTRAINT admin_alert_cursors_source_check
        CHECK (source IN ('audit_ledger', 'money', 'custody_policy'));

INSERT INTO admin_alert_cursors (source, position)
SELECT 'custody_policy', position FROM admin_alert_cursors WHERE source = 'money'
ON CONFLICT (source) DO NOTHING;

ALTER TABLE admin_alert_deliveries
    DROP CONSTRAINT admin_alert_deliveries_status_check,
    ADD CONSTRAINT admin_alert_deliveries_status_check
        CHECK (status IN ('pending', 'queued', 'sent', 'abandoned', 'suppressed'));
