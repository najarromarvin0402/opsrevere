import fs from 'node:fs';
import express from 'express';
import { q, tx, SCHEMA } from './db.js';
import * as activity from './activity.js';
import { PRODUCTION, hashPassword, verifyPassword, checkPasswordStrength, startSession, endSession, endAllSessions, loadUser, requireRole, csrfGuard, tooManyAttempts, recordAttempt } from './auth.js';

const BUSINESS_NAME = process.env.BUSINESS_NAME || 'Revere Massage & Wellness Centre';
const SETUP_CODE = process.env.SETUP_CODE || '';

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '4mb' }));
app.use('/api', (_req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  next();
});
app.use('/api', csrfGuard, loadUser);

const viewer = requireRole('viewer');
const bookkeeper = requireRole('bookkeeper');
const owner = requireRole('owner');
const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });
const userCount = async () => Number((await q(`SELECT COUNT(*) AS n FROM ${SCHEMA}.users`)).rows[0].n);

// ---- Sign-in ----------------------------------------------------------------

app.get('/api/state', async (req, res) => {
  const needsSetup = (await userCount()) === 0;
  await activity.noteVersion().catch((err) => console.error('Activity log:', err.message));
  res.json({ business: BUSINESS_NAME, needs_setup: needsSetup, setup_code_required: needsSetup && (PRODUCTION || Boolean(SETUP_CODE)), user: req.user ? publicUser(req.user) : null });
});

// First run only: creates the owner account.
app.post('/api/setup', async (req, res) => {
  const keys = [`setup|${req.ip}`];
  if (await tooManyAttempts(keys)) throw fail(429, 'Too many attempts. Wait 15 minutes and try again.');
  if ((await userCount()) > 0) throw fail(400, 'Setup is already complete. Sign in instead.');
  if (PRODUCTION && !SETUP_CODE) throw fail(400, 'Set SETUP_CODE in the project’s environment variables, redeploy, then create the first account.');
  if (SETUP_CODE && req.body.setup_code !== SETUP_CODE) { await recordAttempt(keys); throw fail(403, 'That setup code is not right.'); }
  const email = text(req.body.email).toLowerCase(), name = text(req.body.name, 80);
  if (!/^\S+@\S+\.\S+$/.test(email) || !name) throw fail(400, 'Enter your name and email.');
  const weak = checkPasswordStrength(req.body.password);
  if (weak) throw fail(400, weak);
  const hash = await hashPassword(req.body.password);
  // Only succeeds while there is still no user, even if two people try at once.
  const { rows } = await q(`INSERT INTO ${SCHEMA}.users (email, name, role, password_hash) SELECT $1, $2, 'owner', $3 WHERE NOT EXISTS (SELECT 1 FROM ${SCHEMA}.users) RETURNING id`, [email, name, hash]);
  if (!rows[0]) throw fail(400, 'Setup is already complete. Sign in instead.');
  await startSession(res, rows[0].id);
  await activity.record(null, { id: rows[0].id, name }, 'security', 'Created the owner account and signed in', [], { ip: req.ip });
  res.json({ user: { id: rows[0].id, email, name, role: 'owner' } });
});

app.post('/api/login', async (req, res) => {
  const email = text(req.body.email).toLowerCase();
  const keys = [`ip|${req.ip}`, `email|${email}`];
  if (await tooManyAttempts(keys)) throw fail(429, 'Too many attempts. Wait 15 minutes and try again.');
  const user = (await q(`SELECT * FROM ${SCHEMA}.users WHERE email = $1`, [email])).rows[0];
  const ok = user && !user.disabled && typeof req.body.password === 'string' && (await verifyPassword(req.body.password, user.password_hash));
  if (!ok) { await recordAttempt(keys); await activity.record(null, user ? { id: user.id, name: user.name } : { id: null, name: 'Unknown visitor' }, 'security', `Failed sign-in attempt for ${email.slice(0, 80) || 'an empty email'}`, [], { ip: req.ip }); throw fail(401, 'That email and password do not match.'); }
  await startSession(res, user.id);
  await activity.record(null, user, 'security', 'Signed in', [], { ip: req.ip });
  res.json({ user: publicUser(user) });
});

app.post('/api/logout', async (req, res) => {
  if (req.user) await activity.record(null, req.user, 'security', 'Signed out');
  await endSession(req, res);
  res.json({ ok: true });
});

app.post('/api/me/password', viewer, async (req, res) => {
  const keys = [`pw|${req.user.id}`];
  if (await tooManyAttempts(keys)) throw fail(429, 'Too many attempts. Wait 15 minutes and try again.');
  const user = (await q(`SELECT * FROM ${SCHEMA}.users WHERE id = $1`, [req.user.id])).rows[0];
  if (!(await verifyPassword(String(req.body.current || ''), user.password_hash))) { await recordAttempt(keys); throw fail(400, 'Your current password is not right.'); }
  const weak = checkPasswordStrength(req.body.password);
  if (weak) throw fail(400, weak);
  await q(`UPDATE ${SCHEMA}.users SET password_hash = $1 WHERE id = $2`, [await hashPassword(req.body.password), user.id]);
  await endAllSessions(user.id);
  await startSession(res, user.id);
  await activity.record(null, req.user, 'security', 'Changed their own password');
  res.json({ ok: true });
});

