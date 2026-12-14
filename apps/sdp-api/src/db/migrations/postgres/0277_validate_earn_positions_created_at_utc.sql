-- Validate after the ADD transaction releases its exclusive lock.
ALTER TABLE earn_positions VALIDATE CONSTRAINT earn_positions_created_at_utc;
