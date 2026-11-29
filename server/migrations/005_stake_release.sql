-- PBI-7: stake release. When a goal misses a deadline, its stake photo is
-- released once. Existing rows predate this migration and have never released
-- a stake, so both new columns are nullable. Release happens at most once
-- because the release UPDATE requires stake_released_at IS NULL; no new table
-- or index is needed.
-- When the stake was released; NULL until then.
ALTER TABLE goals ADD COLUMN IF NOT EXISTS stake_released_at TIMESTAMPTZ;
-- The calendar date in the goal's time zone that was missed.
ALTER TABLE goals ADD COLUMN IF NOT EXISTS stake_missed_date DATE;

-- IS NULL and IS NOT NULL are required: a CHECK passes when it evaluates to
-- NULL, and any = or <> comparison against NULL is NULL.
ALTER TABLE goals DROP CONSTRAINT IF EXISTS goals_stake_release_check;
ALTER TABLE goals ADD CONSTRAINT goals_stake_release_check CHECK (
  (stake_released_at IS NULL AND stake_missed_date IS NULL)
  OR (stake_released_at IS NOT NULL AND stake_missed_date IS NOT NULL)
);