// ---- Team (owner only) ------------------------------------------------------

const ROLES = ['owner', 'bookkeeper', 'viewer'];
app.get('/api/users', owner, async (_req, res) => {
  res.json((await q(`SELECT id, email, name, role, disabled, created_at FROM ${SCHEMA}.users ORDER BY created_at`)).rows);
});

app.post('/api/users', owner, async (req, res) => {
  const email = text(req.body.email).toLowerCase(), name = text(req.body.name, 80), role = req.body.role;
  if (!/^\S+@\S+\.\S+$/.test(email) || !name) throw fail(400, 'Enter a name and email.');
  if (!ROLES.includes(role)) throw fail(400, 'Choose a role.');
  const weak = checkPasswordStrength(req.body.password);
  if (weak) throw fail(400, weak);
  if ((await q(`SELECT 1 FROM ${SCHEMA}.users WHERE email = $1`, [email])).rows[0]) throw fail(400, 'Someone with that email already has an account.');
  await q(`INSERT INTO ${SCHEMA}.users (email, name, role, password_hash) VALUES ($1, $2, $3, $4)`, [email, name, role, await hashPassword(req.body.password)]);
  await activity.record(null, req.user, 'team', `Added ${name} (${email}) as ${role}`);
  res.json({ ok: true });
});

app.patch('/api/users/:id', owner, async (req, res) => {
  const user = (await q(`SELECT * FROM ${SCHEMA}.users WHERE id = $1`, [Number(req.params.id) || 0])).rows[0];
  if (!user) throw fail(404, 'That person no longer has an account.');
  const role = req.body.role ?? user.role;
  const disabled = req.body.disabled === undefined ? user.disabled : Boolean(req.body.disabled);
  if (!ROLES.includes(role)) throw fail(400, 'Choose a role.');
  const others = Number((await q(`SELECT COUNT(*) AS n FROM ${SCHEMA}.users WHERE role = 'owner' AND NOT disabled AND id <> $1`, [user.id])).rows[0].n);
  if (others === 0 && (role !== 'owner' || disabled)) throw fail(400, 'There must be at least one active owner.');
  if (req.body.password !== undefined) {
    const weak = checkPasswordStrength(req.body.password);
    if (weak) throw fail(400, weak);
    await q(`UPDATE ${SCHEMA}.users SET password_hash = $1 WHERE id = $2`, [await hashPassword(req.body.password), user.id]);
  }
  await q(`UPDATE ${SCHEMA}.users SET role = $1, disabled = $2 WHERE id = $3`, [role, disabled, user.id]);
  if (disabled || req.body.password !== undefined || role !== user.role) await endAllSessions(user.id);
  const lines = [];
  if (role !== user.role) lines.push(`role: ${user.role} → ${role}`);
  if (disabled !== user.disabled) lines.push(disabled ? 'access removed' : 'access restored');
  if (req.body.password !== undefined) lines.push('password set by an owner');
  if (lines.length) await activity.record(null, req.user, 'team', `Changed ${user.name}’s account`, lines);
  res.json({ ok: true });
});

// ---- The books ---------------------------------------------------------------
// The page keeps the books as small documents grouped in collections (accounts,
// transactions, bills...). The server stores them, checks who may change them,
// and bumps a revision number so every open page can tell when to refresh.

const COLLECTIONS = ['accounts', 'categories', 'rules', 'batches', 'tx', 'edits', 'bills', 'fixed', 'creditors', 'config', 'reviewed'];
const ID = /^[A-Za-z0-9_.~:@+-]{1,120}$/;
const checkPath = (collection, id) => {
  if (!COLLECTIONS.includes(collection)) throw fail(400, 'Unknown kind of record.');
  if (id !== undefined && (!ID.test(id) || id === '.' || id === '..')) throw fail(400, 'That record name is not valid.');
};
const checkBody = (body) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, 'Nothing to save.');
  if (JSON.stringify(body).length > 600_000) throw fail(413, 'That is too much to save in one record.');
  return body;
};
const bump = async (client) => Number((await client.query(`UPDATE ${SCHEMA}.app_state SET v = v + 1 WHERE k = 'rev' RETURNING v`)).rows[0].v);
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

app.get('/api/data', viewer, async (req, res) => {
  await activity.prune().catch((err) => console.error('Activity log:', err.message));
  const rev = Number((await q(`SELECT v FROM ${SCHEMA}.app_state WHERE k = 'rev'`)).rows[0].v);
  if (String(req.query.rev) === String(rev)) return res.json({ rev, unchanged: true });
  const { rows } = await q(`SELECT collection, id, data FROM ${SCHEMA}.docs ORDER BY collection, id`);
  const collections = Object.fromEntries(COLLECTIONS.map((c) => [c, {}]));
  for (const r of rows) if (collections[r.collection]) collections[r.collection][r.id] = r.data;
  res.json({ rev, collections });
});

