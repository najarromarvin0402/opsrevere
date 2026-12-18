// Activity log: who changed what, and what the system did by itself.
// Entries are written on the server inside the same database transaction as the change they describe,
// and are removed once they are a year old.
import { q, SCHEMA } from './db.js';

const money = (c) => `${c < 0 ? '−' : ''}$${(Math.abs(Number(c) || 0) / 100).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const clip = (v, n = 80) => { const s = String(v ?? ''); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const KIND = { accounts: 'account', categories: 'category', rules: 'rule', bills: 'bill', fixed: 'fixed cost', creditors: 'creditor', tx: 'transaction', config: 'setting', reviewed: 'duplicate review', batches: 'import', edits: 'transaction' };
const LABEL = { name: 'name', institution: 'bank', type: 'type', separate: 'tracked separately', archived: 'archived', opening_cents: 'starting balance', balance_date: 'balance confirmed on', kind: 'counts as', grp: 'group', pattern: 'text to look for', direction: 'applies to', category: 'category', vendor: 'from', invoice_no: 'invoice number', amount_cents: 'amount', due: 'due date', received: 'date received', paid: 'paid', paid_on: 'date paid', notes: 'notes', frequency: 'how often', starts: 'starts', ends: 'ends', d: 'date', a: 'amount', p: 'description', c: 'category', n: 'notes', account: 'account', business: 'business name' };

async function lookups(client) {
  const { rows } = await client.query(`SELECT collection, id, data->>'name' AS name FROM ${SCHEMA}.docs WHERE collection IN ('categories', 'accounts')`);
  const names = { categories: new Map(), accounts: new Map() };
  for (const r of rows) names[r.collection].set(r.id, r.name);
  return names;
}

function show(key, value, names) {
  if ((key === 'c' || key === 'category') && (value === null || value === undefined || value === '')) return 'set automatically';
  if (value === null || value === undefined || value === '') return 'empty';
  if (key.endsWith('_cents') || key === 'a') return money(value);
  if (key === 'c' || key === 'category') return value === 'none' ? 'Uncategorized' : names.categories.get(value) || 'a removed category';
  if (key === 'account') return names.accounts.get(value) || 'a removed account';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'object') return 'updated';
  return `“${clip(value, 60)}”`;
}

const title = (collection, doc, names) => {
  if (!doc) return '';
  if (collection === 'tx') return `${clip(doc.p, 60)}, ${money(doc.a)} on ${doc.d}`;
  if (collection === 'bills') return `${clip(doc.vendor, 60)}, ${money(doc.amount_cents)}`;
  if (collection === 'rules') return `“${clip(doc.pattern, 40)}” → ${names.categories.get(doc.category) || 'a category'}`;
  if (collection === 'creditors' || collection === 'fixed') return `${clip(doc.name, 60)}, ${money(doc.amount_cents)}`;
  return clip(doc.name || doc.label || '', 60);
};

// Works out a plain-language description of one saved change.
export async function describe(client, collection, id, before, after) {
  const names = await lookups(client);
  const kind = KIND[collection] || collection;

  if (collection === 'batches') {
    const doc = after || before, count = (doc.rows || []).length, account = names.accounts.get(doc.account) || 'an account';
    return after
      ? { action: 'import', summary: `Imported ${count} transaction${count === 1 ? '' : 's'} into ${account} from ${clip(doc.label || 'a bank file', 60)}`, detail: [] }
      : { action: 'delete', summary: `Removed the import “${clip(doc.label || 'bank file', 60)}” (${count} transaction${count === 1 ? '' : 's'}) from ${account}`, detail: [] };
  }

  if (collection === 'edits') {
    // A change to one imported line: find that line so the entry can name it.
    const cut = id.lastIndexOf('.');
    const batch = cut > 0 ? (await client.query(`SELECT data FROM ${SCHEMA}.docs WHERE collection = 'batches' AND id = $1`, [id.slice(0, cut)])).rows[0] : null;
    const row = batch && (batch.data.rows || [])[Number(id.slice(cut + 1))];
    const what = row ? `${clip(row.p, 60)}, ${money(row.a)} on ${row.d}` : 'an imported transaction';
    const was = before || {}, now = after || {};
    if (now.del && !was.del) return { action: 'delete', summary: `Deleted transaction: ${what}`, detail: [] };
    const detail = [];
    if (now.c !== was.c) detail.push(`category: ${show('c', was.c ?? row?.c, names)} → ${show('c', now.c, names)}`);
    if ((now.n || '') !== (was.n || '')) detail.push(`notes: ${show('n', was.n, names)} → ${show('n', now.n, names)}`);
    return { action: 'change', summary: `Changed transaction: ${what}`, detail };
  }

  if (collection === 'reviewed') return { action: after ? 'change' : 'delete', summary: after ? 'Marked a pair of transactions as not duplicates' : 'Cleared a duplicate review', detail: [] };

  if (!before) return { action: 'add', summary: `Added ${kind}: ${title(collection, after, names) || id}`, detail: [] };
  if (!after) return { action: 'delete', summary: `Deleted ${kind}: ${title(collection, before, names) || id}`, detail: [] };

  const detail = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (key === 'order' || key === 'id') continue;
    if (JSON.stringify(before[key] ?? null) === JSON.stringify(after[key] ?? null)) continue;
    if (key === 'list' || key === 'rows') { detail.push(`${key === 'list' ? 'starting rules' : 'lines'} updated`); continue; }
    detail.push(`${LABEL[key] || key}: ${show(key, before[key], names)} → ${show(key, after[key], names)}`);
  }
  if (!detail.length) return null; // saved with nothing different
  return { action: 'change', summary: `Changed ${kind}: ${title(collection, after, names) || id}`, detail };
}

// who: a signed-in user ({ id, name }), or null for something the system did by itself.
export async function record(client, who, action, summary, detail = [], extra = {}) {
  await (client || { query: q }).query(
    `INSERT INTO ${SCHEMA}.activity (user_id, user_name, action, summary, detail) VALUES ($1, $2, $3, $4, $5)`,
    [who ? who.id : null, who ? who.name : 'System', action, clip(summary, 300), JSON.stringify({ lines: detail.slice(0, 20), ...extra })]
  );
}

// Keeps the log small enough for a free database: entries are removed once they are a year old, and the
// log never holds more than MAX_ENTRIES (oldest go first). Runs at most once an hour per running copy of the app.
const KEEP = "interval '12 months'";
const MAX_ENTRIES = 50000; // roughly 25 MB at most
let lastPrune = 0;
export async function prune(force = false) {
  if (!force && Date.now() - lastPrune < 3600_000) return 0;
  lastPrune = Date.now();
  const old = (await q(`DELETE FROM ${SCHEMA}.activity WHERE at < now() - ${KEEP}`)).rowCount;
  const extra = (await q(`DELETE FROM ${SCHEMA}.activity WHERE id <= (SELECT id FROM ${SCHEMA}.activity ORDER BY id DESC OFFSET ${MAX_ENTRIES} LIMIT 1)`)).rowCount;
  if (old) await record(null, null, 'system', `Removed ${old} log entr${old === 1 ? 'y' : 'ies'} more than a year old`);
  if (extra) await record(null, null, 'system', `Removed the ${extra} oldest log entr${extra === 1 ? 'y' : 'ies'} to keep the log under ${MAX_ENTRIES.toLocaleString('en-CA')} entries`);
  return old + extra;
}

// Notes a new version of the app the first time it runs (Vercel tells the app which commit it was built from).
let versionNoted = false;
export async function noteVersion() {
  if (versionNoted) return;
  versionNoted = true;
  const sha = process.env.VERCEL_GIT_COMMIT_SHA;
  if (!sha) return;
  const seen = await q(`SELECT 1 FROM ${SCHEMA}.activity WHERE action = 'system' AND detail->>'sha' = $1 LIMIT 1`, [sha]);
  if (seen.rows[0]) return;
  const message = clip((process.env.VERCEL_GIT_COMMIT_MESSAGE || '').split('\n')[0], 120);
  await record(null, null, 'system', `App updated to version ${sha.slice(0, 7)}${message ? `: ${message}` : ''}`, [], { sha });
}

export async function list({ before, limit, user, search }) {
  const where = ['TRUE'], args = [];
  if (before) { args.push(Number(before)); where.push(`id < $${args.length}`); }
  if (user === 'system') where.push("user_name = 'System'");
  else if (user) { args.push(Number(user)); where.push(`user_id = $${args.length}`); }
  if (search) { args.push(`%${String(search).slice(0, 80).replace(/[\\%_]/g, '\\$&')}%`); where.push(`(summary ILIKE $${args.length} OR detail::text ILIKE $${args.length})`); }
  args.push(Math.min(Math.max(Number(limit) || 100, 1), 200));
  const { rows } = await q(`SELECT id, at, user_id, user_name, action, summary, detail FROM ${SCHEMA}.activity WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT $${args.length}`, args);
  return rows;
}
