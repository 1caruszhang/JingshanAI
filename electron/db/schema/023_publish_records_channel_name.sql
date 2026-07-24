-- publish_records: add channel_name
--
-- `publishService` (src/services/publishService.ts) SELECTs `channel_name` from
-- publish_records, and `PublishRecord` (src/types/domain.ts) declares it
-- `string | null`, but the column was never added: 001_init.sql created the
-- table without it, and 008_v143_alignment.sql added the other publish_records
-- extensions (project_id, channel_type, publish_title, …) but missed this one.
-- The missing column caused `IPC error on db:query: no such column: channel_name`
-- whenever the publish list was queried. Add it here, nullable to match the type.
ALTER TABLE publish_records ADD COLUMN channel_name TEXT;
