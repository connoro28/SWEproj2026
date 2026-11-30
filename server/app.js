import express from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import multer from 'multer';
import bcrypt from 'bcryptjs';
import sharp from 'sharp';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdir, writeFile, unlink, readFile } from 'node:fs/promises';
import path from 'node:path';
import { cleanupDeletedPhotos } from './photo-cleanup.js';

const COOKIE = 'stake_session';
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const hashToken = token => createHash('sha256').update(token).digest('hex');
const publicUser = ({ id, name, email, role }) => ({ id, name, email, role });
// What one member may see of another. Never add email: it is private to its owner.
const memberSummary = ({ id, name }) => ({ id, name });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 0 } });
const fail = (res, status, message) => res.status(status).json({ error: message });
const deadlinePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const timeZones = new Set(Intl.supportedValuesOf('timeZone'));
const photoReportReasons = new Set([
  'explicit_material',
  'self_harm',
  'offensive',
  'not_contributing_to_goal',
]);
// supportedValuesOf lists only canonical names, but browsers also report valid
// IANA aliases (UTC, Asia/Kolkata, Europe/Kyiv), so fall back to asking Intl.
// The name pattern rejects UTC offsets such as +05:00, which Intl also accepts.
function validTimeZone(zone) {
  if (typeof zone !== 'string') return false;
  if (timeZones.has(zone)) return true;
  if (zone.length > 64 || !/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(zone)) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch { return false; }
}

