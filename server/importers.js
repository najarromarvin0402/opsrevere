// Reads bank CSV exports. Recognises the layouts used by RBC, TD, Scotiabank,
// BMO and CIBC, and falls back to working the columns out from their contents.
// The person importing always sees a preview and can correct the column mapping.
import crypto from 'node:crypto';
import { parse } from 'csv-parse/sync';

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

export function parseDate(raw, order = 'mdy') {
  const s = String(raw ?? '').trim();
  let m;
  const out = (y, mo, d) => {
    y = Number(y); mo = Number(mo); d = Number(d);
    if (y < 100) y += 2000;
    if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && y >= 1990 && y <= 2100)) return null;
    const date = new Date(Date.UTC(y, mo - 1, d));
    if (date.getUTCDate() !== d) return null;
    return date.toISOString().slice(0, 10);
  };
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/))) return out(m[1], m[2], m[3]);
  if ((m = s.match(/^(\d{4})(\d{2})(\d{2})$/))) return out(m[1], m[2], m[3]);
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/))) return order === 'dmy' ? out(m[3], m[2], m[1]) : out(m[3], m[1], m[2]);
  if ((m = s.match(/^(\d{1,2})[-\s]([A-Za-z]{3})[A-Za-z]*\.?[-\s,]+(\d{2,4})$/)) && MONTHS[m[2].toLowerCase()]) return out(m[3], MONTHS[m[2].toLowerCase()], m[1]);
  if ((m = s.match(/^([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/)) && MONTHS[m[1].toLowerCase()]) return out(m[3], MONTHS[m[1].toLowerCase()], m[2]);
  return null;
}

// "1,234.56", "$1234.56", "(45.00)", "-45.00", "45.00-", "45.00 CR" -> integer cents, or null
export function parseAmount(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  if (/-$/.test(s)) { negative = true; s = s.slice(0, -1); }
  if (/\bDR$/i.test(s)) { negative = true; s = s.replace(/\s*DR$/i, ''); }
  s = s.replace(/\s*CR$/i, '').replace(/[$,\s]|CAD|USD/gi, '');
  if (s.startsWith('-')) { negative = !negative; s = s.slice(1); }
  if (s.startsWith('+')) s = s.slice(1);
  if (!/^\d*\.?\d+$/.test(s)) return null;
  const cents = Math.round(parseFloat(s) * 100);
  return negative ? -cents : cents;
}

const looksLikeDate = (v) => parseDate(v, 'mdy') !== null || parseDate(v, 'dmy') !== null;
const share = (rows, col, test) => {
  const filled = rows.map((r) => r[col]).filter((v) => String(v ?? '').trim() !== '');
  return filled.length ? filled.filter(test).length / filled.length : 0;
};

function readRows(text) {
  const clean = String(text).replace(/^﻿/, '');
  const delimiter = [',', ';', '\t'].map((d) => [d, (clean.slice(0, 4000).match(new RegExp(d === '\t' ? '\t' : `\\${d}`, 'g')) || []).length]).sort((a, b) => b[1] - a[1])[0][0];
  return parse(clean, { delimiter, relax_column_count: true, relax_quotes: true, skip_empty_lines: true, trim: true });
}

// Works out which row is the header (if any) and which columns hold what.
export function detect(text) {
  const all = readRows(text);
  if (!all.length) throw new Error('That file has no rows.');

  // Header = first of the leading rows that names a date column and holds no dates itself.
  let headerIndex = -1;
  for (let i = 0; i < Math.min(all.length, 8); i++) {
    const row = all[i];
    if (row.length >= 2 && row.some((c) => /date/i.test(c)) && !row.some(looksLikeDate)) { headerIndex = i; break; }
  }
  const header = headerIndex >= 0 ? all[headerIndex].map((c) => String(c).trim()) : null;
  // Skip any preamble lines (BMO starts with "Following data is valid as of ...").
  let body = all.slice(headerIndex + 1).filter((r) => r.length >= 2 && r.some(looksLikeDate));
  const width = Math.max(...body.map((r) => r.length), header ? header.length : 0);
  body = body.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? ''));
  if (!body.length) throw new Error('No dated rows found. Is this a transaction export?');

  const mapping = { date: null, description: [], amount: null, debit: null, credit: null, balance: null };
  let format = 'Columns worked out from the file';

  if (header) {
    const find = (re, taken = []) => header.findIndex((h, i) => re.test(h) && !taken.includes(i));
    mapping.date = find(/^(transaction date|date posted|posting date|posted date|date)$/i);
    if (mapping.date < 0) mapping.date = find(/date/i);
    header.forEach((h, i) => { if (/desc|payee|memo|details|merchant|^name$/i.test(h)) mapping.description.push(i); });
    const debit = find(/withdraw|debit|money out|paid out/i);
    const credit = find(/deposit|^credit|money in|paid in/i);
    const amount = find(/^cad\$?$|amount/i);
    const balance = find(/balance/i);
    if (amount >= 0) mapping.amount = amount;
    else if (debit >= 0 || credit >= 0) { mapping.debit = debit >= 0 ? debit : null; mapping.credit = credit >= 0 ? credit : null; }
    if (balance >= 0) mapping.balance = balance;
    const names = header.join('|').toLowerCase();
    if (names.includes('description 1') && names.includes('cad$')) format = 'RBC';
    else if (names.includes('first bank card') || names.includes('date posted')) format = 'BMO';
    else if (names.includes('sub-description')) format = 'Scotiabank';
    else format = 'File with column headings';
  }

  if (mapping.date === null || mapping.date < 0) {
    mapping.date = Array.from({ length: width }, (_, i) => i).find((i) => share(body, i, looksLikeDate) > 0.9) ?? null;
  }
  if (mapping.amount === null && mapping.debit === null && mapping.credit === null) {
    // No headings: numbers after the date column are money, text is description.
    const numeric = [], textual = [];
    for (let i = 0; i < width; i++) {
      if (i === mapping.date) continue;
      const filled = share(body, i, () => true) > 0 || body.some((r) => r[i] !== '');
      if (!filled) continue;
      if (share(body, i, (v) => parseAmount(v) !== null) > 0.95) numeric.push(i);
      else if (share(body, i, (v) => /[A-Za-z]{2}/.test(v)) > 0.3) textual.push(i);
    }
    mapping.description = textual;
    if (numeric.length === 1) { mapping.amount = numeric[0]; }
    else if (numeric.length === 2) { [mapping.debit, mapping.credit] = numeric; }
    else if (numeric.length >= 3) { [mapping.debit, mapping.credit, mapping.balance] = numeric; }
    if (!header) {
      if (numeric.length >= 3 && width === 5) format = 'TD';
      else if (numeric.length === 2) format = 'CIBC';
      else if (numeric.length === 1 && mapping.amount === 1) format = 'Scotiabank';
    }
  }

  // Day-first or month-first? Decide from any value that can only be one of them.
  let dateOrder = 'mdy';
  if (mapping.date !== null) {
    for (const r of body) {
      const m = String(r[mapping.date]).match(/^(\d{1,2})[-/.](\d{1,2})[-/.]\d{2,4}$/);
      if (m && Number(m[1]) > 12) { dateOrder = 'dmy'; break; }
      if (m && Number(m[2]) > 12) { dateOrder = 'mdy'; break; }
    }
  }

  return {
    format,
    header,
    columns: Array.from({ length: width }, (_, i) => ({ index: i, name: header?.[i] || `Column ${i + 1}`, sample: body.find((r) => r[i] !== '')?.[i] ?? '' })),
    mapping,
    dateOrder,
    body,
  };
}

