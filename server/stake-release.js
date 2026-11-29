// A goal misses its judged day when the clock in its own zone is past
// deadline_time on that day and the day has no check-in. A weekly goal is
// judged on the last day of its ISO week, against the check-ins in that week.
// The subquery is the PBI-7 eligibility query, which returns judge_date as a
// DATE so it can be assigned to stake_missed_date. $1 overrides the clock the
// judgement uses (tests pass a fixed instant), while stake_released_at always
// records the real time of the release.
const releaseMissed = `UPDATE goals SET stake_released_at = now(), stake_missed_date = e.judge_date
FROM (
  SELECT g.id, j.judge_date
  FROM goals g
  CROSS JOIN LATERAL (
    SELECT CASE WHEN (COALESCE($1::timestamptz, now()) AT TIME ZONE g.timezone)::time > g.deadline_time
                THEN (COALESCE($1::timestamptz, now()) AT TIME ZONE g.timezone)::date
                ELSE (COALESCE($1::timestamptz, now()) AT TIME ZONE g.timezone)::date - 1 END AS judge_date
  ) j
  WHERE g.status = 'active'
    AND g.stake_released_at IS NULL
    AND EXISTS (SELECT 1 FROM photos p WHERE p.goal_id = g.id AND p.kind = 'stake')
    AND (g.activated_at AT TIME ZONE g.timezone)::date <= j.judge_date
    AND (
      (g.frequency = 'daily'
        AND NOT EXISTS (SELECT 1 FROM check_ins c WHERE c.goal_id = g.id AND c.local_date = j.judge_date))
      OR
      -- The ::timestamp cast matches GET /api/goals/:id/check-ins, so the two
      -- agree on when a week starts. The upper bound matters when judge_date is
      -- yesterday: check-ins made today belong to the next week.
      (g.frequency = 'weekly'
        AND j.judge_date = date_trunc('week', j.judge_date::timestamp)::date + 6
        AND (SELECT count(*) FROM check_ins c
             WHERE c.goal_id = g.id
               AND c.local_date >= date_trunc('week', j.judge_date::timestamp)::date
               AND c.local_date <= j.judge_date) < g.times_per_week)
    )
) e
WHERE goals.id = e.id AND goals.stake_released_at IS NULL
RETURNING goals.id`;

export async function releaseMissedStakes({ db, now = null, logger = console }) {
  // One statement, so both columns are set together as goals_stake_release_check
  // requires. The outer stake_released_at IS NULL is what makes overlapping
  // passes release at most once: a pass that waited on another's row lock
  // rechecks it against the committed row and skips the goal.
  const { rows } = await db.query(releaseMissed, [now]);
  return { released: rows.length };
}

export function startStakeRelease(options, intervalMs = 60000) {
  let pending;
  function run() {
    if (pending) return;
    pending = releaseMissedStakes(options)
      .catch(error => (options.logger ?? console).warn('Stake release will retry:', error.code ?? error.name))
      .finally(() => { pending = undefined; });
  }
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return async () => { clearInterval(timer); await pending; };
}
