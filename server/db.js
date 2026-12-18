// Postgres (Supabase) connection and tables.
import pg from 'pg';

const raw = process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
let pool = null;

// Reads the connection string by hand, so a password containing characters such as @ # / ? still works,
// and the common copy mistakes can be named.
function readConnection(value) {
  const m = String(value).trim().replace(/^["']|["']$/g, '').match(/^postgres(?:ql)?:\/\/([^:\/@]+)(?::(.*))?@([^@\/:?]+)(?::(\d+))?(?:\/([^?]*))?(?:\?.*)?$/s);
  if (!m) throw Object.assign(new Error('The database is not connected. DATABASE_URL should be the whole line from Supabase, starting with postgresql://'), { status: 503 });
  let [, user, password = '', host, port, database] = m;
  if (/^\[.*\]$/.test(password)) password = password.slice(1, -1); // brackets left around the password
  if (/^YOUR-.*PASSWORD$/i.test(password)) throw Object.assign(new Error(`The database is not connected. DATABASE_URL still says [${password}]. Replace that piece, brackets included, with your Supabase database password.`), { status: 503 });
  if (/^db\.[a-z0-9]+\.supabase\.co$/i.test(host)) throw Object.assign(new Error('The database is not connected. DATABASE_URL is Supabase’s “Direct connection” line, which Vercel cannot reach. In Supabase’s Connect window choose “Transaction pooler” instead: its address contains pooler.supabase.com and ends in :6543/postgres.'), { status: 503 });
  try { password = decodeURIComponent(password); } catch { /* use it as typed */ }
  return { user, password, host, port: Number(port || 5432), database: database || 'postgres' };
}

function makePool() {
  if (!raw) throw Object.assign(new Error('The database is not connected yet. Set DATABASE_URL to your Supabase connection string.'), { status: 503 });
  const conn = readConnection(raw);
  const local = ['localhost', '127.0.0.1'].includes(conn.host);
  // Always encrypted. With DATABASE_CA_CERT (Supabase's CA certificate) the server's identity is checked too.
  const ca = process.env.DATABASE_CA_CERT;
  const ssl = local ? false : ca ? { ca: ca.replace(/\\n/g, '\n'), rejectUnauthorized: true } : { rejectUnauthorized: false };
  const p = new pg.Pool({ ...conn, ssl, max: 3, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 10_000 });
  p.on('error', (err) => console.error('Database connection dropped:', err.message));
  return p;
}

// Everything lives in its own schema, which Supabase's public Data API does not expose,
// and row level security is switched on with no policies as a second lock.
export const SCHEMA = 'revere_books';
const TABLES = ['users', 'sessions', 'docs', 'login_attempts', 'app_state', 'activity'];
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
CREATE TABLE IF NOT EXISTS ${SCHEMA}.activity (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_id INTEGER,
  user_name TEXT NOT NULL,
  action TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS activity_at ON ${SCHEMA}.activity (at);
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

// Turns a failed connection into a message that says what to fix, without exposing the connection string.
function explain(err) {
  if (err.status) return err;
  const text = `${err.code || ''} ${err.message || ''}`;
  let why = null;
  if (/28P01|password authentication failed/i.test(text)) why = 'Supabase rejected the password in DATABASE_URL. Check the password in the line is your Supabase database password, with no brackets around it. You can reset it in Supabase under Database settings.';
  else if (/ENOTFOUND|EAI_AGAIN|Invalid URL/i.test(text)) why = 'The address in DATABASE_URL could not be found. Copy the Transaction pooler line from Supabase again.';
  else if (/Tenant or user not found/i.test(text)) why = 'Supabase did not recognise the project in DATABASE_URL. Copy the Transaction pooler line from Supabase again.';
  else if (/timeout|ETIMEDOUT|ECONNREFUSED|ECONNRESET|terminated/i.test(text)) why = 'The database did not answer. Use the Transaction pooler line from Supabase (port 6543) for DATABASE_URL, and check the Supabase project is not paused.';
  else if (/permission denied/i.test(text)) why = 'The database user in DATABASE_URL is not allowed to create the app’s tables.';
  if (!why) return err;
  console.error('Database:', err.code || '', err.message);
  return Object.assign(new Error(`The database is not connected. ${why}`), { status: 503 });
}

export async function q(text, params) {
  try {
    if (!ready) ready = init().catch((err) => { ready = null; throw err; });
    await ready;
    return await pool.query(text, params);
  } catch (err) {
    throw explain(err);
  }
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
