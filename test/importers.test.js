import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { extract, parseAmount, parseDate } from '../server/importers.js';

const sample = (name) => fs.readFileSync(new URL(`./samples/${name}.csv`, import.meta.url), 'utf8');

test('amounts', () => {
  assert.equal(parseAmount('1,234.56'), 123456);
  assert.equal(parseAmount('($45.00)'), -4500);
  assert.equal(parseAmount('45.10-'), -4510);
  assert.equal(parseAmount('-0.07'), -7);
  assert.equal(parseAmount('abc'), null);
  assert.equal(parseAmount(''), null);
});

test('dates', () => {
  assert.equal(parseDate('11/3/2026'), '2026-11-03');
  assert.equal(parseDate('3/11/2026', 'dmy'), '2026-11-03');
  assert.equal(parseDate('20261103'), '2026-11-03');
  assert.equal(parseDate('Nov 3, 2026'), '2026-11-03');
  assert.equal(parseDate('03-Nov-2026'), '2026-11-03');
  assert.equal(parseDate('2/30/2026'), null);
});

test('RBC', () => {
  const r = extract(sample('rbc'));
  assert.equal(r.format, 'RBC');
  assert.equal(r.rows.length, 9);
  assert.deepEqual(r.rows[0], { ...r.rows[0], date: '2026-11-03', description: 'MISC PAYMENT PACIFIC BLUE CROSS', amount_cents: 184050 });
  assert.equal(r.rows[6].amount_cents, -420000);
  assert.notEqual(r.rows[3].fingerprint, r.rows[4].fingerprint, 'two identical deposits on one day are both kept');
  assert.equal(extract(sample('rbc')).rows[3].fingerprint, r.rows[3].fingerprint, 're-import gives the same keys');
});

test('TD (no headings, withdrawals/deposits/balance)', () => {
  const r = extract(sample('td'));
  assert.equal(r.format, 'TD');
  assert.deepEqual(r.rows.map((x) => x.amount_cents), [64000, 120025, -18840, -210000]);
  assert.deepEqual(r.closing, { date: '2026-11-28', balance_cents: 955185 });
});

test('BMO (preamble line, YYYYMMDD)', () => {
  const r = extract(sample('bmo'));
  assert.equal(r.format, 'BMO');
  assert.deepEqual(r.rows.map((x) => [x.date, x.amount_cents]), [['2026-11-03', -4567], ['2026-11-04', 150000]]);
  assert.match(r.rows[1].description, /MANULIFE/);
});

test('CIBC (debit, credit)', () => {
  const r = extract(sample('cibc'));
  assert.deepEqual(r.rows.map((x) => x.amount_cents), [-5812, 84500]);
});

test('Scotiabank (signed amount) and day-first detection', () => {
  const r = extract(sample('scotia'));
  assert.equal(r.dateOrder, 'dmy');
  const mdy = extract(sample('scotia').split('\n').slice(0, 2).join('\n'));
  assert.deepEqual(mdy.rows.map((x) => [x.date, x.amount_cents, x.description]), [['2026-11-03', -7550, 'POS Purchase CANADIAN LINEN SUPPLY'], ['2026-11-04', 230000, 'Deposit MONERIS SETTLEMENT']]);
});

test('flip sign for credit cards', () => {
  assert.equal(extract(sample('cibc'), { flipSign: true }).rows[0].amount_cents, 5812);
});
