import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import sharp from 'sharp';
import { randomUUID } from 'node:crypto';
import { createApp } from '../app.js';
import { connectDatabase } from '../db.js';
import { migrate } from '../migrate.js';
import { releaseMissedStakes } from '../stake-release.js';

let db, app, uploadDir;
const password = 'a strong testing password';
const post = (agent, url) => agent.post(url).set('X-Stake-Request', '1');
function agent() { return request.agent(app); }
async function register(client, email = 'miguel@example.com', extras = {}) {
  return post(client, '/api/auth/register').send({ name: 'Miguel', email, password, ...extras }).expect(201);
}
// A fixed-offset zone where it is currently about noon, so a 23:00 deadline is
// open and a 01:00 deadline has passed whenever the suite runs. Etc/GMT signs
// are inverted: Etc/GMT-5 is five hours ahead of UTC.
function noonZone() {
  const offset = 12 - new Date().getUTCHours();
  return offset === 0 ? 'UTC' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
}
async function goal(client, extras = {}) {
  const res = await post(client, '/api/goals')
    .send({ title: 'Study every day', frequency: 'daily', deadlineTime: '23:00', timezone: noonZone(), ...extras }).expect(201);
  return res.body.goal;
}
async function photoBuffer(format = 'png') {
  return sharp({ create: { width: 12, height: 12, channels: 3, background: '#92a66e' } }).toFormat(format).toBuffer();
}
async function activeGoal(client, extras = {}) {
  const g = await goal(client, extras);
  await post(client, `/api/goals/${g.id}/stake`).attach('photo', await photoBuffer(), 'stake.png').expect(201);
  return (await post(client, `/api/goals/${g.id}/activate`).expect(200)).body.goal;
}
let proof;
// Returns the supertest request (not a promise) so callers can chain .expect().
function checkIn(client, goalId) {
  return post(client, `/api/goals/${goalId}/check-ins`).attach('photo', proof, 'proof.jpg');
}

// The API only records check-ins for today, so past days are inserted directly.
async function checkInOn(goalId, localDate) {
  const photoId = randomUUID();
  await db.query(`INSERT INTO photos (id, goal_id, storage_key, content_type, byte_size, kind)
    VALUES ($1, $2, $3, 'image/webp', 1, 'checkin')`, [photoId, goalId, `${photoId}.webp`]);
  await db.query('INSERT INTO check_ins (id, goal_id, photo_id, local_date) VALUES ($1, $2, $3, $4)',
    [randomUUID(), goalId, photoId, localDate]);
}
async function stakeState(goalId) {
  const { rows: [row] } = await db.query(`SELECT stake_released_at, to_char(stake_missed_date, 'YYYY-MM-DD') AS missed
    FROM goals WHERE id = $1`, [goalId]);
  return row;
}
// The local calendar date in a zone, daysAgo days before today.
async function localDay(timezone, daysAgo = 0) {
  const { rows: [{ day }] } = await db.query("SELECT to_char((now() AT TIME ZONE $1)::date - $2::int, 'YYYY-MM-DD') AS day", [timezone, daysAgo]);
  return day;
}
// Weekly cases judge a fixed clock so they pass on any day of the week. Their
// goals are activated long before it, since the real activation time is later.
const sundayNoon = '2026-11-29T12:00:00Z';
const mondayNoon = '2026-11-30T12:00:00Z';
async function weeklyGoal(client, timesPerWeek, deadlineTime) {
  const g = await activeGoal(client, { frequency: 'weekly', timesPerWeek, deadlineTime, timezone: 'UTC' });
  await db.query("UPDATE goals SET activated_at = '2026-11-01T00:00:00Z' WHERE id = $1", [g.id]);
  return g;
}

before(async () => {
  if (process.env.TEST_DATABASE_URL) {
    // Only use a dedicated disposable test database: each test truncates these tables.
    db = connectDatabase(process.env.TEST_DATABASE_URL);
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    db = new PGlite();
  }
  await migrate(db);
  proof = await photoBuffer('jpeg');
});
beforeEach(async () => {
  await db.query('TRUNCATE TABLE check_ins, friendships, photo_cleanup_queue, photos, goals, sessions, users CASCADE');
  uploadDir = await mkdtemp(path.join(os.tmpdir(), 'stake-test-'));
  app = createApp({ db, uploadDir });
});
afterEach(async () => { if (uploadDir) await rm(uploadDir, { recursive: true, force: true }); });
after(async () => {
  if (db.end) await db.end(); else await db.close();
});

