-- Before approving 0302, use the target database's migration role and the
-- GCP_SECRET_MANAGER_PROJECT_ID configured for that environment's Safe Proxy.
-- Run from the repository root with psql's connection settings for the target DB:
--
-- number=$(gcloud projects describe "${GCP_SECRET_MANAGER_PROJECT_ID:?}" --format='value(projectNumber)') &&
-- PGOPTIONS="-c default_transaction_read_only=on -c sdp.project_id=$GCP_SECRET_MANAGER_PROJECT_ID -c sdp.project_number=$number" \
--   psql -X -v ON_ERROR_STOP=1 -1 -f apps/sdp-api/src/db/migrations/preflight/0302_credential_projects.sql
--
-- Stop rollout on any error. Check both halves, including unpaired references,
-- without printing secret names. Use the same RLS scope as the migration runner.
SET LOCAL app.tenant_isolation_identity = 'system';

DO $$
DECLARE
    project_id TEXT := current_setting('sdp.project_id');
    project_number TEXT := current_setting('sdp.project_number');
BEGIN
    IF project_id !~ '^[a-z][a-z0-9-]{4,28}[a-z0-9]$' OR project_number !~ '^[1-9][0-9]{0,24}$' THEN
        RAISE EXCEPTION 'Invalid Secret Manager project ID or number';
    END IF;

    IF EXISTS (
        SELECT 1 FROM (
            SELECT secret_ref, secret_version_ref FROM provider_credentials
            UNION ALL
            SELECT secret_ref, secret_version_ref FROM secret_retirements
        ) refs
        WHERE split_part(secret_ref, '/', 2) NOT IN (project_id, project_number)
           OR split_part(secret_version_ref, '/', 2) NOT IN (project_id, project_number)
    ) THEN
        RAISE EXCEPTION 'Credential or retirement reference outside the configured Secret Manager project'
            USING ERRCODE = '23514';
    END IF;
END;
$$;
