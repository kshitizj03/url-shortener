-- Links are screened again every day, not only when created (see recheckLinks).
ALTER TABLE links ADD COLUMN checked_at INTEGER NOT NULL DEFAULT 0; -- last Safe Browsing check; 0 = due now
ALTER TABLE links ADD COLUMN blocked    INTEGER NOT NULL DEFAULT 0; -- 1 = flagged as unsafe, not redirected
CREATE INDEX links_checked ON links (checked_at);
