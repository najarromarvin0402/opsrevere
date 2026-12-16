import { db, today } from './db.js';

// ---- Categorising -----------------------------------------------------------

// A rule matches when its text appears anywhere in the description
// (case-insensitive). The longest matching rule wins.
export function makeCategorizer() {
  const rules = db
    .prepare('SELECT r.pattern, r.direction, r.category_id FROM rules r JOIN categories c ON c.id = r.category_id WHERE c.archived = 0')
    .all()
    .map((r) => ({
      direction: r.direction,
      category_id: r.category_id,
      length: r.pattern.length,
      // Whole-word match, so "cra" does not fire on "crafts" or "rent" on "current".
      test: new RegExp(`(^|[^a-z0-9])${r.pattern.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`),
    }))
    // Longest text first; at equal length a deposit/payment-specific rule beats a general one.
    .sort((a, b) => b.length - a.length || (a.direction === 'any') - (b.direction === 'any'));
  return (description, amountCents) => {
    const text = String(description).toLowerCase();
    const direction = amountCents >= 0 ? 'in' : 'out';
    for (const r of rules) if ((r.direction === 'any' || r.direction === direction) && r.test.test(text)) return r.category_id;
    return null;
  };
}

export function applyRulesToUncategorized() {
  const categorize = makeCategorizer();
  const rows = db.prepare('SELECT id, description, amount_cents FROM transactions WHERE category_id IS NULL').all();
  const update = db.prepare('UPDATE transactions SET category_id = ? WHERE id = ?');
  let changed = 0;
  for (const row of rows) {
    const cat = categorize(row.description, row.amount_cents);
    if (cat) {
      update.run(cat, row.id);
      changed++;
    }
  }
  return changed;
}

// ---- Balances ---------------------------------------------------------------

export function accountsWithBalances({ includeArchived = false } = {}) {
  const rows = db
    .prepare(
      `SELECT a.*, i.institution_name AS item_institution, i.error AS item_error, i.last_synced_at,
              COALESCE(t.total, 0) AS tx_total, COALESCE(t.n, 0) AS tx_count, t.first_date, t.last_date
       FROM accounts a
       LEFT JOIN plaid_items i ON i.id = a.plaid_item_id
       LEFT JOIN (SELECT account_id, SUM(CASE WHEN pending = 0 THEN amount_cents ELSE 0 END) AS total,
                         COUNT(*) AS n, MIN(date) AS first_date, MAX(date) AS last_date
                  FROM transactions GROUP BY account_id) t ON t.account_id = a.id
       ${includeArchived ? '' : 'WHERE a.archived = 0'}
       ORDER BY a.archived, a.type = 'credit', a.name`
    )
    .all();
  return rows.map((a) => ({
    id: a.id,
    name: a.name,
    institution: a.institution || a.item_institution || '',
    type: a.type,
    source: a.source,
    mask: a.mask,
    archived: Boolean(a.archived),
    plaid_item_id: a.plaid_item_id,
    needs_attention: a.item_error || null,
    last_synced_at: a.last_synced_at || null,
    tx_count: a.tx_count,
    first_date: a.first_date,
    last_date: a.last_date,
    // Linked accounts report their own balance; others are opening balance plus activity.
    balance_cents:
      a.source === 'plaid' && a.plaid_balance_cents !== null ? a.plaid_balance_cents : a.opening_balance_cents + a.tx_total,
    balance_as_of: a.source === 'plaid' ? a.plaid_balance_at : a.last_date,
  }));
}