test('a daily goal past its deadline with no check-in releases its stake for that local day', async () => {
  const client = agent();
  await register(client);
  const g = await activeGoal(client, { deadlineTime: '01:00' });
  assert.deepEqual(await releaseMissedStakes({ db }), { released: 1 });
  const state = await stakeState(g.id);
  assert.ok(state.stake_released_at);
  assert.equal(state.missed, await localDay(g.timezone));
});

test('a daily goal checked in today is not released after its deadline', async () => {
  const client = agent();
  await register(client);
  const g = await activeGoal(client);
  await checkIn(client, g.id).expect(201);
  // Check in while the window is open, then move the deadline behind the clock.
  await db.query("UPDATE goals SET deadline_time = '01:00' WHERE id = $1", [g.id]);
  assert.deepEqual(await releaseMissedStakes({ db }), { released: 0 });
  assert.equal((await stakeState(g.id)).stake_released_at, null);
});

test('a daily goal before today’s deadline is not released', async () => {
  const client = agent();
  await register(client);
  // Judged day is yesterday, which had a check-in; today has none yet.
  const g = await activeGoal(client, { deadlineTime: '23:00' });
  await db.query("UPDATE goals SET activated_at = now() - interval '30 days' WHERE id = $1", [g.id]);
  await checkInOn(g.id, await localDay(g.timezone, 1));
  assert.deepEqual(await releaseMissedStakes({ db }), { released: 0 });
  assert.equal((await stakeState(g.id)).stake_released_at, null);
});

test('a draft goal that otherwise qualifies is not released', async () => {
  const client = agent();
  await register(client);
  const g = await goal(client, { deadlineTime: '01:00' });
  await post(client, `/api/goals/${g.id}/stake`).attach('photo', await photoBuffer(), 'stake.png').expect(201);
  // An activation time leaves status as the only thing excluding it.
  await db.query("UPDATE goals SET activated_at = now() - interval '30 days' WHERE id = $1", [g.id]);
  assert.deepEqual(await releaseMissedStakes({ db }), { released: 0 });
  assert.equal((await stakeState(g.id)).stake_released_at, null);
});

test('an active goal with a check-in photo but no stake photo is not released', async () => {
  const client = agent();
  await register(client);
  const g = await activeGoal(client, { deadlineTime: '01:00' });
  await db.query("UPDATE photos SET kind = 'checkin' WHERE goal_id = $1", [g.id]);
  assert.deepEqual(await releaseMissedStakes({ db }), { released: 0 });
  assert.equal((await stakeState(g.id)).stake_released_at, null);
});

test('a goal activated today is never judged for yesterday', async () => {
  const client = agent();
  await register(client);
  // Deadline still open, so the judged day is yesterday, which had no check-in.
  const g = await activeGoal(client, { deadlineTime: '23:00' });
  assert.deepEqual(await releaseMissedStakes({ db }), { released: 0 });
  assert.equal((await stakeState(g.id)).stake_released_at, null);
});

test('a weekly goal short of its target on the last day of the week is released', async () => {
  const client = agent();
  await register(client);
  const g = await weeklyGoal(client, 3, '01:00');
  // Monday and Friday count; the Sunday before belongs to last week.
  for (const day of ['2026-11-23', '2026-11-27', '2026-11-22']) await checkInOn(g.id, day);
  assert.deepEqual(await releaseMissedStakes({ db, now: sundayNoon }), { released: 1 });
  assert.equal((await stakeState(g.id)).missed, '2026-11-29');
});

test('a weekly goal that met its target is not released on the last day of the week', async () => {
  const client = agent();
  await register(client);
  const g = await weeklyGoal(client, 2, '01:00');
  for (const day of ['2026-11-23', '2026-11-29']) await checkInOn(g.id, day);
  assert.deepEqual(await releaseMissedStakes({ db, now: sundayNoon }), { released: 0 });
  assert.equal((await stakeState(g.id)).stake_released_at, null);
});

