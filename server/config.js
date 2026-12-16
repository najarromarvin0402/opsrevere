import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Load .env if present (values already in the environment win).
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    const value = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

const env = process.env;
export const PRODUCTION = env.NODE_ENV === 'production';
export const PORT = Number(env.PORT || 3000);
export const DATA_DIR = path.resolve(ROOT, env.DATA_DIR || 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const SETUP_CODE = env.SETUP_CODE || '';
export const BUSINESS_NAME = env.BUSINESS_NAME || 'Revere Massage & Wellness Centre';

export const PLAID = {
  clientId: env.PLAID_CLIENT_ID || '',
  secret: env.PLAID_SECRET || '',
  env: (env.PLAID_ENV || 'sandbox').toLowerCase(),
  redirectUri: env.PLAID_REDIRECT_URI || '',
  daysRequested: Math.min(730, Math.max(30, Number(env.PLAID_DAYS_REQUESTED || 730))),
  syncHours: Number(env.PLAID_SYNC_HOURS || 6),
  get configured() {
    return Boolean(this.clientId && this.secret);
  },
};

// Key used to encrypt bank access tokens before they are stored.
// Prefer ENCRYPTION_KEY in the environment (64 hex chars) so the key lives
// apart from the database. Otherwise one is generated next to the database.
function loadKey() {
  if (env.ENCRYPTION_KEY) {
    const key = Buffer.from(env.ENCRYPTION_KEY, 'hex');
    if (key.length !== 32) throw new Error('ENCRYPTION_KEY must be 64 hex characters (32 bytes).');
    return key;
  }
  const keyFile = path.join(DATA_DIR, 'secret.key');
  if (fs.existsSync(keyFile)) return Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex');
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, key.toString('hex'), { mode: 0o600 });
  return key;
}
export const ENCRYPTION_KEY = loadKey();