const upsert = (client, collection, id, data, userId) =>
  client.query(`INSERT INTO ${SCHEMA}.docs (collection, id, data, updated_by) VALUES ($1, $2, $3, $4)
                ON CONFLICT (collection, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now(), updated_by = EXCLUDED.updated_by`, [collection, id, JSON.stringify(data), userId]);

const current = async (c, collection, id) => ((await c.query(`SELECT data FROM ${SCHEMA}.docs WHERE collection = $1 AND id = $2 FOR UPDATE`, [collection, id])).rows[0] || {}).data || null;
// Saves one record and writes the matching activity entry in the same transaction.
const save = (user, collection, id, makeNext) => tx(async (c) => {
  const before = await current(c, collection, id);
  const after = makeNext(before);
  if (after === null) await c.query(`DELETE FROM ${SCHEMA}.docs WHERE collection = $1 AND id = $2`, [collection, id]);
  else await upsert(c, collection, id, after, user.id);
  if (before || after) {
    const entry = await activity.describe(c, collection, id, before, after);
    if (entry) await activity.record(c, user, entry.action, entry.summary, entry.detail, { collection, id });
  }
  return bump(c);
});

app.post('/api/data/:collection', bookkeeper, async (req, res) => {
  checkPath(req.params.collection);
  const data = checkBody(req.body), id = newId();
  res.json({ id, rev: await save(req.user, req.params.collection, id, () => data) });
});

app.put('/api/data/:collection/:id', bookkeeper, async (req, res) => {
  checkPath(req.params.collection, req.params.id);
  const data = checkBody(req.body);
  res.json({ rev: await save(req.user, req.params.collection, req.params.id, () => data) });
});

app.patch('/api/data/:collection/:id', bookkeeper, async (req, res) => {
  checkPath(req.params.collection, req.params.id);
  const data = checkBody(req.body);
  res.json({ rev: await save(req.user, req.params.collection, req.params.id, (before) => { if (!before) throw fail(404, 'That record no longer exists.'); return { ...before, ...data }; }) });
});

app.delete('/api/data/:collection/:id', bookkeeper, async (req, res) => {
  checkPath(req.params.collection, req.params.id);
  res.json({ rev: await save(req.user, req.params.collection, req.params.id, () => null) });
});

// Loads a data file (for example the one made from the Cash Flow Tracker workbook).
// Records with the same name are replaced; everything else is left alone.
app.post('/api/import', owner, async (req, res) => {
  const docs = req.body && req.body.docs;
  if (!docs || typeof docs !== 'object' || Array.isArray(docs)) throw fail(400, 'That file is not a Revere Books data file.');
  const entries = Object.entries(docs);
  if (!entries.length || entries.length > 5000) throw fail(400, 'That file is not a Revere Books data file.');
  for (const [path, body] of entries) {
    const parts = path.split('/');
    if (parts.length !== 2) throw fail(400, `“${path.slice(0, 60)}” is not a valid record name.`);
    checkPath(parts[0], parts[1]);
    checkBody(body);
  }
  const rev = await tx(async (c) => {
    for (const [path, body] of entries) { const [collection, id] = path.split('/'); await upsert(c, collection, id, body, req.user.id); }
    const kinds = {};
    for (const [path] of entries) kinds[path.split('/')[0]] = (kinds[path.split('/')[0]] || 0) + 1;
    await activity.record(c, req.user, 'import', `Loaded a data file: ${entries.length} records`, Object.entries(kinds).map(([k, n]) => `${n} ${k}`));
    return bump(c);
  });
  res.json({ rev, loaded: entries.length });
});

// ---- Activity log (owner only) -------------------------------------------------

app.get('/api/activity', owner, async (req, res) => {
  await activity.prune().catch((err) => console.error('Activity log:', err.message));
  const entries = await activity.list({ before: req.query.before, limit: req.query.limit, user: req.query.user, search: req.query.q });
  const people = (await q(`SELECT id, name FROM ${SCHEMA}.users ORDER BY name`)).rows;
  res.json({ entries, people });
});

// ---- The page ---------------------------------------------------------------
// Vercel serves public/ itself; this covers "/" in case the platform hands that path to the app.
let page = null;
try { page = fs.readFileSync(new URL('../public/index.html', import.meta.url)); } catch { /* served as a static file instead */ }
app.get('/', (_req, res) => (page ? res.type('html').send(page) : res.redirect('/index.html')));

// ---- Errors -----------------------------------------------------------------

app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found.' }));
app.use((err, _req, res, _next) => {
  const status = err.status || (err.type === 'entity.too.large' ? 413 : err.type === 'entity.parse.failed' ? 400 : 500);
  if (status >= 500 && status !== 503) console.error(err);
  const message = status === 413 ? 'That is too large to save in one go.' : status === 500 ? 'Something went wrong on the server. Try again.' : err.message;
  res.status(status).json({ error: message });
});

export default app;
