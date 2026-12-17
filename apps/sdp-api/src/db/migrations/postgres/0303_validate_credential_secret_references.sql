-- All existing rows must pass before 0304 can remove the old columns.
ALTER TABLE provider_credentials
    VALIDATE CONSTRAINT provider_credentials_secret_reference_check,
    VALIDATE CONSTRAINT provider_credentials_creating_location_check,
    VALIDATE CONSTRAINT provider_credentials_scan_owner_check,
    VALIDATE CONSTRAINT provider_credentials_secret_retention_check,
    VALIDATE CONSTRAINT provider_credentials_cleanup_schedule_check,
    VALIDATE CONSTRAINT provider_credentials_cleanup_absence_check,
    VALIDATE CONSTRAINT provider_credentials_cleanup_outcome_check;

ALTER TABLE secret_retirements
    VALIDATE CONSTRAINT secret_retirements_backend_check,
    VALIDATE CONSTRAINT secret_retirements_reference_check;
