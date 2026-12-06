-- M4.5 P3: memory.snapshot walks the keyset order (updated_at ASC, id ASC).
-- Without this index every page sorts the whole table, turning a large bot's
-- sync into O(n²). The index is created here (not on the read path) so opening
-- a memory.db pays the one-time build and the paging query stays read-only.
CREATE INDEX IF NOT EXISTS memory_items_updated ON memory_items(updated_at, id);
