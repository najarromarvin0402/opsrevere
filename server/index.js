import path from 'node:path';
import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { ROOT, PORT, PRODUCTION, SETUP_CODE, BUSINESS_NAME, PLAID } from './config.js';
import { db, tx, today } from './db.js';
import { hashPassword, verifyPassword, checkPasswordStrength, startSession, endSession, endAllSessions, loadUser, requireRole, csrfGuard } from './auth.js';
import { makeCategorizer, applyRulesToUncategorized, accountsWithBalances, summary, report } from './ledger.js';
import { extract } from './importers.js';
import * as bank from './plaid.js';

const app = express();
if (PRODUCTION) app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", 'https://cdn.plaid.com'],
        frameSrc: ['https://cdn.plaid.com'],
        connectSrc: ["'self'", 'https://*.plaid.com'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        fontSrc: ["'self'"],
        upgradeInsecureRequests: PRODUCTION ? [] : null,
      },
    },
    strictTransportSecurity: PRODUCTION,
  })
);
app.use(express.json({ limit: '12mb' }));
app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use('/api', csrfGuard, loadUser);

const viewer = requireRole('viewer');
const bookkeeper = requireRole('bookkeeper');
const owner = requireRole('owner');

const fail = (status, message) => Object.assign(new Error(message), { status });
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const text = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const cents = (v) => {
  const n = Math.round(Number(v) * 100);
  if (!Number.isFinite(n) || Math.abs(n) > 1e12) throw fail(400, 'Enter a valid amount.');
  return n;
};
const idOrNull = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });

// ---- Sign-in ----------------------------------------------------------------

const loginLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many attempts. Wait 15 minutes and try again.' } });

app.get('/api/state', (req, res) => {
  const needsSetup = db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0;
  res.json({
    business: BUSINESS_NAME,
    needs_setup: needsSetup,
    setup_code_required: needsSetup && Boolean(SETUP_CODE),
    user: req.user ? publicUser(req.user) : null,
    bank_connection: { available: PLAID.configured, environment: PLAID.env },
  });
});

// First run only: creates the owner account.
app.post('/api/setup', loginLimiter, (req, res) => {
  if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0) throw fail(400, 'Setup is already complete. Sign in instead.');
  if (PRODUCTION && !SETUP_CODE) throw fail(400, 'Set SETUP_CODE in the server settings before creating the first account.');
  if (SETUP_CODE && req.body.setup_code !== SETUP_CODE) throw fail(403, 'That setup code is not right.');
  const email = text(req.body.email).toLowerCase(), name = text(req.body.name, 80);
  if (!/^\S+@\S+\.\S+$/.test(email) || !name) throw fail(400, 'Enter your name and email.');
  const weak = checkPasswordStrength(req.body.password);
  if (weak) throw fail(400, weak);
  const id = Number(db.prepare(`INSERT INTO users (email, name, role, password_hash) VALUES (?, ?, 'owner', ?)`).run(email, name, hashPassword(req.body.password)).lastInsertRowid);
  startSession(res, id);
  res.json({ user: { id, email, name, role: 'owner' } });
});

app.post('/api/login', loginLimiter, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(text(req.body.email).toLowerCase());
  const ok = user && !user.disabled && typeof req.body.password === 'string' && verifyPassword(req.body.password, user.password_hash);
  if (!ok) throw fail(401, 'That email and password do not match.');
  startSession(res, user.id);
  res.json({ user: publicUser(user) });
});

app.post('/api/logout', (req, res) => {
  endSession(req, res);
  res.json({ ok: true });
});

app.post('/api/me/password', viewer, loginLimiter, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!verifyPassword(String(req.body.current || ''), user.password_hash)) throw fail(400, 'Your current password is not right.');
  const weak = checkPasswordStrength(req.body.password);
  if (weak) throw fail(400, weak);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(req.body.password), user.id);
  endAllSessions(user.id);
  startSession(res, user.id);
  res.json({ ok: true });
});

// ---- Team (owner only) ------------------------------------------------------

app.get('/api/users', owner, (_req, res) => {
  res.json(db.prepare('SELECT id, email, name, role, disabled, created_at FROM users ORDER BY created_at').all());
});

