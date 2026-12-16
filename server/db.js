import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR } from './config.js';

export const db = new DatabaseSync(path.join(DATA_DIR, 'revere.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','bookkeeper','viewer')),
  password_hash TEXT NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS plaid_items (
  id INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL UNIQUE,
  access_token_enc TEXT NOT NULL,
  institution_name TEXT,
  cursor TEXT,
  last_synced_at TEXT,
  error TEXT
);
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  institution TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'chequing' CHECK (type IN ('chequing','savings','credit','cash')),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','plaid')),
  opening_balance_cents INTEGER NOT NULL DEFAULT 0,
  balance_date TEXT,                        -- day someone last stated the real balance
  plaid_item_id INTEGER REFERENCES plaid_items(id) ON DELETE SET NULL,
  plaid_account_id TEXT UNIQUE,
  plaid_balance_cents INTEGER,
  plaid_balance_at TEXT,
  mask TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  kind TEXT NOT NULL CHECK (kind IN ('income','expense','transfer')),
  archived INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY,
  pattern TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'any' CHECK (direction IN ('any','in','out')),
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  description TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,            -- positive = money in, negative = money out
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  notes TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK (source IN ('manual','csv','plaid')),
  external_id TEXT,                         -- Plaid transaction id
  fingerprint TEXT,                         -- CSV de-duplication key
  pending INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS tx_account_date ON transactions(account_id, date);
