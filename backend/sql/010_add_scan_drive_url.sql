-- Optional Google Drive folder for a local scan: maps local files to Drive ids
-- by basename (no download) so the UI can show images straight from Drive.
ALTER TABLE scans ADD COLUMN IF NOT EXISTS drive_url TEXT;
