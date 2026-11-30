import 'dotenv/config';
import { createApp } from './app.js';
import { connectDatabase } from './db.js';
import { startPhotoCleanup } from './photo-cleanup.js';
import { startStakeRelease } from './stake-release.js';

const db = connectDatabase();
await db.query('SELECT 1 FROM users LIMIT 1').catch(() => {
  throw new Error('Cannot read the database. Start PostgreSQL and run npm run db:migrate first.');
});
const production = process.env.NODE_ENV === 'production';
if (production && !process.env.APP_ORIGIN?.startsWith('https://')) throw new Error('Production APP_ORIGIN must use HTTPS.');
const uploadDir = process.env.UPLOAD_DIR || './var/private-photos';
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3001);
const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS || 0);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535.');
if (!Number.isSafeInteger(trustProxyHops) || trustProxyHops < 0) throw new Error('TRUST_PROXY_HOPS must be a non-negative integer.');
const app = createApp({ db, production, appOrigin: process.env.APP_ORIGIN, uploadDir, trustProxyHops });
const stopCleanup = startPhotoCleanup({ db, uploadDir });
const stopStakeRelease = startStakeRelease({ db });
const server = app.listen(port, host, () => console.log(`Stake API ready on http://${host}:${port}`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(async () => { await stopCleanup(); await stopStakeRelease(); await db.end(); process.exit(0); }));