CREATE INDEX IF NOT EXISTS tx_date ON transactions(date);
CREATE UNIQUE INDEX IF NOT EXISTS tx_external ON transactions(external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS tx_fingerprint ON transactions(account_id, fingerprint) WHERE fingerprint IS NOT NULL;
`);

// Starting categories for a massage / physio clinic. Editable in the app.
const DEFAULT_CATEGORIES = [
  ['Patient payments', 'income'],
  ['Insurance direct billing', 'income'],
  ['ICBC claims', 'income'],
  ['Gift cards & product sales', 'income'],
  ['Other income', 'income'],
  ['Practitioner pay', 'expense'],
  ['Staff payroll', 'expense'],
  ['Rent', 'expense'],
  ['Utilities, phone & internet', 'expense'],
  ['Clinic supplies & linens', 'expense'],
  ['Equipment & repairs', 'expense'],
  ['Software & booking system', 'expense'],
  ['Marketing', 'expense'],
  ['Insurance & licences', 'expense'],
  ['Professional fees', 'expense'],
  ['Bank & card fees', 'expense'],
  ['GST & taxes', 'expense'],
  ['Other expenses', 'expense'],
  ['Owner draw', 'transfer'],
  ['Transfers between accounts', 'transfer'],
];
if (db.prepare('SELECT COUNT(*) AS n FROM categories').get().n === 0) {
  const ins = db.prepare('INSERT INTO categories (name, kind) VALUES (?, ?)');
  for (const [name, kind] of DEFAULT_CATEGORIES) ins.run(name, kind);

  // Starting rules: text found in a bank description -> category.
  // 'in' / 'out' limits a rule to deposits or to payments. Editable in the app.
  const DEFAULT_RULES = {
    'Patient payments': [['square', 'in'], ['moneris', 'in'], ['stripe', 'in'], ['global payments', 'in'], ['clover', 'in'], ['chase paymentech', 'in'], ['jane payments', 'in'], ['merchant deposit', 'in'], ['pos deposit', 'in']],
    'Insurance direct billing': [['pacific blue cross', 'in'], ['blue cross', 'in'], ['sun life', 'in'], ['manulife', 'in'], ['canada life', 'in'], ['great-west', 'in'], ['green shield', 'in'], ['greenshield', 'in'], ['desjardins', 'in'], ['telus health', 'in'], ['telus eclaims', 'in'], ['equitable life', 'in'], ['ia financial', 'in'], ['industrial alliance', 'in'], ['claimsecure', 'in'], ['medavie', 'in'], ['johnson inc', 'in'], ['ssq', 'in'], ['beneva', 'in'], ['worksafe', 'in'], ['wcb', 'in'], ['msp', 'in']],
    'ICBC claims': [['icbc', 'in'], ['insurance corp of bc', 'in'], ['insurance corporation of b', 'in']],
    'Staff payroll': [['payroll', 'out'], ['wagepoint', 'out'], ['adp', 'out'], ['ceridian', 'out'], ['payworks', 'out'], ['humi', 'out'], ['rise people', 'out']],
    'Rent': [['rent', 'out'], ['lease', 'out'], ['property management', 'out'], ['realty', 'out']],
    'Utilities, phone & internet': [['bc hydro', 'out'], ['fortis', 'out'], ['telus', 'out'], ['rogers', 'out'], ['shaw', 'out'], ['bell canada', 'out'], ['fido', 'out'], ['koodo', 'out'], ['freedom mobile', 'out'], ['city of surrey', 'out']],
    'Clinic supplies & linens': [['massage supplies', 'out'], ['biotone', 'out'], ['orthocanada', 'out'], ['ortho canada', 'out'], ['amazon', 'out'], ['amzn', 'out'], ['costco', 'out'], ['staples', 'out'], ['london drugs', 'out'], ['walmart', 'out'], ['canadian linen', 'out'], ['laundry', 'out'], ['linen', 'out'], ['linens', 'out'], ['dollarama', 'out'], ['shoppers drug', 'out']],
    'Equipment & repairs': [['home depot', 'out'], ['canadian tire', 'out'], ['best buy', 'out'], ['ikea', 'out'], ['rona', 'out']],
    'Software & booking system': [['jane app', 'out'], ['janeapp', 'out'], ['jane software', 'out'], ['quickbooks', 'out'], ['intuit', 'out'], ['xero', 'out'], ['microsoft', 'out'], ['google workspace', 'out'], ['gsuite', 'out'], ['adobe', 'out'], ['canva', 'out'], ['zoom', 'out'], ['dropbox', 'out'], ['godaddy', 'out'], ['squarespace', 'out'], ['wix', 'out'], ['mailchimp', 'out'], ['apple.com', 'out'], ['openai', 'out'], ['anthropic', 'out']],
    'Marketing': [['facebk', 'out'], ['facebook', 'out'], ['meta ads', 'out'], ['google ads', 'out'], ['instagram', 'out'], ['yelp', 'out'], ['vistaprint', 'out'], ['yellow pages', 'out'], ['tiktok', 'out']],
    'Insurance & licences': [['icbc', 'out'], ['insurance', 'out'], ['intact', 'out'], ['aviva', 'out'], ['cmtbc', 'out'], ['rmtbc', 'out'], ['college of', 'out'], ['business licence', 'out'], ['business license', 'out'], ['bc registry', 'out']],
    'Professional fees': [['cpa', 'out'], ['accounting', 'out'], ['bookkeeping', 'out'], ['bookkeeper', 'out'], ['accountant', 'out'], ['lawyer', 'out'], ['law corp', 'out'], ['notary', 'out'], ['llp', 'out']],
    'Bank & card fees': [['monthly fee', 'out'], ['service charge', 'out'], ['service fee', 'out'], ['account fee', 'out'], ['nsf', 'out'], ['overdraft', 'out'], ['interest charge', 'out'], ['annual fee', 'out'], ['merchant fee', 'out'], ['moneris', 'out'], ['square', 'out'], ['stripe', 'out'], ['global payments', 'out'], ['e-transfer fee', 'out'], ['interac fee', 'out']],
    'GST & taxes': [['receiver general', 'out'], ['cra', 'out'], ['canada revenue', 'out'], ['gst', 'out'], ['revenue canada', 'out'], ['worksafebc', 'out'], ['worksafe bc', 'out'], ['minister of finance', 'out'], ['property tax', 'out']],
    'Other income': [['interest paid', 'in'], ['deposit interest', 'in'], ['gst refund', 'in'], ['canada revenue', 'in']],
    'Owner draw': [['owner draw', 'out'], ['owners draw', 'out'], ['shareholder', 'out'], ['dividend', 'out']],
    'Transfers between accounts': [['transfer to', 'any'], ['transfer from', 'any'], ['tfr-to', 'any'], ['tfr-fr', 'any'], ['online transfer', 'any'], ['online banking transfer', 'any'], ['credit card payment', 'any'], ['payment - thank you', 'any'], ['payment thank you', 'any'], ['visa payment', 'any'], ['mastercard payment', 'any']],
  };
  const catId = db.prepare('SELECT id FROM categories WHERE name = ?');
  const insRule = db.prepare('INSERT INTO rules (pattern, direction, category_id) VALUES (?, ?, ?)');
  for (const [name, rules] of Object.entries(DEFAULT_RULES)) {
    const id = catId.get(name).id;
    for (const [pattern, direction] of rules) insRule.run(pattern, direction, id);
  }
}

export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export const today = () => new Date().toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'America/Vancouver' });
