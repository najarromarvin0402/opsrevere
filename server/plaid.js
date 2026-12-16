// Automatic bank feed through Plaid. Only active when PLAID_CLIENT_ID and
// PLAID_SECRET are set; the rest of the app works without it.
import { Configuration, PlaidApi, PlaidEnvironments } from 'plaid/legacy';
import { PLAID, BUSINESS_NAME } from './config.js';
import { db, tx } from './db.js';
import { encrypt, decrypt } from './auth.js';
import { makeCategorizer } from './ledger.js';

let api = null;
function client() {
  if (!PLAID.configured) throw Object.assign(new Error('Bank connection is not set up yet. Add your Plaid keys to turn it on.'), { status: 400 });
  if (!api) {
    const basePath = PlaidEnvironments[PLAID.env];
    if (!basePath) throw new Error(`PLAID_ENV must be "sandbox" or "production" (got "${PLAID.env}").`);
    api = new PlaidApi(new Configuration({ basePath, baseOptions: { headers: { 'PLAID-CLIENT-ID': PLAID.clientId, 'PLAID-SECRET': PLAID.secret, 'Plaid-Version': '2020-09-14' } } }));
  }
  return api;
}

export function plaidError(err) {
  const data = err?.response?.data;
  if (!data) return err;
  const friendly = {
    ITEM_LOGIN_REQUIRED: 'The bank needs you to sign in again. Use "Reconnect" on the Accounts page.',
    INSTITUTION_DOWN: 'The bank is not responding right now. Try again later.',
    INSTITUTION_NOT_RESPONDING: 'The bank is not responding right now. Try again later.',
    INVALID_API_KEYS: 'Plaid rejected the keys in your settings. Check PLAID_CLIENT_ID, PLAID_SECRET and PLAID_ENV.',
  }[data.error_code];
  return Object.assign(new Error(friendly || data.error_message || 'The bank connection failed.'), { status: 502, code: data.error_code });
}

export async function createLinkToken(user, itemRowId) {
  const request = {
    user: { client_user_id: `user-${user.id}` },
    client_name: BUSINESS_NAME.slice(0, 30),
    language: 'en',
    country_codes: ['CA'],
  };
  if (PLAID.redirectUri) request.redirect_uri = PLAID.redirectUri;
  if (itemRowId) {
    // Update mode: repair an existing connection without creating a new one.
    const item = db.prepare('SELECT access_token_enc FROM plaid_items WHERE id = ?').get(itemRowId);
    if (!item) throw Object.assign(new Error('That bank connection no longer exists.'), { status: 404 });
    request.access_token = decrypt(item.access_token_enc);
  } else {
    request.products = ['transactions'];
    request.transactions = { days_requested: PLAID.daysRequested };
  }
  try {
    const { data } = await client().linkTokenCreate(request);
    return data.link_token;
  } catch (err) {
    throw plaidError(err);
  }
}

const mapType = (a) => (a.type === 'credit' ? 'credit' : a.subtype === 'savings' ? 'savings' : 'chequing');
const toCents = (n) => Math.round(Number(n) * 100);
// Plaid reports card balances as the amount owed; we store what the account is worth.
const balanceCents = (a) => (a.balances?.current == null ? null : a.type === 'credit' ? -toCents(a.balances.current) : toCents(a.balances.current));

function saveAccounts(itemRowId, institution, accounts) {
  const find = db.prepare('SELECT id FROM accounts WHERE plaid_account_id = ?');
  const insert = db.prepare(
    `INSERT INTO accounts (name, institution, type, source, plaid_item_id, plaid_account_id, plaid_balance_cents, plaid_balance_at, mask)
     VALUES (?, ?, ?, 'plaid', ?, ?, ?, datetime('now'), ?)`
  );
  const update = db.prepare(`UPDATE accounts SET plaid_balance_cents = ?, plaid_balance_at = datetime('now'), plaid_item_id = ?, source = 'plaid' WHERE id = ?`);
  for (const a of accounts) {
    if (!['depository', 'credit'].includes(a.type)) continue; // skip loans and investments
    const existing = find.get(a.account_id);
    if (existing) update.run(balanceCents(a), itemRowId, existing.id);
    else insert.run(a.official_name || a.name, institution || '', mapType(a), itemRowId, a.account_id, balanceCents(a), a.mask || null);
  }
}

export async function exchangePublicToken(publicToken, institutionName) {
  try {
    const { data } = await client().itemPublicTokenExchange({ public_token: publicToken });
    const existing = db.prepare('SELECT id FROM plaid_items WHERE item_id = ?').get(data.item_id);
    let rowId;
    if (existing) {
      db.prepare('UPDATE plaid_items SET access_token_enc = ?, error = NULL WHERE id = ?').run(encrypt(data.access_token), existing.id);
      rowId = existing.id;
    } else {
      rowId = Number(db.prepare('INSERT INTO plaid_items (item_id, access_token_enc, institution_name) VALUES (?, ?, ?)').run(data.item_id, encrypt(data.access_token), institutionName || null).lastInsertRowid);
    }
    return await syncItem(rowId);
  } catch (err) {
    throw plaidError(err);
  }
}

const PLAID_CATEGORY_FALLBACK = {
  BANK_FEES: 'Bank & card fees',
  TRANSFER_IN: 'Transfers between accounts',
  TRANSFER_OUT: 'Transfers between accounts',
  RENT_AND_UTILITIES: 'Utilities, phone & internet',
};