app.post('/api/users', owner, (req, res) => {
  const email = text(req.body.email).toLowerCase(), name = text(req.body.name, 80), role = req.body.role;
  if (!/^\S+@\S+\.\S+$/.test(email) || !name) throw fail(400, 'Enter a name and email.');
  if (!['owner', 'bookkeeper', 'viewer'].includes(role)) throw fail(400, 'Choose a role.');
  const weak = checkPasswordStrength(req.body.password);
  if (weak) throw fail(400, weak);
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw fail(400, 'Someone with that email already has an account.');
  db.prepare('INSERT INTO users (email, name, role, password_hash) VALUES (?, ?, ?, ?)').run(email, name, role, hashPassword(req.body.password));
  res.json({ ok: true });
});

app.patch('/api/users/:id', owner, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
  if (!user) throw fail(404, 'That person no longer has an account.');
  const role = req.body.role ?? user.role;
  const disabled = req.body.disabled === undefined ? user.disabled : req.body.disabled ? 1 : 0;
  if (!['owner', 'bookkeeper', 'viewer'].includes(role)) throw fail(400, 'Choose a role.');
  const otherOwners = db.prepare(`SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND disabled = 0 AND id <> ?`).get(user.id).n;
  if (otherOwners === 0 && (role !== 'owner' || disabled)) throw fail(400, 'There must be at least one active owner.');
  db.prepare('UPDATE users SET role = ?, disabled = ? WHERE id = ?').run(role, disabled, user.id);
  if (req.body.password !== undefined) {
    const weak = checkPasswordStrength(req.body.password);
    if (weak) throw fail(400, weak);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(req.body.password), user.id);
  }
  if (disabled || req.body.password !== undefined) endAllSessions(user.id);
  res.json({ ok: true });
});

// ---- Overview and reports ---------------------------------------------------

const range = (req) => {
  const now = today();
  const from = isDate(req.query.from) ? req.query.from : `${now.slice(0, 7)}-01`;
  const to = isDate(req.query.to) ? req.query.to : now;
  if (from > to) throw fail(400, 'The start date is after the end date.');
  return [from, to];
};

app.get('/api/summary', viewer, (req, res) => {
  const [from, to] = range(req);
  const data = summary(from, to);
  data.recent = listTransactions({ limit: 8 }).rows;
  res.json(data);
});

app.get('/api/report', viewer, (req, res) => {
  const [from, to] = range(req);
  res.json({ business: BUSINESS_NAME, ...report(from, to) });
});

// ---- Accounts ---------------------------------------------------------------

app.get('/api/accounts', viewer, (_req, res) => {
  const items = db.prepare('SELECT id, institution_name, last_synced_at, error FROM plaid_items ORDER BY id').all();
  res.json({ accounts: accountsWithBalances({ includeArchived: true }), connections: items });
});

app.post('/api/accounts', bookkeeper, (req, res) => {
  const name = text(req.body.name, 80);
  if (!name) throw fail(400, 'Give the account a name.');
  const type = ['chequing', 'savings', 'credit', 'cash'].includes(req.body.type) ? req.body.type : 'chequing';
  const id = Number(db.prepare('INSERT INTO accounts (name, institution, type, opening_balance_cents, balance_date) VALUES (?, ?, ?, ?, ?)').run(name, text(req.body.institution, 60), type, cents(req.body.balance || 0), today()).lastInsertRowid);
  res.json({ id });
});

app.patch('/api/accounts/:id', bookkeeper, (req, res) => {
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(Number(req.params.id));
  if (!account) throw fail(404, 'That account no longer exists.');
  const name = req.body.name === undefined ? account.name : text(req.body.name, 80);
  if (!name) throw fail(400, 'Give the account a name.');
  const type = ['chequing', 'savings', 'credit', 'cash'].includes(req.body.type) ? req.body.type : account.type;
  const archived = req.body.archived === undefined ? account.archived : req.body.archived ? 1 : 0;
  db.prepare('UPDATE accounts SET name = ?, institution = ?, type = ?, archived = ? WHERE id = ?').run(name, req.body.institution === undefined ? account.institution : text(req.body.institution, 60), type, archived, account.id);
  // "The balance today is X": move the opening balance so the books agree with the bank.
  if (req.body.balance !== undefined && req.body.balance !== '' && account.source === 'manual') {
    const total = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS s FROM transactions WHERE account_id = ? AND pending = 0').get(account.id).s;
    db.prepare('UPDATE accounts SET opening_balance_cents = ?, balance_date = ? WHERE id = ?').run(cents(req.body.balance) - total, today(), account.id);
  }
  res.json({ ok: true });
});

