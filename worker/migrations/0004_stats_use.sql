-- Limits how many database rows one person can read by opening stats, so nobody can use up the
-- free daily allowance that redirects also need. One row per person: each view moves busy_until
-- forward by what it costs, and a person whose busy_until is too far ahead has to wait.
-- The hourly cron deletes rows whose busy_until has passed.
CREATE TABLE stats_use (
  person     TEXT    PRIMARY KEY,         -- sha256 of salt + IP bucket, as in create_attempts
  busy_until INTEGER NOT NULL             -- unix milliseconds
) WITHOUT ROWID;
