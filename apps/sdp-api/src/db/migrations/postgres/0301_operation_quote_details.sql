-- Older API and worker revisions read terms with a strict schema.
ALTER TABLE operations ADD COLUMN quote_details jsonb;
