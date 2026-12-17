-- A provider hold also covers strategies its catalogue has yet to index.
-- Separate scopes let a provider resume without lifting a vault's own stop.
CREATE TABLE earn_strategy_pauses (
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
  scope TEXT NOT NULL,
  pause_run_id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived'))
);
CREATE UNIQUE INDEX earn_strategy_pauses_active_scope
  ON earn_strategy_pauses (environment, scope) WHERE status = 'active';

ALTER TABLE earn_strategy_pauses ENABLE ROW LEVEL SECURITY;
ALTER TABLE earn_strategy_pauses FORCE ROW LEVEL SECURITY;
CREATE POLICY earn_pause_read ON earn_strategy_pauses FOR SELECT USING (true);
CREATE POLICY earn_pause_write ON earn_strategy_pauses FOR ALL
  USING (sdp_tenant_isolation_identity() = 'system' AND
         current_setting('app.tenant_isolation_actor', true) = 'script:backoffice-ops');

-- status remains the admission decision even for a previous API or worker.
-- Only an otherwise active row held by this workflow can resume through it.
ALTER TABLE earn_strategies
  ADD COLUMN workflow_paused BOOLEAN NOT NULL DEFAULT FALSE;

CREATE FUNCTION sdp_apply_earn_strategy_pause() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- The previous catalogue writer echoes a held row's 'paused' status
  -- on conflict. Keep its ownership through a rolling deploy or rollback.
  -- New catalogue writes explicitly clear the inherited bit before this
  -- trigger, so an incoming provider pause can take independent ownership.
  IF NEW.workflow_paused AND NEW.status = 'paused' AND
     current_setting('app.tenant_isolation_actor', true) = 'cron:sync-earn-catalogue' THEN
    NEW.status := 'active';
  END IF;
  NEW.workflow_paused := NEW.status = 'active' AND EXISTS (
    SELECT 1 FROM earn_strategy_pauses
    WHERE environment = NEW.environment AND scope IN (NEW.id, NEW.provider)
      AND status = 'active'
  );
  IF NEW.workflow_paused THEN
    NEW.status := 'paused';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER earn_strategy_workflow_pause
  BEFORE INSERT OR UPDATE OF status ON earn_strategies
  FOR EACH ROW EXECUTE FUNCTION sdp_apply_earn_strategy_pause();