test('a check-in today does not count toward the week judged yesterday', async () => {
  const client = agent();
  await register(client);
  // Monday before the deadline, so the judged day is Sunday. Today's check-in
  // belongs to the next week: counting it would meet the target and hide the miss.
  const g = await weeklyGoal(client, 2, '23:00');
  for (const day of ['2026-11-23', '2026-11-30']) await checkInOn(g.id, day);
  assert.deepEqual(await releaseMissedStakes({ db, now: mondayNoon }), { released: 1 });
  assert.equal((await stakeState(g.id)).missed, '2026-11-29');
});

test('an already released goal is not released again and keeps both columns', async () => {
  const client = agent();
  await register(client);
  const g = await activeGoal(client, { deadlineTime: '01:00' });
  await db.query(`UPDATE goals SET stake_released_at = '2026-11-01T00:00:00Z', stake_missed_date = '2026-10-31' WHERE id = $1`, [g.id]);
  const before = await stakeState(g.id);
  assert.deepEqual(await releaseMissedStakes({ db }), { released: 0 });
  assert.deepEqual(await stakeState(g.id), before);
  assert.equal(before.missed, '2026-10-31');
});

test('stake_released_at and stake_missed_date are always set together', async () => {
  const client = agent();
  await register(client);
  const released = await activeGoal(client, { deadlineTime: '01:00' });
  const kept = await activeGoal(client, { deadlineTime: '23:00' });
  assert.deepEqual(await releaseMissedStakes({ db }), { released: 1 });
  const { rows } = await db.query('SELECT id FROM goals WHERE (stake_released_at IS NULL) <> (stake_missed_date IS NULL)');
  assert.deepEqual(rows, []);
  assert.ok((await stakeState(released.id)).stake_released_at);
  assert.deepEqual(await stakeState(kept.id), { stake_released_at: null, missed: null });
  // The constraint rejects either column on its own.
  await assert.rejects(db.query('UPDATE goals SET stake_released_at = now() WHERE id = $1', [kept.id]), { code: '23514' });
  await assert.rejects(db.query("UPDATE goals SET stake_missed_date = '2026-11-01' WHERE id = $1", [kept.id]), { code: '23514' });
  await assert.rejects(db.query('UPDATE goals SET stake_missed_date = NULL WHERE id = $1', [released.id]), { code: '23514' });
});

// PGlite is a single in-process connection that runs one query at a time, so
// it can never interleave two passes. Only a real PostgreSQL pool can show that
// the outer stake_released_at IS NULL stops a second, overlapping pass.
const realPostgres = { skip: !process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL: PGlite cannot run queries concurrently' };

test('two concurrent passes release a goal exactly once', realPostgres, async () => {
  const client = agent();
  await register(client);
  const g = await activeGoal(client, { deadlineTime: '01:00' });
  const results = await Promise.all([releaseMissedStakes({ db }), releaseMissedStakes({ db })]);
  assert.equal(results[0].released + results[1].released, 1);
  assert.deepEqual(await releaseMissedStakes({ db }), { released: 0 });
  assert.ok((await stakeState(g.id)).stake_released_at);
});

test('a pass blocked by an uncommitted release skips the goal once it commits', realPostgres, async () => {
  const client = agent();
  await register(client);
  const g = await activeGoal(client, { deadlineTime: '01:00' });
  // Promise.all may let one pass finish before the other starts. Force the
  // overlap: hold the first release open, let the second wait on its row lock,
  // then commit. The second pass must recheck the committed row and skip it.
  const first = await db.connect();
  try {
    await first.query('BEGIN');
    assert.deepEqual(await releaseMissedStakes({ db: first }), { released: 1 });
    const second = releaseMissedStakes({ db });
    for (let waited = 0; ; waited += 10) {
      const { rows: [{ waiting }] } = await db.query(`SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      if (waiting) break;
      if (waited > 5000) throw new Error('The second pass never waited on the row lock.');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const { stake_released_at: committed } = await first.query('COMMIT').then(() => stakeState(g.id));
    assert.deepEqual(await second, { released: 0 });
    assert.deepEqual((await stakeState(g.id)).stake_released_at, committed);
  } finally {
    // A no-op after COMMIT; ends the transaction if an assertion failed first.
    await first.query('ROLLBACK').catch(() => {});
    first.release();
  }
});
