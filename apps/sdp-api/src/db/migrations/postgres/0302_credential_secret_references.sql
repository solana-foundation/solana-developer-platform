-- sdp:migration-compat: breaking
-- PRO-2538. Only run after #3214. Keep the old location check until 0304:
-- it forbids ciphertext on any row that passes the new reference check.
-- A legacy encrypted_db row must stop validation, never lose its payload.
-- Add without scanning under the ALTER lock. Validate separately in 0303.

-- Two IDs or two numbers must agree. Only the rollout preflight can verify
-- that an ID and a number both name the configured Secret Manager project.
CREATE FUNCTION sdp_secret_projects_compatible(parent_project TEXT, version_project TEXT)
RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$
    SELECT parent_project = version_project
        OR (parent_project ~ '^[a-z][a-z0-9-]{4,28}[a-z0-9]$' AND version_project ~ '^[1-9][0-9]{0,24}$')
        OR (version_project ~ '^[a-z][a-z0-9-]{4,28}[a-z0-9]$' AND parent_project ~ '^[1-9][0-9]{0,24}$')
$$;

ALTER TABLE provider_credentials
    ADD CONSTRAINT provider_credentials_secret_reference_check CHECK (
        (source = 'runtime' AND secret_ref IS NULL AND secret_version_ref IS NULL)
        OR (
            source = 'stored'
            AND secret_ref IS NOT NULL
            AND secret_ref ~ '^projects/[^/]+/secrets/[^/]+$'
            -- Creation reserves the parent first. Abandoned creations and
            -- credentials handed to the retirement queue can lack a version.
            AND (status NOT IN ('pending', 'active') OR secret_version_ref IS NOT NULL)
            AND (secret_version_ref IS NULL OR (
                secret_version_ref ~ '^projects/[^/]+/secrets/[^/]+/versions/[1-9][0-9]*$'
                AND split_part(secret_version_ref, '/', 4) = split_part(secret_ref, '/', 4)
                AND sdp_secret_projects_compatible(
                    split_part(secret_ref, '/', 2), split_part(secret_version_ref, '/', 2)
                )
            ))
        )
    ) NOT VALID,

    -- DROP COLUMN would also drop the lifecycle checks from 0083, 0085
    -- and 0161. Remove only their dependency on the old storage columns.
    DROP CONSTRAINT provider_credentials_creating_location_check,
    ADD CONSTRAINT provider_credentials_creating_location_check CHECK (
        status <> 'creating' OR (
            provider IN ('privy', 'fireblocks') AND source = 'stored'
            AND secret_version_ref IS NULL
        )
    ) NOT VALID,
    DROP CONSTRAINT provider_credentials_scan_owner_check,
    ADD CONSTRAINT provider_credentials_scan_owner_check CHECK (
        secret_next_scan_at IS NULL OR (
            provider IN ('privy', 'fireblocks') AND source = 'stored'
        )
    ) NOT VALID,
    DROP CONSTRAINT provider_credentials_secret_retention_check,
    ADD CONSTRAINT provider_credentials_secret_retention_check CHECK (
        secret_retention_expires_at IS NULL OR (
            source = 'stored' AND (
                status IN ('retired', 'deactivated')
                OR (status = 'failed_validation' AND rotated_from_provider_credential_id IS NOT NULL)
            )
        )
    ) NOT VALID,
    DROP CONSTRAINT provider_credentials_cleanup_schedule_check,
    ADD CONSTRAINT provider_credentials_cleanup_schedule_check CHECK (
        secret_cleanup_next_attempt_at IS NULL OR (
            source = 'stored' AND secret_retention_expires_at IS NOT NULL
            AND secret_cleanup_attempt_count > 0
        )
    ) NOT VALID,
    DROP CONSTRAINT provider_credentials_cleanup_absence_check,
    ADD CONSTRAINT provider_credentials_cleanup_absence_check CHECK (
        secret_cleanup_absent_since IS NULL OR (
            source = 'stored' AND status = 'deactivated'
            AND last_failure_code IS NOT DISTINCT FROM 'secret_creation_abandoned'
            AND secret_version_ref IS NULL
            AND cardinality(secret_cleanup_observed_version_refs) = 0
        )
    ) NOT VALID,
    DROP CONSTRAINT provider_credentials_cleanup_outcome_check,
    ADD CONSTRAINT provider_credentials_cleanup_outcome_check CHECK (
        secret_cleanup_outcome IS NULL OR (
            source = 'stored' AND status IN ('retired', 'failed_validation', 'deactivated')
            AND secret_retention_expires_at IS NULL AND secret_cleanup_next_attempt_at IS NULL
            AND (
                (secret_cleanup_outcome = 'confirmed_destroyed' AND secret_version_ref IS NOT NULL
                    AND cardinality(secret_cleanup_observed_version_refs) <= 1)
                OR (secret_cleanup_outcome = 'assumed_absent' AND secret_cleanup_absent_since IS NOT NULL)
            )
        )
    ) NOT VALID;

-- A queued destruction is keyed by its exact version. The parent is
-- optional trace data. Never reinterpret a different backend's obligation.
ALTER TABLE secret_retirements
    ADD CONSTRAINT secret_retirements_backend_check
        CHECK (storage_backend = 'gcp_secret_manager') NOT VALID,
    ADD CONSTRAINT secret_retirements_reference_check CHECK (
        secret_version_ref ~ '^projects/[^/]+/secrets/[^/]+/versions/[1-9][0-9]*$'
        AND (secret_ref IS NULL OR (
            secret_ref ~ '^projects/[^/]+/secrets/[^/]+$'
            AND split_part(secret_version_ref, '/', 4) = split_part(secret_ref, '/', 4)
            AND sdp_secret_projects_compatible(
                split_part(secret_ref, '/', 2), split_part(secret_version_ref, '/', 2)
            )
        ))
    ) NOT VALID;
