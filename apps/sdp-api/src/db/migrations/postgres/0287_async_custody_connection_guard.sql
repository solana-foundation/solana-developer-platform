-- The Connection row is already share-locked by async reservation and update-locked by retirement.
-- Enforce the wait in the database so a rollback cron cannot erase recovery access.
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION sdp_async_custody_connection_retained() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'deactivated' AND OLD.status <> 'deactivated' AND EXISTS (
    SELECT 1 FROM custody_async_transactions execution
    WHERE execution.organization_id = OLD.organization_id
      AND execution.project_id = OLD.project_id
      AND execution.binding #>> '{account,connectionId}' = OLD.id
      AND execution.status IN ('prepared','claimed','dispatching','submitting','pending','executing')
  ) THEN
    RAISE check_violation USING CONSTRAINT = 'custody_connections_async_execution_retained',
      MESSAGE = 'Open async custody execution still needs this Connection';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER custody_connections_async_execution_retained
  BEFORE UPDATE OF status ON custody_connections
  FOR EACH ROW EXECUTE FUNCTION sdp_async_custody_connection_retained();