// Daily total balance across active accounts, walking back from today's balance.
export function balanceHistory(days = 180) {
  const accounts = accountsWithBalances();
  let running = accounts.reduce((sum, a) => sum + a.balance_cents, 0);
  const end = today();
  const start = shiftDate(end, -days);
  const net = new Map(
    db
      .prepare(
        `SELECT t.date, SUM(t.amount_cents) AS net FROM transactions t JOIN accounts a ON a.id = t.account_id
         WHERE a.archived = 0 AND t.pending = 0 AND t.date > ? GROUP BY t.date`
      )
      .all(start)
      .map((r) => [r.date, r.net])
  );
  // Activity dated after today (post-dated entries) is not part of today's balance.
  for (const [date, amount] of net) if (date > end) running -= amount;
  const points = [];
  for (let d = end; d >= start; d = shiftDate(d, -1)) {
    points.push({ date: d, balance_cents: running });
    running -= net.get(d) || 0;
  }
  return points.reverse();
}

export function shiftDate(iso, days) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ---- Summary ----------------------------------------------------------------

const NOT_TRANSFER = `(c.kind IS NULL OR c.kind <> 'transfer')`;

export function summary(from, to) {
  const totals = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN t.amount_cents > 0 THEN t.amount_cents END), 0) AS money_in,
              COALESCE(SUM(CASE WHEN t.amount_cents < 0 THEN -t.amount_cents END), 0) AS money_out,
              COUNT(*) AS count
       FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id
       WHERE a.archived = 0 AND t.date BETWEEN ? AND ? AND ${NOT_TRANSFER}`
    )
    .get(from, to);

  const byCategory = db
    .prepare(
      `SELECT c.id, COALESCE(c.name, 'Uncategorized') AS name,
              CASE WHEN t.amount_cents > 0 THEN 'in' ELSE 'out' END AS direction,
              SUM(ABS(t.amount_cents)) AS total, COUNT(*) AS count
       FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id
       WHERE a.archived = 0 AND t.date BETWEEN ? AND ? AND ${NOT_TRANSFER}
       GROUP BY c.id, direction ORDER BY total DESC`
    )
    .all(from, to);

  const end = today();
  const firstMonth = `${shiftMonth(end.slice(0, 7), -11)}-01`;
  const monthRows = db
    .prepare(
      `SELECT substr(t.date, 1, 7) AS month,
              COALESCE(SUM(CASE WHEN t.amount_cents > 0 THEN t.amount_cents END), 0) AS money_in,
              COALESCE(SUM(CASE WHEN t.amount_cents < 0 THEN -t.amount_cents END), 0) AS money_out
       FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id
       WHERE a.archived = 0 AND t.date >= ? AND t.date <= ? AND ${NOT_TRANSFER}
       GROUP BY month`
    )
    .all(firstMonth, end);
  const byMonth = new Map(monthRows.map((r) => [r.month, r]));
  const months = [];
  for (let i = -11; i <= 0; i++) {
    const month = shiftMonth(end.slice(0, 7), i);
    const row = byMonth.get(month);
    months.push({ month, money_in: row?.money_in || 0, money_out: row?.money_out || 0 });
  }

  const uncategorized = db
    .prepare(`SELECT COUNT(*) AS n FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.archived = 0 AND t.category_id IS NULL`)
    .get().n;

  const accounts = accountsWithBalances();
  return {
    range: { from, to },
    money_in: totals.money_in,
    money_out: totals.money_out,
    net: totals.money_in - totals.money_out,
    count: totals.count,
    by_category: byCategory,
    months,
    uncategorized,
    accounts,
    total_balance_cents: accounts.reduce((s, a) => s + a.balance_cents, 0),
    balance_history: balanceHistory(180),
  };
}

export function shiftMonth(ym, delta) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return d.toISOString().slice(0, 7);
}

// ---- Stakeholder report -----------------------------------------------------

// Total balance across active accounts at the end of a given day.
export function balanceAt(date) {
  const current = accountsWithBalances().reduce((s, a) => s + a.balance_cents, 0);
  const later = db
    .prepare(
      `SELECT COALESCE(SUM(t.amount_cents), 0) AS net FROM transactions t JOIN accounts a ON a.id = t.account_id
       WHERE a.archived = 0 AND t.pending = 0 AND t.date > ?`
    )
    .get(date).net;
  return current - later;
}

function periodStats(from, to) {
  const rows = db
    .prepare(
      `SELECT c.id, COALESCE(c.name, 'Uncategorized') AS name, COALESCE(c.kind, '') AS kind,
              CASE WHEN t.amount_cents > 0 THEN 'in' ELSE 'out' END AS direction,
              SUM(ABS(t.amount_cents)) AS total, COUNT(*) AS count
       FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id
       WHERE a.archived = 0 AND t.date BETWEEN ? AND ?
       GROUP BY c.id, direction ORDER BY total DESC`
    )
    .all(from, to);
  const operating = rows.filter((r) => r.kind !== 'transfer');
  const sum = (list, dir) => list.filter((r) => r.direction === dir).reduce((s, r) => s + r.total, 0);
  const transfers = rows.filter((r) => r.kind === 'transfer');
  return {
    from,
    to,
    money_in: sum(operating, 'in'),
    money_out: sum(operating, 'out'),
    net: sum(operating, 'in') - sum(operating, 'out'),
    income: operating.filter((r) => r.direction === 'in'),
    expenses: operating.filter((r) => r.direction === 'out'),
    transfers,
    transfers_net: sum(transfers, 'in') - sum(transfers, 'out'),
    count: rows.reduce((s, r) => s + r.count, 0),
  };
}

export function report(from, to) {
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400_000) + 1;
  // Compare whole months with the months before them; anything else with the same number of days before.
  const wholeMonths = from.endsWith('-01') && shiftDate(to, 1).endsWith('-01');
  let prevFrom, prevTo;
  if (wholeMonths) {
    const span = (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1;
    prevFrom = `${shiftMonth(from.slice(0, 7), -span)}-01`;
    prevTo = shiftDate(from, -1);
  } else {
    prevTo = shiftDate(from, -1);
    prevFrom = shiftDate(prevTo, -(days - 1));
  }

  const monthly = db
    .prepare(
      `SELECT substr(t.date, 1, 7) AS month,
              COALESCE(SUM(CASE WHEN t.amount_cents > 0 THEN t.amount_cents END), 0) AS money_in,
              COALESCE(SUM(CASE WHEN t.amount_cents < 0 THEN -t.amount_cents END), 0) AS money_out
       FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id
       WHERE a.archived = 0 AND t.date BETWEEN ? AND ? AND ${NOT_TRANSFER}
       GROUP BY month ORDER BY month`
    )
    .all(from, to);

  const largest = db
    .prepare(
      `SELECT t.date, t.description, t.amount_cents, COALESCE(c.name, 'Uncategorized') AS category
       FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id
       WHERE a.archived = 0 AND t.date BETWEEN ? AND ? AND t.amount_cents < 0 AND ${NOT_TRANSFER}
       ORDER BY t.amount_cents ASC LIMIT 8`
    )
    .all(from, to);

  const uncategorized = db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(ABS(t.amount_cents)), 0) AS total FROM transactions t JOIN accounts a ON a.id = t.account_id
       WHERE a.archived = 0 AND t.category_id IS NULL AND t.date BETWEEN ? AND ?`
    )
    .get(from, to);

  const end = today();
  // A comparison is only fair when our records cover the whole earlier period.
  const earliest = db.prepare('SELECT MIN(t.date) AS d FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.archived = 0').get().d;
  return {
    comparable: Boolean(earliest) && earliest <= prevFrom,
    records_begin: earliest,
    generated_on: end,
    current: periodStats(from, to),
    previous: periodStats(prevFrom, prevTo),
    opening_balance_cents: balanceAt(shiftDate(from, -1)),
    closing_balance_cents: balanceAt(to < end ? to : end),
    period_complete: to <= end,
    monthly,
    largest_payments: largest,
    uncategorized,
    accounts: accountsWithBalances(),
  };
}
