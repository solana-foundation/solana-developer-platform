-- Keep the strict terms JSON readable by earlier API and worker revisions.
-- Older refresh writers leave this column untouched, so readers match both
-- action id and version before showing a review.
ALTER TABLE operations ADD COLUMN transaction_summary jsonb;
