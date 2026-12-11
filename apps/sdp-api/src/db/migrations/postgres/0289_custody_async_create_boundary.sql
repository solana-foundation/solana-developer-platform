-- A new claim writes false, and commits true before entering provider create.
-- NULL is intentionally retained for older dispatchers: absence of evidence cannot prove no send.
ALTER TABLE custody_async_transactions ADD COLUMN create_started BOOLEAN;