// Pulls everything new since the last sync for one bank connection.
export async function syncItem(itemRowId) {
  const item = db.prepare('SELECT * FROM plaid_items WHERE id = ?').get(itemRowId);
  if (!item) throw Object.assign(new Error('That bank connection no longer exists.'), { status: 404 });
  const accessToken = decrypt(item.access_token_enc);
  const plaid = client();

  try {
    let added = [], modified = [], removed = [], cursor = item.cursor || undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        added = []; modified = []; removed = []; cursor = item.cursor || undefined;
        let more = true;
        while (more) {
          const { data } = await plaid.transactionsSync({ access_token: accessToken, cursor, count: 500 });
          added.push(...data.added);
          modified.push(...data.modified);
          removed.push(...data.removed);
          cursor = data.next_cursor;
          more = data.has_more;
        }
        break;
      } catch (err) {
        // The bank's data changed while we were paging: start this sync again.
        if (err?.response?.data?.error_code === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' && attempt < 3) continue;
        throw err;
      }
    }
    const { data: acct } = await plaid.accountsGet({ access_token: accessToken });

    const result = tx(() => {
      saveAccounts(itemRowId, item.institution_name, acct.accounts);
      const accountIds = new Map(db.prepare('SELECT id, plaid_account_id FROM accounts WHERE plaid_item_id = ?').all(itemRowId).map((a) => [a.plaid_account_id, a.id]));
      const categorize = makeCategorizer();
      const catByName = new Map(db.prepare('SELECT id, name FROM categories WHERE archived = 0').all().map((c) => [c.name, c.id]));
      const byExternal = db.prepare('SELECT id, category_id, notes FROM transactions WHERE external_id = ?');
      const insert = db.prepare(
        `INSERT INTO transactions (account_id, date, description, amount_cents, category_id, notes, source, external_id, pending)
         VALUES (?, ?, ?, ?, ?, ?, 'plaid', ?, ?)`
      );
      const update = db.prepare('UPDATE transactions SET date = ?, description = ?, amount_cents = ?, pending = ?, account_id = ? WHERE id = ?');
      const del = db.prepare(`DELETE FROM transactions WHERE external_id = ? AND source = 'plaid'`);
      let inserted = 0;

      // Removals first: a pending charge is removed when its posted version arrives,
      // and the posted one inherits the category and notes someone gave the pending one.
      const carried = new Map();
      for (const r of removed) {
        const old = byExternal.get(r.transaction_id);
        if (old) carried.set(r.transaction_id, old);
        del.run(r.transaction_id);
      }
      for (const t of [...added, ...modified]) {
        const accountId = accountIds.get(t.account_id);
        if (!accountId) continue;
        const amount = -toCents(t.amount); // Plaid: positive = money out
        const description = (t.merchant_name && t.name && !t.name.toLowerCase().includes(t.merchant_name.toLowerCase()) ? `${t.merchant_name} - ${t.name}` : t.name || t.merchant_name || '(no description)').slice(0, 300);
        const date = t.authorized_date || t.date;
        const existing = byExternal.get(t.transaction_id);
        if (existing) {
          update.run(date, description, amount, t.pending ? 1 : 0, accountId, existing.id);
          continue;
        }
        const previous = t.pending_transaction_id ? carried.get(t.pending_transaction_id) || byExternal.get(t.pending_transaction_id) : null;
        const category = previous?.category_id ?? categorize(description, amount) ?? catByName.get(PLAID_CATEGORY_FALLBACK[t.personal_finance_category?.primary]) ?? null;
        insert.run(accountId, date, description, amount, category, previous?.notes || '', t.transaction_id, t.pending ? 1 : 0);
        inserted++;
      }
      db.prepare(`UPDATE plaid_items SET cursor = ?, last_synced_at = datetime('now'), error = NULL WHERE id = ?`).run(cursor ?? null, itemRowId);
      return { added: inserted, updated: modified.length, removed: removed.length };
    });
    return result;
  } catch (err) {
    const friendly = plaidError(err);
    db.prepare('UPDATE plaid_items SET error = ? WHERE id = ?').run(friendly.message.slice(0, 300), itemRowId);
    throw friendly;
  }
}

export async function syncAll() {
  const items = db.prepare('SELECT id, institution_name FROM plaid_items').all();
  const out = { added: 0, updated: 0, removed: 0, errors: [] };
  for (const item of items) {
    try {
      const r = await syncItem(item.id);
      out.added += r.added; out.updated += r.updated; out.removed += r.removed;
    } catch (err) {
      out.errors.push(`${item.institution_name || 'Bank'}: ${err.message}`);
    }
  }
  return out;
}

// Disconnects a bank. Its accounts and history stay, as accounts you update by import.
export async function removeItem(itemRowId) {
  const item = db.prepare('SELECT * FROM plaid_items WHERE id = ?').get(itemRowId);
  if (!item) return;
  try {
    await client().itemRemove({ access_token: decrypt(item.access_token_enc) });
  } catch (err) {
    console.warn('Plaid item removal failed; removing locally anyway:', plaidError(err).message);
  }
  tx(() => {
    const accounts = db.prepare('SELECT id, plaid_balance_cents FROM accounts WHERE plaid_item_id = ?').all(itemRowId);
    for (const a of accounts) {
      const total = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS s FROM transactions WHERE account_id = ? AND pending = 0').get(a.id).s;
      db.prepare(`UPDATE accounts SET source = 'manual', plaid_item_id = NULL, plaid_account_id = NULL, opening_balance_cents = ? WHERE id = ?`).run((a.plaid_balance_cents ?? total) - total, a.id);
    }
    db.prepare('DELETE FROM plaid_items WHERE id = ?').run(itemRowId);
  });
}

export function startAutoSync() {
  if (!PLAID.configured || !(PLAID.syncHours > 0)) return;
  const run = () => syncAll().then((r) => r.errors.length && console.warn('Bank sync:', r.errors.join('; '))).catch((e) => console.warn('Bank sync failed:', e.message));
  setInterval(run, PLAID.syncHours * 3600_000).unref();
}
