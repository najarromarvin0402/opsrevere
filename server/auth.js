import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { q, SCHEMA } from './db.js';

const scrypt = promisify(crypto.scrypt);
const COOKIE = 'revere_session';
const SESSION_DAYS = 14;
const RANK = { viewer: 1, bookkeeper: 2, owner: 3 };
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export const PRODUCTION = Boolean(process.env.VERCEL) || process.env.NODE_ENV === 'production';

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, 64, SCRYPT);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export async function verifyPassword(password, stored) {
  const [scheme, saltHex, hashHex] = String(stored).split('$');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  const actual = await scrypt(password, Buffer.from(saltHex, 'hex'), 64, SCRYPT);
  const expected = Buffer.from(hashHex, 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function checkPasswordStrength(password) {
  if (typeof password !== 'string' || password.length < 10) return 'Use a password of at least 10 characters.';
  if (password.length > 200) return 'That password is too long.';
  return null;
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

export async function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = Date.now() + SESSION_DAYS * 86400_000;
  await q(`INSERT INTO ${SCHEMA}.sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)`, [sha(token), userId, expires]);
  await q(`DELETE FROM ${SCHEMA}.sessions WHERE expires_at < $1`, [Date.now()]);
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: PRODUCTION, maxAge: SESSION_DAYS * 86400_000, path: '/' });
}

function readCookie(req) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

export async function endSession(req, res) {
  const token = readCookie(req);
  if (token) await q(`DELETE FROM ${SCHEMA}.sessions WHERE token_hash = $1`, [sha(token)]);
  res.clearCookie(COOKIE, { path: '/' });
}

export const endAllSessions = (userId) => q(`DELETE FROM ${SCHEMA}.sessions WHERE user_id = $1`, [userId]);

export async function loadUser(req, _res, next) {
  const token = readCookie(req);
  if (token) {
    const { rows } = await q(
      `SELECT u.id, u.email, u.name, u.role FROM ${SCHEMA}.sessions s JOIN ${SCHEMA}.users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > $2 AND NOT u.disabled`,
      [sha(token), Date.now()]
    );
    if (rows[0]) req.user = rows[0];
  }
  next();
}

export const requireRole = (role) => (req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'Sign in to continue.' });
  if (RANK[req.user.role] < RANK[role]) return res.status(403).json({ error: 'Your account does not have permission to do that.' });
  next();
};

// State-changing calls must come from our own page, which always sends this header (other sites cannot).
export function csrfGuard(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.get('X-Requested-With') !== 'revere-books') return res.status(403).json({ error: 'Request blocked.' });
  const origin = req.get('Origin');
  if (origin) {
    let host = null;
    try { host = new URL(origin).host; } catch { /* not a URL */ }
    if (host !== req.get('Host')) return res.status(403).json({ error: 'Request blocked.' });
  }
  next();
}

// Sign-in attempts are counted in the database, because serverless instances share no memory.
const WINDOW = "interval '15 minutes'";
export async function tooManyAttempts(keys) {
  const { rows } = await q(`SELECT MAX(n) AS worst FROM (SELECT COUNT(*) AS n FROM ${SCHEMA}.login_attempts WHERE key = ANY($1) AND at > now() - ${WINDOW} GROUP BY key) t`, [keys]);
  return Number(rows[0].worst || 0) >= 10;
}
export async function recordAttempt(keys) {
  await q(`INSERT INTO ${SCHEMA}.login_attempts (key) SELECT unnest($1::text[])`, [keys]);
  await q(`DELETE FROM ${SCHEMA}.login_attempts WHERE at < now() - interval '1 day'`);
}
