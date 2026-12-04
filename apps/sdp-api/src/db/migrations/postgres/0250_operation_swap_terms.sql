-- Keep the existing terms JSON readable by the previous API and worker images.
ALTER TABLE operations ADD COLUMN swap_terms jsonb;
