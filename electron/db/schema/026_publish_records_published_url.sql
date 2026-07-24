-- publish_records: add published_url
--
-- `publishService` (src/services/publishService.ts) SELECTs `published_url`
-- from publish_records, but the column was never added there: 008 added it to
-- visibility_checks (line 39) but not publish_records. The missing column caused
-- `IPC error on db:query: SqliteError: no such column: published_url` whenever
-- the publish list was queried. Same gap shape as 023 (channel_name).
ALTER TABLE publish_records ADD COLUMN published_url TEXT;