export function createApp({ db, uploadDir, appOrigin = 'http://localhost:5173', production = false, serveFrontend = production, trustProxyHops = 0 }) {
  const app = express();
  const photosDir = path.resolve(uploadDir);
  if (!Number.isSafeInteger(trustProxyHops) || trustProxyHops < 0) throw new Error('TRUST_PROXY_HOPS must be a non-negative integer.');
  if (trustProxyHops > 0) app.set('trust proxy', trustProxyHops);
  app.disable('x-powered-by');
  app.use(helmet({ strictTransportSecurity: production ? undefined : false }));
  app.use(express.json({ limit: '16kb' }));
  app.use(cookieParser());

  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      if (req.get('X-Stake-Request') !== '1' || (req.get('Origin') && req.get('Origin') !== appOrigin)) {
        return fail(res, 403, 'This request did not come from the Stake app.');
      }
    }
    next();
  });

  app.get('/api/health', async (_req, res) => {
    await db.query('SELECT 1');
    res.json({ status: 'ok' });
  });

  const authLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'Too many attempts. Please try again in 15 minutes.' } });

  async function sessionUser(req, res, next) {
    const token = req.cookies[COOKIE];
    if (!token || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return fail(res, 401, 'Please log in to continue.');
    const { rows } = await db.query(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now() AND u.account_status = 'active'`, [hashToken(token)]);
    if (!rows.length) return fail(res, 401, 'Your session has expired. Please log in again.');
    req.user = rows[0];
    next();
  }

  async function beginSession(req, res, user) {
    if (req.cookies[COOKIE]) await db.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(req.cookies[COOKIE])]);
    await db.query('DELETE FROM sessions WHERE expires_at <= now()');
    const token = randomBytes(32).toString('hex');
    await db.query('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
      [hashToken(token), user.id, new Date(Date.now() + SESSION_MS)]);
    res.cookie(COOKIE, token, { httpOnly: true, secure: production, sameSite: 'lax', path: '/', maxAge: SESSION_MS });
  }

  app.post('/api/auth/register', authLimit, async (req, res) => {
    const { name, email, password } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 80 ||
        typeof email !== 'string' || email.trim().length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ||
        typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password) > 72) {
      return fail(res, 400, 'Enter a name, a valid email, and a password of at least 12 characters.');
    }
    const passwordHash = await bcrypt.hash(password, 12);
    let user;
    try {
      const { rows } = await db.query(`INSERT INTO users (id, name, email, password_hash)
        VALUES ($1, $2, $3, $4) RETURNING id, name, email, role`,
      [randomUUID(), name.trim(), email.trim().toLowerCase(), passwordHash]);
      user = rows[0];
    } catch (error) {
      if (error.code === '23505') return fail(res, 409, 'An account with that email already exists.');
      throw error;
    }
    await beginSession(req, res, user);
    res.status(201).json({ user: publicUser(user) });
  });

  app.post('/api/auth/login', authLimit, async (req, res) => {
    const { email, password } = req.body ?? {};
    if (typeof email !== 'string' || email.length > 254 || typeof password !== 'string' || Buffer.byteLength(password) > 72) {
      return fail(res, 400, 'Enter your email and password.');
    }
    const { rows } = await db.query('SELECT * FROM users WHERE email = $1', [email.trim().toLowerCase()]);
    const user = rows[0];
    // A valid fixed bcrypt hash avoids a fast response for nonexistent accounts.
    const matched = await bcrypt.compare(password, user?.password_hash ?? '$2b$12$R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW');
    if (!matched || !user || user.account_status !== 'active') return fail(res, 401, 'Email or password is incorrect.');
    await beginSession(req, res, user);
    res.json({ user: publicUser(user) });
  });

  app.get('/api/auth/me', sessionUser, (req, res) => res.json({ user: publicUser(req.user) }));
  app.post('/api/auth/logout', async (req, res) => {
    if (req.cookies[COOKIE]) await db.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(req.cookies[COOKIE])]);
    res.clearCookie(COOKIE, { httpOnly: true, secure: production, sameSite: 'lax', path: '/' });
    res.status(204).end();
  });

  app.get('/api/goals', sessionUser, async (req, res) => {
    const { rows } = await db.query(`SELECT g.*, p.id AS stake_photo_id FROM goals g
      LEFT JOIN photos p ON p.goal_id = g.id AND p.kind = 'stake' WHERE g.owner_id = $1 ORDER BY g.created_at DESC`, [req.user.id]);
    res.json({ goals: rows });
  });

  app.post('/api/goals', sessionUser, async (req, res) => {
    const { title, description = '', targetDate = null, frequency, deadlineTime, timezone, timesPerWeek } = req.body ?? {};
    const validDate = targetDate === null || (typeof targetDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(targetDate) &&
      Number.isFinite(Date.parse(targetDate)) && new Date(targetDate).toISOString().slice(0, 10) === targetDate);
    if (typeof title !== 'string' || !title.trim() || title.trim().length > 120 || typeof description !== 'string' || description.length > 1000 || !validDate) {
      return fail(res, 400, 'Enter a goal title (up to 120 characters), a short description, and a valid target date.');
    }
    if (frequency !== 'daily' && frequency !== 'weekly') return fail(res, 400, 'Choose a frequency: daily or weekly.');
    if (frequency === 'weekly' && !(Number.isInteger(timesPerWeek) && timesPerWeek >= 1 && timesPerWeek <= 7)) {
      return fail(res, 400, 'Weekly goals need a number of times per week from 1 to 7.');
    }
    if (frequency === 'daily' && timesPerWeek !== undefined) return fail(res, 400, 'Daily goals cannot set times per week.');
    if (typeof deadlineTime !== 'string' || !deadlinePattern.test(deadlineTime)) {
      return fail(res, 400, 'Enter a deadline time in 24-hour HH:MM format, such as 21:00.');
    }
    if (!validTimeZone(timezone)) return fail(res, 400, 'The time zone is not a recognized IANA time zone, such as America/New_York.');
    const { rows } = await db.query(`INSERT INTO goals (id, owner_id, title, description, target_date, frequency, times_per_week, deadline_time, timezone)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`, [randomUUID(), req.user.id, title.trim(), description.trim(), targetDate,
      frequency, frequency === 'weekly' ? timesPerWeek : null, deadlineTime, timezone]);
    res.status(201).json({ goal: { ...rows[0], stake_photo_id: null } });
  });

  async function ownGoal(req, res, next) {
    if (!uuid.test(req.params.id)) return fail(res, 404, 'Goal not found.');
    const { rows } = await db.query('SELECT id FROM goals WHERE id = $1 AND owner_id = $2', [req.params.id, req.user.id]);
    if (!rows.length) return fail(res, 404, 'Goal not found.');
    next();
  }

  // Activation is one-way: there is deliberately no endpoint to edit or deactivate an active goal.
  app.post('/api/goals/:id/activate', sessionUser, ownGoal, async (req, res) => {
    let rows;
    try {
      // The status and photo conditions are in the UPDATE, so concurrent requests activate a goal at most once.
      ({ rows } = await db.query(`UPDATE goals g SET status = 'active', activated_at = now()
        WHERE g.id = $1 AND g.status = 'draft' AND EXISTS (SELECT 1 FROM photos p WHERE p.goal_id = g.id AND p.kind = 'stake')
        RETURNING g.*, (SELECT p.id FROM photos p WHERE p.goal_id = g.id AND p.kind = 'stake') AS stake_photo_id`, [req.params.id]));
    } catch (error) {
      // goals_active_schedule_check: drafts created before 002_goal_scheduling have no schedule.
      if (error.code === '23514') return fail(res, 409, 'This goal has no schedule, so it cannot be activated.');
      throw error;
    }
    if (rows.length) return res.json({ goal: rows[0] });
    const { rows: [current] } = await db.query('SELECT status FROM goals WHERE id = $1', [req.params.id]);
    if (current?.status === 'active') return fail(res, 409, 'This goal is already active.');
    return fail(res, 409, 'Add a stake photo before activating this goal.');
  });

  const uploadLimit = () => rateLimit({ windowMs: 15 * 60 * 1000, limit: 40 });
  const unsupportedImage = 'This file is not a supported image. Use a JPEG, PNG, or WebP of at most 5 MB.';

  // Decodes an uploaded image, re-encodes it as WebP, and writes it to private storage.
  // Returns null when the upload is not a supported still image. The caller records
  // the photo row and must unlink filePath if that fails.
  async function storePhoto(buffer) {
    let image;
    try {
      const decoder = sharp(buffer, { limitInputPixels: 16000000, animated: false });
      const metadata = await decoder.metadata();
      if (!['jpeg', 'png', 'webp'].includes(metadata.format) || (metadata.pages ?? 1) > 1) throw new Error('Unsupported image');
      // Re-encoding removes uploaded filenames, location metadata, and non-image payloads.
      image = await decoder.rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).webp({ quality: 85 }).toBuffer();
    } catch {
      return null;
    }
    const id = randomUUID();
    const storageKey = `${id}.webp`;
    const filePath = path.join(photosDir, storageKey);
    await mkdir(photosDir, { recursive: true, mode: 0o700 });
    await writeFile(filePath, image, { mode: 0o600, flag: 'wx' });
    return { id, storageKey, filePath, byteSize: image.length };
  }

  app.post('/api/goals/:id/stake', sessionUser, ownGoal, uploadLimit(), upload.single('photo'), async (req, res) => {
    if (!req.file) return fail(res, 400, 'Choose a JPEG, PNG, or WebP photo.');
    const photo = await storePhoto(req.file.buffer);
    if (!photo) return fail(res, 400, unsupportedImage);
    try {
      await db.query('INSERT INTO photos (id, goal_id, storage_key, content_type, byte_size) VALUES ($1, $2, $3, $4, $5)',
        [photo.id, req.params.id, photo.storageKey, 'image/webp', photo.byteSize]);
    } catch (error) {
      await unlink(photo.filePath);
      if (error.code === '23505') return fail(res, 409, 'This goal already has a stake photo.');
      throw error;
    }
    res.status(201).json({ photo: { id: photo.id, url: `/api/photos/${photo.id}` } });
  });

  // Deadlines apply per local day for daily and weekly goals alike, with no grace period.
  // Postgres computes the goal's local date and time from its own tzdata.
  app.post('/api/goals/:id/check-ins', sessionUser, ownGoal, uploadLimit(), upload.single('photo'), async (req, res) => {
    if (!req.file) return fail(res, 400, 'Choose a JPEG, PNG, or WebP photo.');
    const photo = await storePhoto(req.file.buffer);
    if (!photo) return fail(res, 400, unsupportedImage);
    let rows;
    try {
      // One statement: eligibility is checked in the same INSERT, and a refused or duplicate
      // check-in leaves no photo row behind, so concurrent requests cannot both succeed.
      ({ rows } = await db.query(`WITH eligible AS (
          SELECT g.id, (now() AT TIME ZONE g.timezone)::date AS local_date FROM goals g
          WHERE g.id = $3 AND g.owner_id = $4 AND g.status = 'active'
            AND (now() AT TIME ZONE g.timezone)::time <= g.deadline_time
        ), photo AS (
          INSERT INTO photos (id, goal_id, storage_key, content_type, byte_size, kind)
          SELECT $2, id, $5, 'image/webp', $6, 'checkin' FROM eligible RETURNING id
        )
        INSERT INTO check_ins (id, goal_id, photo_id, local_date)
        SELECT $1, eligible.id, photo.id, eligible.local_date FROM eligible, photo
        RETURNING id, to_char(local_date, 'YYYY-MM-DD') AS local_date, submitted_at, photo_id`,
      [randomUUID(), photo.id, req.params.id, req.user.id, photo.storageKey, photo.byteSize]));
    } catch (error) {
      await unlink(photo.filePath);
      // check_ins (goal_id, local_date): one check-in per local day.
      if (error.code === '23505') return fail(res, 409, 'You already checked in today.');
      throw error;
    }
    if (rows.length) return res.status(201).json({ checkIn: rows[0] });
    await unlink(photo.filePath);
    const { rows: [current] } = await db.query('SELECT status FROM goals WHERE id = $1', [req.params.id]);
    if (current?.status !== 'active') return fail(res, 409, 'Activate this goal before checking in.');
    return fail(res, 409, "Today's deadline has passed.");
  });

  app.get('/api/goals/:id/check-ins', sessionUser, ownGoal, async (req, res) => {
    // local_date is returned as text: a DATE parsed into a JS Date shifts with the server's zone.
    const { rows: checkIns } = await db.query(`SELECT id, to_char(local_date, 'YYYY-MM-DD') AS local_date, submitted_at, photo_id
      FROM check_ins WHERE goal_id = $1 ORDER BY local_date DESC`, [req.params.id]);
    // date_trunc('week') starts the ISO week on Monday, in the goal's own zone.
    const { rows: [goal] } = await db.query(`SELECT g.frequency, g.times_per_week,
        EXISTS (SELECT 1 FROM check_ins c WHERE c.goal_id = g.id AND c.local_date = (now() AT TIME ZONE g.timezone)::date) AS today_done,
        (SELECT count(*)::int FROM check_ins c WHERE c.goal_id = g.id
          AND c.local_date >= date_trunc('week', now() AT TIME ZONE g.timezone)::date) AS this_week_count,
        COALESCE(g.status = 'active' AND (now() AT TIME ZONE g.timezone)::time <= g.deadline_time, false) AS before_deadline
      FROM goals g WHERE g.id = $1`, [req.params.id]);
    res.json({ checkIns, progress: {
      todayDone: goal.today_done,
      thisWeekCount: goal.this_week_count,
      target: goal.frequency === 'weekly' ? goal.times_per_week : goal.frequency === 'daily' ? 1 : null,
      canCheckInNow: goal.before_deadline && !goal.today_done,
    } });
  });

  // SQL true when the users in columns a and b have an accepted friendship, in either direction.
  const acceptedFriends = (a, b) => `EXISTS (SELECT 1 FROM friendships f WHERE f.status = 'accepted'
    AND ((f.requester_id = ${a} AND f.addressee_id = ${b}) OR (f.requester_id = ${b} AND f.addressee_id = ${a})))`;

  // A stake photo is private to its owner until release. Admins can view only
  // photos that have been reported, so they can review the report queue.
  app.get('/api/photos/:id', sessionUser, async (req, res) => {
    if (!uuid.test(req.params.id)) return fail(res, 404, 'Photo not found.');
    const { rows } = await db.query(`SELECT p.storage_key FROM photos p
      JOIN goals g ON g.id = p.goal_id
      JOIN users owner ON owner.id = g.owner_id
      WHERE p.id = $1 AND (
        g.owner_id = $2
        OR (p.kind = 'checkin' AND g.status = 'active' AND owner.account_status = 'active' AND ${acceptedFriends('$2', 'g.owner_id')})
        OR (p.kind = 'stake' AND g.stake_released_at IS NOT NULL
            AND g.status = 'active' AND owner.account_status = 'active' AND ${acceptedFriends('$2', 'g.owner_id')})
        OR ($3 AND EXISTS (SELECT 1 FROM photo_reports r WHERE r.photo_id = p.id))
      )`, [req.params.id, req.user.id, req.user.role === 'admin']);
    if (!rows.length) return fail(res, 404, 'Photo not found.');
    const bytes = await readFile(path.join(photosDir, rows[0].storage_key));
    res.type('webp').send(bytes);
  });

  app.post('/api/photos/:id/reports', sessionUser, async (req, res) => {
  if (!uuid.test(req.params.id)) return fail(res, 404, 'Photo not found.');

  const { reason } = req.body ?? {};
  if (!photoReportReasons.has(reason)) {
    return fail(res, 400, 'Choose a valid reason for reporting this photo.');
  }

  const { rows: visiblePhotos } = await db.query(`SELECT p.id
    FROM photos p
    JOIN goals g ON g.id = p.goal_id
    JOIN users owner ON owner.id = g.owner_id
    WHERE p.id = $1
      AND g.owner_id <> $2
      AND g.status = 'active'
      AND owner.account_status = 'active'
      AND ${acceptedFriends('$2', 'g.owner_id')}
      AND (
        (p.kind = 'checkin' AND EXISTS (
          SELECT 1 FROM check_ins c WHERE c.photo_id = p.id
        ))
        OR (p.kind = 'stake' AND g.stake_released_at IS NOT NULL)
      )`, [req.params.id, req.user.id]);

  // Return the same response for a missing or inaccessible photo.
  if (!visiblePhotos.length) return fail(res, 404, 'Photo not found.');

  const { rows: reports } = await db.query(`INSERT INTO photo_reports
      (id, photo_id, reporter_id, reason)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (photo_id, reporter_id) DO NOTHING
    RETURNING id, photo_id, reason, status, created_at`,
  [randomUUID(), req.params.id, req.user.id, reason]);

  if (!reports.length) {
    return fail(res, 409, 'You have already reported this photo.');
  }

  res.status(201).json({ report: reports[0] });
});

  // A friendship row's other member, seen from the caller ($1).
  const otherMember = `JOIN users u ON u.id = CASE WHEN f.requester_id = $1 THEN f.addressee_id ELSE f.requester_id END
    AND u.account_status = 'active'`;

  app.get('/api/users/search', sessionUser, async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q.length < 2 || q.length > 254) return fail(res, 400, 'Enter at least 2 characters to search.');
    // Escape LIKE wildcards so a query such as %% cannot list every member.
    const prefix = `${q.replace(/[\\%_]/g, '\\$&')}%`;
    // friendships_pair_idx allows at most one row per pair, so the join cannot duplicate users.
    const { rows } = await db.query(`SELECT u.id, u.name,
        CASE WHEN f.status = 'accepted' THEN 'friends'
             WHEN f.status = 'pending' AND f.requester_id = $1 THEN 'pending_outgoing'
             WHEN f.status = 'pending' THEN 'pending_incoming'
             ELSE 'none' END AS relationship
      FROM users u
      LEFT JOIN friendships f ON (f.requester_id = $1 AND f.addressee_id = u.id) OR (f.requester_id = u.id AND f.addressee_id = $1)
      WHERE u.id <> $1 AND u.account_status = 'active' AND (lower(u.name) LIKE lower($2) ESCAPE '\\' OR u.email = $3)
      ORDER BY lower(u.name), u.id LIMIT 20`, [req.user.id, prefix, q.toLowerCase()]);
    res.json({ users: rows.map(row => ({ ...memberSummary(row), relationship: row.relationship })) });
  });

  app.post('/api/friends/requests', sessionUser, async (req, res) => {
    const { addresseeId } = req.body ?? {};
    if (typeof addresseeId !== 'string' || !uuid.test(addresseeId)) return fail(res, 400, 'Choose a member to send a friend request to.');
    const addressee = addresseeId.toLowerCase();
    if (addressee === req.user.id) return fail(res, 400, 'You cannot send a friend request to yourself.');
    const { rows: [target] } = await db.query("SELECT id, name FROM users WHERE id = $1 AND account_status = 'active'", [addressee]);
    if (!target) return fail(res, 404, 'Member not found.');
    // The UNIQUE constraint covers one direction only, so look for a row either way.
    const { rows: [existing] } = await db.query(`SELECT id, status, requester_id FROM friendships
      WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)`, [req.user.id, addressee]);
    if (existing?.status === 'accepted') return fail(res, 409, 'You are already friends with this member.');
    if (existing?.status === 'pending') {
      return fail(res, 409, existing.requester_id === req.user.id ? 'You already sent this member a friend request.'
        : 'This member already sent you a friend request. Accept it instead.');
    }
    let rows;
    try {
      // A declined request is re-sent by reusing its row, in whichever direction the new request goes.
      ({ rows } = existing
        ? await db.query(`UPDATE friendships SET requester_id = $2, addressee_id = $3, status = 'pending', created_at = now(), responded_at = NULL
            WHERE id = $1 AND status = 'declined' RETURNING id, status, created_at`, [existing.id, req.user.id, addressee])
        : await db.query(`INSERT INTO friendships (id, requester_id, addressee_id) VALUES ($1, $2, $3)
            RETURNING id, status, created_at`, [randomUUID(), req.user.id, addressee]));
    } catch (error) {
      // friendships_pair_idx: the other member sent a request at the same moment.
      if (error.code === '23505') return fail(res, 409, 'A friend request between you and this member already exists.');
      throw error;
    }
    if (!rows.length) return fail(res, 409, 'A friend request between you and this member already exists.');
    res.status(201).json({ request: { ...rows[0], user: memberSummary(target) } });
  });

  app.get('/api/friends/requests', sessionUser, async (req, res) => {
    const { rows } = await db.query(`SELECT f.id, f.created_at, f.requester_id = $1 AS outgoing, u.id AS user_id, u.name
      FROM friendships f ${otherMember}
      WHERE f.status = 'pending' AND (f.requester_id = $1 OR f.addressee_id = $1) ORDER BY f.created_at DESC`, [req.user.id]);
    const shape = row => ({ id: row.id, created_at: row.created_at, user: memberSummary({ id: row.user_id, name: row.name }) });
    res.json({ incoming: rows.filter(row => !row.outgoing).map(shape), outgoing: rows.filter(row => row.outgoing).map(shape) });
  });

  // Like ownGoal: a request the caller did not receive is reported as missing, not forbidden.
  async function incomingRequest(req, res, next) {
    if (!uuid.test(req.params.id)) return fail(res, 404, 'Friend request not found.');
    const { rows } = await db.query('SELECT id FROM friendships WHERE id = $1 AND addressee_id = $2', [req.params.id, req.user.id]);
    if (!rows.length) return fail(res, 404, 'Friend request not found.');
    next();
  }

  const respondToRequest = status => async (req, res) => {
    // The pending and addressee conditions are in the UPDATE, so concurrent responses succeed at most once.
    const { rows } = await db.query(`UPDATE friendships SET status = $3, responded_at = now()
      WHERE id = $1 AND addressee_id = $2 AND status = 'pending' RETURNING id, status, responded_at`, [req.params.id, req.user.id, status]);
    if (!rows.length) return fail(res, 409, 'This friend request has already been answered.');
    res.json({ request: rows[0] });
  };
  app.post('/api/friends/requests/:id/accept', sessionUser, incomingRequest, respondToRequest('accepted'));
  app.post('/api/friends/requests/:id/decline', sessionUser, incomingRequest, respondToRequest('declined'));

  app.get('/api/friends', sessionUser, async (req, res) => {
    const { rows } = await db.query(`SELECT u.id, u.name FROM friendships f ${otherMember}
      WHERE f.status = 'accepted' AND (f.requester_id = $1 OR f.addressee_id = $1) ORDER BY lower(u.name), u.id`, [req.user.id]);
    res.json({ friends: rows.map(memberSummary) });
  });

  // The cursor is the last item's (at, id): submitted_at for a check-in, stake_released_at
  // for a release. at travels as text with microseconds: a JS Date keeps only
  // milliseconds and would skip or repeat items.
  const feedPage = 20;
  const encodeCursor = (at, id) => Buffer.from(JSON.stringify({ at, id })).toString('base64url');
  function decodeCursor(cursor) {
    try {
      const { at, id } = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      // The round trip rejects impossible dates such as Feb 30, which Postgres would refuse with a 500.
      if (typeof at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(at) && Number.isFinite(Date.parse(at)) &&
          new Date(at).toISOString().slice(0, 23) === at.slice(0, 23) &&
          typeof id === 'string' && uuid.test(id)) return { at, id };
    } catch { /* fall through */ }
    return null;
  }

  app.get('/api/feed', sessionUser, async (req, res) => {
    let after = null;
    if (req.query.cursor !== undefined) {
      after = typeof req.query.cursor === 'string' ? decodeCursor(req.query.cursor) : null;
      if (!after) return fail(res, 400, 'The feed position is not valid. Reload the feed.');
    }
    // Check-ins sort on (submitted_at, id) and released stakes on (stake_released_at, id),
    // both as (at, id). A release item's id is its goal's id: a goal releases at most once.
    const { rows } = await db.query(`SELECT items.*,
        to_char(items.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
      FROM (
        SELECT 'checkin' AS kind, c.id, c.submitted_at AS at, c.photo_id,
          to_char(c.local_date, 'YYYY-MM-DD') AS local_date, NULL AS stake_missed_date,
          g.id AS goal_id, g.title AS goal_title, owner.id AS friend_id, owner.name AS friend_name
        FROM check_ins c
        JOIN goals g ON g.id = c.goal_id
        JOIN users owner ON owner.id = g.owner_id
        WHERE g.status = 'active' AND owner.account_status = 'active' AND owner.id <> $1
          AND ${acceptedFriends('$1', 'owner.id')}
          AND ($2::timestamptz IS NULL OR (c.submitted_at, c.id) < ($2::timestamptz, $3::uuid))
        UNION ALL
        SELECT 'release', g.id, g.stake_released_at, p.id,
          NULL, to_char(g.stake_missed_date, 'YYYY-MM-DD'),
          g.id, g.title, owner.id, owner.name
        FROM goals g
        JOIN photos p ON p.goal_id = g.id AND p.kind = 'stake'
        JOIN users owner ON owner.id = g.owner_id
        WHERE g.stake_released_at IS NOT NULL
          AND g.status = 'active' AND owner.account_status = 'active' AND owner.id <> $1
          AND ${acceptedFriends('$1', 'owner.id')}
          AND ($2::timestamptz IS NULL OR (g.stake_released_at, g.id) < ($2::timestamptz, $3::uuid))
      ) items
      ORDER BY at DESC, id DESC LIMIT ${feedPage + 1}`, [req.user.id, after?.at ?? null, after?.id ?? null]);
    const page = rows.slice(0, feedPage);
    const last = page.at(-1);
    const goal = row => ({ id: row.goal_id, title: row.goal_title });
    const friend = row => memberSummary({ id: row.friend_id, name: row.friend_name });
    res.json({
      items: page.map(row => row.kind === 'release'
        ? { kind: 'release', id: row.id, released_at: row.at, stake_missed_date: row.stake_missed_date, photo_id: row.photo_id,
            goal: goal(row), friend: friend(row) }
        : { kind: 'checkin', id: row.id, local_date: row.local_date, submitted_at: row.at, photo_id: row.photo_id,
            goal: goal(row), friend: friend(row) }),
      nextCursor: rows.length > feedPage ? encodeCursor(last.cursor_at, last.id) : null,
    });
  });

  app.get('/api/admin/users', sessionUser, async (req, res) => {
    if (req.user.role !== 'admin') return fail(res, 403, 'Administrator access is required.');
    const { rows } = await db.query('SELECT id, name, email, role, account_status FROM users ORDER BY created_at DESC LIMIT 100');
    res.json({ users: rows });
  });

  app.get('/api/admin/photo-reports', sessionUser, async (req, res) => {
    if (req.user.role !== 'admin') return fail(res, 403, 'Administrator access is required.');
    const { rows } = await db.query(`SELECT r.id, r.photo_id, r.reason, r.status, r.created_at,
        r.reviewed_at, reporter.name AS reporter_name, owner.name AS owner_name,
        p.kind AS photo_kind, g.title AS goal_title,
        CASE WHEN c.local_date IS NULL THEN NULL ELSE to_char(c.local_date, 'YYYY-MM-DD') END AS checkin_date,
        CASE WHEN g.stake_missed_date IS NULL THEN NULL ELSE to_char(g.stake_missed_date, 'YYYY-MM-DD') END AS stake_missed_date
      FROM photo_reports r
      JOIN users reporter ON reporter.id = r.reporter_id
      LEFT JOIN photos p ON p.id = r.photo_id
      LEFT JOIN goals g ON g.id = p.goal_id
      LEFT JOIN users owner ON owner.id = g.owner_id
      LEFT JOIN check_ins c ON c.photo_id = p.id
      ORDER BY CASE WHEN r.status = 'open' THEN 0 ELSE 1 END, r.created_at DESC
      LIMIT 100`);
    res.json({ reports: rows });
  });

  app.post('/api/admin/photo-reports/:id/review', sessionUser, async (req, res) => {
    if (req.user.role !== 'admin') return fail(res, 403, 'Administrator access is required.');
    if (!uuid.test(req.params.id)) return fail(res, 404, 'Report not found.');
    const { action } = req.body ?? {};
    if (!['verify', 'remove'].includes(action)) return fail(res, 400, 'Choose verify or remove.');

    // Use one checked-out PostgreSQL connection for the transaction. PGlite's
    // single connection runs the same statements directly for automated tests.
    let tx = db;
    let release;
    if (typeof db.connect === 'function') {
      tx = await db.connect();
      release = () => tx.release();
    }
    let photoId;
    try {
      await tx.query('BEGIN');
      const { rows: [target] } = await tx.query(`SELECT photo_id FROM photo_reports
        WHERE id = $1 AND status = 'open' AND photo_id IS NOT NULL FOR UPDATE`, [req.params.id]);
      if (!target) {
        await tx.query('ROLLBACK');
        return fail(res, 404, 'Open report not found.');
      }
      photoId = target.photo_id;
      if (action === 'verify') {
        await tx.query(`UPDATE photo_reports SET status = 'dismissed', reviewed_at = now(), reviewed_by = $2
          WHERE photo_id = $1 AND status = 'open'`, [photoId, req.user.id]);
      } else {
        await tx.query(`UPDATE photo_reports SET status = 'removed', reviewed_at = now(), reviewed_by = $2
          WHERE photo_id = $1 AND status = 'open'`, [photoId, req.user.id]);
        await tx.query('DELETE FROM photos WHERE id = $1', [photoId]);
      }
      await tx.query('COMMIT');
    } catch (error) {
      await tx.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      release?.();
    }

    if (action === 'remove') await cleanupDeletedPhotos({ db, uploadDir });
    res.json({ photoId, status: action === 'verify' ? 'dismissed' : 'removed' });
  });

  app.use('/api', (_req, res) => fail(res, 404, 'Endpoint not found.'));
  if (serveFrontend) {
    app.use(express.static(path.resolve('dist')));
    app.get('/{*path}', (_req, res) => res.sendFile(path.resolve('dist/index.html')));
  }
  app.use((error, _req, res, _next) => {
    if (error instanceof multer.MulterError) return fail(res, error.code === 'LIMIT_FILE_SIZE' ? 413 : 400, 'Upload one photo of at most 5 MB.');
    if (error.type === 'entity.parse.failed') return fail(res, 400, 'The request body is not valid JSON.');
    if (error.type === 'entity.too.large') return fail(res, 413, 'The request is too large.');
    console.error('Request failed:', error.code ?? error.name);
    fail(res, 500, 'Something went wrong. Please try again.');
  });
  return app;
}