app.delete('/api/accounts/:id', owner, (req, res) => {
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(Number(req.params.id));
  if (!account) return res.json({ ok: true });
  if (account.source === 'plaid') throw fail(400, 'Disconnect the bank first, then delete the account.');
  db.prepare('DELETE FROM accounts WHERE id = ?').run(account.id);
  res.json({ ok: true });
});

// ---- Transactions -----------------------------------------------------------

function listTransactions(q) {
  const where = ['1=1'], args = [];
  if (q.account) { where.push('t.account_id = ?'); args.push(Number(q.account)); }
  else where.push('a.archived = 0');
  if (q.category === 'none') where.push('t.category_id IS NULL');
  else if (q.category) { where.push('t.category_id = ?'); args.push(Number(q.category)); }
  if (isDate(q.from)) { where.push('t.date >= ?'); args.push(q.from); }
  if (isDate(q.to)) { where.push('t.date <= ?'); args.push(q.to); }
  if (q.direction === 'in') where.push('t.amount_cents > 0');
  if (q.direction === 'out') where.push('t.amount_cents < 0');
  if (q.q) { where.push(`(t.description LIKE ? ESCAPE '\\' OR t.notes LIKE ? ESCAPE '\\')`); const like = `%${String(q.q).slice(0, 100).replace(/[\\%_]/g, '\\$&')}%`; args.push(like, like); }
  const base = `FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id WHERE ${where.join(' AND ')}`;
  const totals = db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(CASE WHEN t.amount_cents > 0 THEN t.amount_cents END), 0) AS money_in, COALESCE(SUM(CASE WHEN t.amount_cents < 0 THEN -t.amount_cents END), 0) AS money_out ${base}`).get(...args);
  const limit = Math.min(Math.max(Number(q.limit) || 50, 1), q.all ? 100000 : 200);
  const offset = Math.max(Number(q.offset) || 0, 0);
  const rows = db
    .prepare(`SELECT t.id, t.date, t.description, t.amount_cents, t.category_id, t.notes, t.source, t.pending, t.account_id, a.name AS account, c.name AS category, c.kind AS category_kind ${base} ORDER BY t.date DESC, t.id DESC LIMIT ? OFFSET ?`)
    .all(...args, limit, offset);
  return { rows, ...totals };
}

app.get('/api/transactions', viewer, (req, res) => res.json(listTransactions(req.query)));

app.get('/api/export.csv', viewer, (req, res) => {
  const { rows } = listTransactions({ ...req.query, all: true, limit: 100000, offset: 0 });
  // Leading = + - @ would be run as a formula by spreadsheet programs.
  const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return `"${s.replace(/"/g, '""')}"`; };
  const lines = ['Date,Account,Description,Category,Money in,Money out,Notes,Source'];
  for (const r of rows) lines.push([r.date, cell(r.account), cell(r.description), cell(r.category || 'Uncategorized'), r.amount_cents > 0 ? (r.amount_cents / 100).toFixed(2) : '', r.amount_cents < 0 ? (-r.amount_cents / 100).toFixed(2) : '', cell(r.notes), r.source].join(','));
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="revere-transactions-${today()}.csv"` });
  res.send(`﻿${lines.join('\r\n')}`);
});

app.post('/api/transactions', bookkeeper, (req, res) => {
  const account = db.prepare('SELECT id FROM accounts WHERE id = ?').get(Number(req.body.account_id));
  if (!account) throw fail(400, 'Choose an account.');
  if (!isDate(req.body.date)) throw fail(400, 'Enter a date.');
  const description = text(req.body.description, 300);
  if (!description) throw fail(400, 'Enter a description.');
  let amount = Math.abs(cents(req.body.amount));
  if (amount === 0) throw fail(400, 'Enter an amount.');
  if (req.body.direction === 'out') amount = -amount;
  const category = idOrNull(req.body.category_id) ?? makeCategorizer()(description, amount);
  db.prepare(`INSERT INTO transactions (account_id, date, description, amount_cents, category_id, notes, source, created_by) VALUES (?, ?, ?, ?, ?, ?, 'manual', ?)`).run(account.id, req.body.date, description, amount, category, text(req.body.notes, 500), req.user.id);
  res.json({ ok: true });
});

app.patch('/api/transactions/:id', bookkeeper, (req, res) => {
  const row = db.prepare('SELECT * FROM transactions WHERE id = ?').get(Number(req.params.id));
  if (!row) throw fail(404, 'That transaction no longer exists.');
  const b = req.body;
  let { date, description, amount_cents: amount } = row;
  if (row.source === 'manual') {
    // Only hand-entered transactions can have their facts changed; bank lines stay as the bank reported them.
    if (b.date !== undefined) { if (!isDate(b.date)) throw fail(400, 'Enter a date.'); date = b.date; }
    if (b.description !== undefined) { description = text(b.description, 300); if (!description) throw fail(400, 'Enter a description.'); }
    if (b.amount !== undefined) { amount = Math.abs(cents(b.amount)); if (b.direction === 'out' || (b.direction === undefined && row.amount_cents < 0)) amount = -amount; if (!amount) throw fail(400, 'Enter an amount.'); }
  }
  const category = b.category_id === undefined ? row.category_id : idOrNull(b.category_id);
  if (category !== null && !db.prepare('SELECT 1 FROM categories WHERE id = ?').get(category)) throw fail(400, 'That category no longer exists.');
  db.prepare('UPDATE transactions SET date = ?, description = ?, amount_cents = ?, category_id = ?, notes = ? WHERE id = ?').run(date, description, amount, category, b.notes === undefined ? row.notes : text(b.notes, 500), row.id);

  // "Remember this": future (and still-uncategorized) lines containing the text get the same category.
  let alsoCategorized = 0;
  const pattern = text(b.remember_text, 80).toLowerCase();
  if (pattern.length >= 3 && category !== null) {
    const direction = amount >= 0 ? 'in' : 'out';
    db.prepare('DELETE FROM rules WHERE pattern = ? AND direction = ?').run(pattern, direction);
    db.prepare('INSERT INTO rules (pattern, direction, category_id) VALUES (?, ?, ?)').run(pattern, direction, category);
    alsoCategorized = applyRulesToUncategorized();
  }
  res.json({ ok: true, also_categorized: alsoCategorized });
});

app.post('/api/transactions/categorize', bookkeeper, (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter(Number.isInteger).slice(0, 2000) : [];
  const category = idOrNull(req.body.category_id);
  if (category !== null && !db.prepare('SELECT 1 FROM categories WHERE id = ?').get(category)) throw fail(400, 'That category no longer exists.');
  const update = db.prepare('UPDATE transactions SET category_id = ? WHERE id = ?');
  tx(() => ids.forEach((id) => update.run(category, id)));
  res.json({ ok: true, changed: ids.length });
});

app.delete('/api/transactions/:id', bookkeeper, (req, res) => {
  const row = db.prepare('SELECT source FROM transactions WHERE id = ?').get(Number(req.params.id));
  if (row?.source === 'plaid') throw fail(400, 'Transactions from a connected bank cannot be deleted; they would come back on the next sync.');
  db.prepare('DELETE FROM transactions WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

// ---- Categories and rules ---------------------------------------------------

app.get('/api/categories', viewer, (_req, res) => {
  res.json({
    categories: db.prepare(`SELECT c.*, (SELECT COUNT(*) FROM transactions t WHERE t.category_id = c.id) AS tx_count FROM categories c ORDER BY c.archived, CASE c.kind WHEN 'income' THEN 0 WHEN 'expense' THEN 1 ELSE 2 END, c.name`).all(),
    rules: db.prepare('SELECT r.id, r.pattern, r.direction, r.category_id, c.name AS category FROM rules r JOIN categories c ON c.id = r.category_id ORDER BY c.name, r.pattern').all(),
  });
});

app.post('/api/categories', bookkeeper, (req, res) => {
  const name = text(req.body.name, 60);
  if (!name || !['income', 'expense', 'transfer'].includes(req.body.kind)) throw fail(400, 'Enter a name and choose a type.');
  if (db.prepare('SELECT 1 FROM categories WHERE name = ?').get(name)) throw fail(400, 'There is already a category with that name.');
  db.prepare('INSERT INTO categories (name, kind) VALUES (?, ?)').run(name, req.body.kind);
  res.json({ ok: true });
});

app.patch('/api/categories/:id', bookkeeper, (req, res) => {
  const cat = db.prepare('SELECT * FROM categories WHERE id = ?').get(Number(req.params.id));
  if (!cat) throw fail(404, 'That category no longer exists.');
  const name = req.body.name === undefined ? cat.name : text(req.body.name, 60);
  if (!name) throw fail(400, 'Enter a name.');
  if (db.prepare('SELECT 1 FROM categories WHERE name = ? AND id <> ?').get(name, cat.id)) throw fail(400, 'There is already a category with that name.');
  const kind = ['income', 'expense', 'transfer'].includes(req.body.kind) ? req.body.kind : cat.kind;
  db.prepare('UPDATE categories SET name = ?, kind = ?, archived = ? WHERE id = ?').run(name, kind, req.body.archived === undefined ? cat.archived : req.body.archived ? 1 : 0, cat.id);
  res.json({ ok: true });
});

app.post('/api/rules', bookkeeper, (req, res) => {
  const pattern = text(req.body.pattern, 80).toLowerCase();
  const direction = ['in', 'out', 'any'].includes(req.body.direction) ? req.body.direction : 'any';
  if (pattern.length < 3) throw fail(400, 'Enter at least 3 characters to look for.');
  if (!db.prepare('SELECT 1 FROM categories WHERE id = ?').get(Number(req.body.category_id))) throw fail(400, 'Choose a category.');
  db.prepare('DELETE FROM rules WHERE pattern = ? AND direction = ?').run(pattern, direction);
  db.prepare('INSERT INTO rules (pattern, direction, category_id) VALUES (?, ?, ?)').run(pattern, direction, Number(req.body.category_id));
  res.json({ ok: true, categorized: applyRulesToUncategorized() });
});

app.delete('/api/rules/:id', bookkeeper, (req, res) => {
  db.prepare('DELETE FROM rules WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

app.post('/api/rules/apply', bookkeeper, (_req, res) => res.json({ categorized: applyRulesToUncategorized() }));

// ---- CSV import -------------------------------------------------------------

function readImport(req) {
  if (typeof req.body.text !== 'string' || !req.body.text.trim()) throw fail(400, 'Choose a CSV file exported from your bank.');
  try {
    return extract(req.body.text, { mapping: req.body.mapping, dateOrder: req.body.dateOrder, flipSign: req.body.flipSign });
  } catch (err) {
    throw fail(400, err.message);
  }
}

app.post('/api/import/preview', bookkeeper, (req, res) => {
  const out = readImport(req);
  const accountId = Number(req.body.account_id);
  const known = accountId ? new Set(db.prepare('SELECT fingerprint FROM transactions WHERE account_id = ? AND fingerprint IS NOT NULL').all(accountId).map((r) => r.fingerprint)) : new Set();
  const dates = out.rows.map((r) => r.date).sort();
  res.json({
    format: out.format,
    columns: out.columns,
    mapping: out.mapping,
    dateOrder: out.dateOrder,
    flipSign: out.flipSign,
    total: out.rows.length,
    already_imported: out.rows.filter((r) => known.has(r.fingerprint)).length,
    skipped: out.skipped.slice(0, 5),
    skipped_count: out.skipped.length,
    first_date: dates[0] || null,
    last_date: dates[dates.length - 1] || null,
    money_in: out.rows.filter((r) => r.amount_cents > 0).reduce((s, r) => s + r.amount_cents, 0),
    money_out: -out.rows.filter((r) => r.amount_cents < 0).reduce((s, r) => s + r.amount_cents, 0),
    closing: out.closing,
    sample: out.rows.slice(0, 8).map(({ date, description, amount_cents }) => ({ date, description, amount_cents })),
  });
});

app.post('/api/import/commit', bookkeeper, (req, res) => {
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(Number(req.body.account_id));
  if (!account) throw fail(400, 'Choose the account these transactions belong to.');
  if (account.source === 'plaid') throw fail(400, 'That account is fed by a bank connection. Importing a file too would double up its transactions.');
  const out = readImport(req);
  const result = tx(() => {
    const categorize = makeCategorizer();
    const exists = db.prepare('SELECT 1 FROM transactions WHERE account_id = ? AND fingerprint = ?');
    const insert = db.prepare(`INSERT INTO transactions (account_id, date, description, amount_cents, category_id, source, fingerprint, created_by) VALUES (?, ?, ?, ?, ?, 'csv', ?, ?)`);
    let added = 0, duplicates = 0, categorized = 0, history = 0;
    for (const r of out.rows) {
      if (exists.get(account.id, r.fingerprint)) { duplicates++; continue; }
      const category = categorize(r.description, r.amount_cents);
      if (category) categorized++;
      insert.run(account.id, r.date, r.description.slice(0, 300), r.amount_cents, category, r.fingerprint, req.user.id);
      added++;
      // Lines dated on or before the day the balance was stated are history behind that balance.
      if (account.balance_date && r.date <= account.balance_date) history += r.amount_cents;
    }
    // Line the account up with the bank's own running balance when the file has one.
    let balanceSet = false;
    if (out.closing && req.body.use_balance !== false) {
      const upTo = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS s FROM transactions WHERE account_id = ? AND date <= ?').get(account.id, out.closing.date).s;
      db.prepare('UPDATE accounts SET opening_balance_cents = ?, balance_date = ? WHERE id = ?').run(out.closing.balance_cents - upTo, out.closing.date, account.id);
      balanceSet = true;
    } else if (history) {
      // No balance in the file: keep the stated balance as it was, and let only newer lines move it.
      db.prepare('UPDATE accounts SET opening_balance_cents = opening_balance_cents - ? WHERE id = ?').run(history, account.id);
    }
    return { added, duplicates, categorized, skipped: out.skipped.length, balance_set: balanceSet };
  });
  res.json(result);
});

// ---- Bank connection (Plaid) ------------------------------------------------

app.post('/api/bank/link-token', owner, async (req, res) => {
  res.json({ link_token: await bank.createLinkToken(req.user, idOrNull(req.body.connection_id)) });
});

app.post('/api/bank/connect', owner, async (req, res) => {
  if (typeof req.body.public_token !== 'string') throw fail(400, 'The bank connection did not complete.');
  res.json(await bank.exchangePublicToken(req.body.public_token, text(req.body.institution, 80)));
});

app.post('/api/bank/sync', bookkeeper, async (req, res) => {
  const id = idOrNull(req.body.connection_id);
  if (id) return res.json({ ...(await bank.syncItem(id)), errors: [] });
  res.json(await bank.syncAll());
});

app.delete('/api/bank/connections/:id', owner, async (req, res) => {
  await bank.removeItem(Number(req.params.id));
  res.json({ ok: true });
});

// ---- Pages ------------------------------------------------------------------

app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found.' }));
const fonts = (pkg) => express.static(path.join(ROOT, 'node_modules', '@fontsource-variable', pkg), { maxAge: '30d', immutable: true });
app.use('/fonts/bricolage', fonts('bricolage-grotesque'));
app.use('/fonts/instrument', fonts('instrument-sans'));
app.use(express.static(path.join(ROOT, 'public'), { maxAge: PRODUCTION ? '1h' : 0 }));
app.use((req, res, next) => (req.method === 'GET' ? res.sendFile(path.join(ROOT, 'public', 'index.html')) : next()));

app.use((err, _req, res, _next) => {
  const status = err.status || (err.type === 'entity.too.large' ? 413 : 500);
  if (status >= 500 && status !== 502) console.error(err);
  const message = status === 413 ? 'That file is too large (12 MB limit).' : status === 500 ? 'Something went wrong on the server. Try again.' : err.message;
  res.status(status).json({ error: message });
});

app.listen(PORT, () => {
  console.log(`${BUSINESS_NAME} books running at http://localhost:${PORT}`);
  if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0) console.log('First run: open the address above to create the owner account.');
  console.log(PLAID.configured ? `Bank connection: on (${PLAID.env})` : 'Bank connection: off (no Plaid keys) - CSV import is available.');
  bank.startAutoSync();
});
