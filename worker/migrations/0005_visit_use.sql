-- Limits how many visits one person can have counted in an hour, so nobody can use up the daily
-- writes that creating, deleting and rechecking links also need. Only 1 visit in 10 is added here
-- (as 10), so the limit costs few writes. The hourly cron deletes rows from past hours.
CREATE TABLE visit_use (
  person TEXT    NOT NULL,                -- sha256 of salt + IP bucket, as in create_attempts
  hour   INTEGER NOT NULL,                -- hours since 1970
  visits INTEGER NOT NULL,                -- estimate
  PRIMARY KEY (person, hour)
) WITHOUT ROWID;
