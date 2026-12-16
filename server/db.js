// Postgres (Supabase) connection and tables.
import pg from 'pg';

const raw = process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
let pool = null;

function makePool() {
  if (!raw) throw Object.assign(new Error('The database is not connected yet. Set DATABASE_URL to your Supabase connection string.'), { status: 503 });
  const url = new URL(raw);
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  url.search = ''; // ssl is set below, not by ?sslmode= in the string
  // Always encrypted. With DATABASE_CA_CERT (Supabase's CA certificate) the server's identity is checked too.
  const ca = process.env.DATABASE_CA_CERT;
  const ssl = local ? false : ca ? { ca: ca.replace(/\\n/g, '\n'), rejectUnauthorized: true } : { rejectUnauthorized: false };
  const p = new pg.Pool({ connectionString: url.toString(), ssl, max: 3, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 10_000 });
  p.on('error', (err) => console.error('Database connection dropped:', err.message));
  return p;
}

// Everything lives in its own schema, which Supabase's public Data API does not expose,
// and row level security is switched on with no policies as a second lock.
export const SCHEMA = 'revere_books';
const TABLES = ['users', 'sessions', 'docs', 'login_attempts', 'app_state'];
const SETUP = `
CREATE SCHEMA IF NOT EXISTS ${SCHEMA};
CREATE TABLE IF NOT EXISTS ${SCHEMA}.users (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','bookkeeper','viewer')),
  password_hash TEXT NOT NULL,
  disabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES ${SCHEMA}.users(id) ON DELETE CASCADE,
  expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.docs (
  collection TEXT NOT NULL,
  id TEXT NOT NULL,
  data JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by INTEGER,
  PRIMARY KEY (collection, id)
);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.login_attempts (
  key TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS login_attempts_key ON ${SCHEMA}.login_attempts (key, at);
CREATE TABLE IF NOT EXISTS ${SCHEMA}.app_state (k TEXT PRIMARY KEY, v BIGINT NOT NULL);
INSERT INTO ${SCHEMA}.app_state (k, v) VALUES ('rev', 0) ON CONFLICT DO NOTHING;
${TABLES.map((t) => `ALTER TABLE ${SCHEMA}.${t} ENABLE ROW LEVEL SECURITY;`).join('\n')}
`;

let ready = null;
async function init() {
  pool = pool || makePool();
  // One at a time across cold starts that happen together.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(727274)');
    await client.query(SETUP);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function q(text, params) {
  if (!ready) ready = init().catch((err) => { ready = null; throw err; });
  await ready;
  return pool.query(text, params);
}

export async function tx(fn) {
  await q('SELECT 1');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
