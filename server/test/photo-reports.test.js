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

let db, app, uploadDir, image;
const password = 'a strong testing password';
const post = (client, url) => client.post(url).set('X-Stake-Request', '1');
const agent = () => request.agent(app);

async function member(name, email) {
  const client = agent();
  const response = await post(client, '/api/auth/register')
    .send({ name, email, password })
    .expect(201);
  return { client, id: response.body.user.id };
}

async function befriend(from, to) {
  const { body } = await post(from.client, '/api/friends/requests')
    .send({ addresseeId: to.id })
    .expect(201);
  await post(to.client, `/api/friends/requests/${body.request.id}/accept`).expect(200);
}

function noonZone() {
  const offset = 12 - new Date().getUTCHours();
  return offset === 0 ? 'UTC' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
}

async function checkedInGoal(owner) {
  const { body: { goal } } = await post(owner.client, '/api/goals')
    .send({
      title: 'Run every day',
      frequency: 'daily',
      deadlineTime: '23:00',
      timezone: noonZone(),
    })
    .expect(201);

  const stake = await post(owner.client, `/api/goals/${goal.id}/stake`)
    .attach('photo', image, 'stake.png')
    .expect(201);

  await post(owner.client, `/api/goals/${goal.id}/activate`).expect(200);

  const checkIn = await post(owner.client, `/api/goals/${goal.id}/check-ins`)
    .attach('photo', image, 'check-in.png')
    .expect(201);

  return {
    goal,
    stakePhotoId: stake.body.photo.id,
    checkInPhotoId: checkIn.body.checkIn.photo_id,
  };
}

before(async () => {
  if (process.env.TEST_DATABASE_URL) {
    db = connectDatabase(process.env.TEST_DATABASE_URL);
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    db = new PGlite();
  }

  await migrate(db);
  image = await sharp({
    create: { width: 12, height: 12, channels: 3, background: '#92a66e' },
  }).png().toBuffer();
});

beforeEach(async () => {
  await db.query(
    'TRUNCATE TABLE photo_reports, check_ins, friendships, photo_cleanup_queue, photos, goals, sessions, users CASCADE'
  );
  uploadDir = await mkdtemp(path.join(os.tmpdir(), 'stake-report-test-'));
  app = createApp({ db, uploadDir });
});

afterEach(async () => {
  if (uploadDir) await rm(uploadDir, { recursive: true, force: true });
});

after(async () => {
  if (db.end) await db.end();
  else await db.close();
});

test('an accepted friend can report a visible check-in photo', async () => {
  const owner = await member('Owner', 'owner@example.com');
  const reporter = await member('Reporter', 'reporter@example.com');
  await befriend(owner, reporter);
  const { checkInPhotoId } = await checkedInGoal(owner);

  const { body } = await post(reporter.client, `/api/photos/${checkInPhotoId}/reports`)
    .send({ reason: 'offensive' })
    .expect(201);

  assert.equal(body.report.photo_id, checkInPhotoId);
  assert.equal(body.report.reason, 'offensive');
  assert.equal(body.report.status, 'open');
});

test('an accepted friend can report a released stake photo', async () => {
  const owner = await member('Owner', 'owner@example.com');
  const reporter = await member('Reporter', 'reporter@example.com');
  await befriend(owner, reporter);
  const { goal, stakePhotoId } = await checkedInGoal(owner);

  await db.query(
    'UPDATE goals SET stake_released_at = $2, stake_missed_date = $3 WHERE id = $1',
    [goal.id, new Date().toISOString(), '2026-01-01']
  );

  await post(reporter.client, `/api/photos/${stakePhotoId}/reports`)
    .send({ reason: 'self_harm' })
    .expect(201);
});

test('invalid reasons, duplicate reports, and inaccessible photos are rejected', async () => {
  const owner = await member('Owner', 'owner@example.com');
  const reporter = await member('Reporter', 'reporter@example.com');
  const stranger = await member('Stranger', 'stranger@example.com');
  await befriend(owner, reporter);
  const { checkInPhotoId, stakePhotoId } = await checkedInGoal(owner);

  await post(reporter.client, `/api/photos/${checkInPhotoId}/reports`)
    .send({ reason: 'something_else' })
    .expect(400);

  await post(reporter.client, `/api/photos/${checkInPhotoId}/reports`)
    .send({ reason: 'explicit_material' })
    .expect(201);

  await post(reporter.client, `/api/photos/${checkInPhotoId}/reports`)
    .send({ reason: 'explicit_material' })
    .expect(409);

  await post(stranger.client, `/api/photos/${checkInPhotoId}/reports`)
    .send({ reason: 'offensive' })
    .expect(404);

  await post(reporter.client, `/api/photos/${stakePhotoId}/reports`)
    .send({ reason: 'offensive' })
    .expect(404);
});

test('a signed-out user cannot report a photo', async () => {
  await request(app)
    .post(`/api/photos/${randomUUID()}/reports`)
    .set('X-Stake-Request', '1')
    .send({ reason: 'offensive' })
    .expect(401);
});