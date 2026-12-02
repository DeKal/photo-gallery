-- Soft-hide flag for photos (admin-only; reversible). Hidden photos drop out of
-- the default library/album listings but stay in the DB.
ALTER TABLE photos ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT FALSE;