// Turns the file into transactions using a (possibly corrected) mapping.
export function extract(text, options = {}) {
  const found = detect(text);
  const mapping = { ...found.mapping, ...(options.mapping || {}) };
  const dateOrder = options.dateOrder || found.dateOrder;
  const flip = Boolean(options.flipSign);
  if (mapping.date === null || mapping.date === undefined) throw new Error('Choose which column holds the date.');
  if (mapping.amount == null && mapping.debit == null && mapping.credit == null) throw new Error('Choose which column holds the amount.');

  const rows = [];
  const skipped = [];
  found.body.forEach((r, i) => {
    const date = parseDate(r[mapping.date], dateOrder);
    let cents = null;
    if (mapping.amount != null) cents = parseAmount(r[mapping.amount]);
    else {
      const debit = mapping.debit != null ? parseAmount(r[mapping.debit]) : null;
      const credit = mapping.credit != null ? parseAmount(r[mapping.credit]) : null;
      if (debit !== null || credit !== null) cents = Math.abs(credit || 0) - Math.abs(debit || 0);
    }
    if (!date || cents === null) { skipped.push({ line: i + 1, raw: r.join(', ') }); return; }
    if (cents === 0) return;
    if (flip) cents = -cents;
    const description = (mapping.description || []).map((c) => String(r[c] ?? '').trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ') || '(no description)';
    const balance = mapping.balance != null ? parseAmount(r[mapping.balance]) : null;
    rows.push({ date, description, amount_cents: cents, balance_cents: balance });
  });

  // Identical rows on the same day get a running number so real repeats are kept,
  // while re-importing an overlapping file still skips what is already there.
  const seen = new Map();
  for (const row of rows) {
    const base = `${row.date}|${row.amount_cents}|${row.description.toLowerCase()}`;
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    row.fingerprint = crypto.createHash('sha1').update(`${base}|${n}`).digest('hex');
  }

  // Balance after the most recent row, when the file carries a running balance.
  let closing = null;
  const withBalance = rows.filter((r) => r.balance_cents !== null);
  if (withBalance.length) {
    const first = withBalance[0], last = withBalance[withBalance.length - 1];
    const newest = last.date >= first.date ? last : first;
    closing = { date: newest.date, balance_cents: flip ? -newest.balance_cents : newest.balance_cents };
  }

  return { format: found.format, columns: found.columns, mapping, dateOrder, flipSign: flip, rows, skipped, closing };
}
