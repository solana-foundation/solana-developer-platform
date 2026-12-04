-- Validates 0252's check. Every existing row already carries ciphertext; the
-- scan takes SHARE UPDATE EXCLUSIVE, so reads and writes continue.
ALTER TABLE custody_configs VALIDATE CONSTRAINT custody_configs_erased_only_archived_check;
