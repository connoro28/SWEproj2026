import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import sharp from 'sharp';
import { createApp } from '../app.js';
import { connectDatabase } from '../db.js';
import { migrate } from '../migrate.js';

let db, app, uploadDir, image;
const password = 'a strong testing password';
const post = (client, url) => client.post(url).set('X-Stake-Request', '1');
const agent = () => request.agent(app);

async function member(name, email, role = 'member') {
  const client = agent();
  const response = await post(client, '/api/auth/register')
    .send({ name, email, password })
    .expect(201);
  if (role === 'admin') await db.query("UPDATE users SET role = 'admin' WHERE id = $1", [response.body.user.id]);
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
    .send({ title: 'Run every day', frequency: 'daily', deadlineTime: '23:00', timezone: noonZone() })
    .expect(201);
  const stake = await post(owner.client, `/api/goals/${goal.id}/stake`)
    .attach('photo', image, 'stake.png')
    .expect(201);
  await post(owner.client, `/api/goals/${goal.id}/activate`).expect(200);
  const checkIn = await post(owner.client, `/api/goals/${goal.id}/check-ins`)
    .attach('photo', image, 'check-in.png')
    .expect(201);
  return { goal, stakePhotoId: stake.body.photo.id, checkInPhotoId: checkIn.body.checkIn.photo_id };
}

async function reportPhoto(reporter, photoId, reason = 'offensive') {
  const { body } = await post(reporter.client, `/api/photos/${photoId}/reports`)
    .send({ reason })
    .expect(201);
  return body.report;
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
  uploadDir = await mkdtemp(path.join(os.tmpdir(), 'stake-admin-report-test-'));
  app = createApp({ db, uploadDir });
});

afterEach(async () => {
  if (uploadDir) await rm(uploadDir, { recursive: true, force: true });
});

after(async () => {
  if (db.end) await db.end();
  else await db.close();
});

test('only an administrator can list reports or review them', async () => {
  const user = await member('Member', 'member@example.com');
  await user.client.get('/api/admin/photo-reports').expect(403);
  await post(user.client, `/api/admin/photo-reports/${'00000000-0000-4000-8000-000000000000'}/review`)
    .send({ action: 'verify' })
    .expect(403);
});

test('an administrator can view a reported photo and see its report details', async () => {
  const owner = await member('Owner', 'owner@example.com');
  const reporter = await member('Reporter', 'reporter@example.com');
  const admin = await member('Admin', 'admin@example.com', 'admin');
  await befriend(owner, reporter);
  const { checkInPhotoId } = await checkedInGoal(owner);
  const report = await reportPhoto(reporter, checkInPhotoId, 'self_harm');

  await admin.client.get(`/api/photos/${checkInPhotoId}`).expect(200).expect('Content-Type', /image\/webp/);
  const { body } = await admin.client.get('/api/admin/photo-reports').expect(200);
  assert.equal(body.reports.length, 1);
  assert.equal(body.reports[0].id, report.id);
  assert.equal(body.reports[0].reason, 'self_harm');
  assert.equal(body.reports[0].photo_kind, 'checkin');
  assert.equal(body.reports[0].owner_name, 'Owner');
  assert.equal(body.reports[0].reporter_name, 'Reporter');
});

test('verifying a photo closes every open report for it and keeps the photo', async () => {
  const owner = await member('Owner', 'owner@example.com');
  const reporterA = await member('Reporter A', 'reporter-a@example.com');
  const reporterB = await member('Reporter B', 'reporter-b@example.com');
  const admin = await member('Admin', 'admin@example.com', 'admin');
  await befriend(owner, reporterA);
  await befriend(owner, reporterB);
  const { checkInPhotoId } = await checkedInGoal(owner);
  const reportA = await reportPhoto(reporterA, checkInPhotoId, 'offensive');
  await reportPhoto(reporterB, checkInPhotoId, 'not_contributing_to_goal');

  await post(admin.client, `/api/admin/photo-reports/${reportA.id}/review`)
    .send({ action: 'verify' })
    .expect(200)
    .expect(({ body }) => assert.equal(body.status, 'dismissed'));

  const { rows } = await db.query('SELECT status, reviewed_by, reviewed_at FROM photo_reports ORDER BY reporter_id');
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.status === 'dismissed'));
  assert.ok(rows.every(row => row.reviewed_by === admin.id && row.reviewed_at));
  await admin.client.get(`/api/photos/${checkInPhotoId}`).expect(200);
});

test('removing a reported check-in deletes its photo and queues file cleanup', async () => {
  const owner = await member('Owner', 'owner@example.com');
  const reporter = await member('Reporter', 'reporter@example.com');
  const admin = await member('Admin', 'admin@example.com', 'admin');
  await befriend(owner, reporter);
  const { checkInPhotoId } = await checkedInGoal(owner);
  const report = await reportPhoto(reporter, checkInPhotoId);
  const { rows: [photo] } = await db.query('SELECT storage_key FROM photos WHERE id = $1', [checkInPhotoId]);
  const photoPath = path.join(uploadDir, photo.storage_key);
  await access(photoPath);

  await post(admin.client, `/api/admin/photo-reports/${report.id}/review`)
    .send({ action: 'remove' })
    .expect(200)
    .expect(({ body }) => assert.equal(body.status, 'removed'));

  assert.equal((await db.query('SELECT id FROM photos WHERE id = $1', [checkInPhotoId])).rows.length, 0);
  assert.equal((await db.query('SELECT id FROM check_ins WHERE photo_id = $1', [checkInPhotoId])).rows.length, 0);
  const { rows: [savedReport] } = await db.query('SELECT photo_id, status, reviewed_by, reviewed_at FROM photo_reports WHERE id = $1', [report.id]);
  assert.deepEqual(savedReport, { photo_id: null, status: 'removed', reviewed_by: admin.id, reviewed_at: savedReport.reviewed_at });
  assert.ok(savedReport.reviewed_at);
  await assert.rejects(access(photoPath), { code: 'ENOENT' });
  await admin.client.get(`/api/photos/${checkInPhotoId}`).expect(404);
});

test('review actions are validated and closed reports cannot be reviewed again', async () => {
  const owner = await member('Owner', 'owner@example.com');
  const reporter = await member('Reporter', 'reporter@example.com');
  const admin = await member('Admin', 'admin@example.com', 'admin');
  await befriend(owner, reporter);
  const { checkInPhotoId } = await checkedInGoal(owner);
  const report = await reportPhoto(reporter, checkInPhotoId);

  await post(admin.client, `/api/admin/photo-reports/${report.id}/review`)
    .send({ action: 'ignore' })
    .expect(400);
  await post(admin.client, `/api/admin/photo-reports/${report.id}/review`)
    .send({ action: 'verify' })
    .expect(200);
  await post(admin.client, `/api/admin/photo-reports/${report.id}/review`)
    .send({ action: 'verify' })
    .expect(404);
});
