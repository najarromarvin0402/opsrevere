// Revere Wellness Books - browser app. No build step: plain modules and DOM.

// ---------- Small helpers ----------
const SVG_NS = 'http://www.w3.org/2000/svg';
function build(ns, tag, attrs, children) {
  const el = ns ? document.createElementNS(ns, tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.setAttribute('class', v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (!ns && k in el && !['list', 'form'].includes(k)) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}
const h = (tag, attrs, ...kids) => build(null, tag, attrs, kids);
const s = (tag, attrs, ...kids) => build(SVG_NS, tag, attrs, kids);
// replaceChildren that ignores null / false, like h() does.
const put = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false));

const cad = new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD' });
const cad0 = new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD', maximumFractionDigits: 0 });
const money = (cents) => cad.format(cents / 100).replace('-', '−');
const moneyRound = (cents) => cad0.format(Math.round(cents / 100)).replace('-', '−');
const signed = (cents) => (cents > 0 ? `+${money(cents)}` : money(cents));
const dateFmt = new Intl.DateTimeFormat('en-CA', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const fmtDate = (iso) => (iso ? dateFmt.format(new Date(`${iso.slice(0, 10)}T00:00:00Z`)) : '');
const monthFmt = new Intl.DateTimeFormat('en-CA', { month: 'short', timeZone: 'UTC' });
const monthLongFmt = new Intl.DateTimeFormat('en-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const iso = (d) => d.toISOString().slice(0, 10);
const todayIso = () => new Date().toLocaleDateString('en-CA');

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'revere-books' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.user) { state.user = null; renderGate(); }
  if (!res.ok) throw new Error(data.error || 'Something went wrong. Try again.');
  return data;
}

function toast(message, { bad = false, action, onAction } = {}) {
  const el = h('div', { class: `toast${bad ? ' bad' : ''}`, role: bad ? 'alert' : 'status' }, h('span', {}, message));
  if (action) el.append(h('button', { onclick: () => { el.remove(); onAction(); } }, action));
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), action ? 9000 : 4500);
}
const guard = (fn) => async (...args) => { try { return await fn(...args); } catch (err) { toast(err.message, { bad: true }); } };

// Modal with a form. onSubmit returns when done; throwing shows the message inside the dialog.
function openDialog({ title, body, submit, onSubmit, wide = false, extra = [] }) {
  const error = h('p', { class: 'error', role: 'alert' });
  const submitBtn = submit ? h('button', { class: 'primary', type: 'submit' }, submit) : null;
  const dlg = h('dialog', { class: wide ? 'wide' : '' },
    h('form', { method: 'dialog', onsubmit: async (e) => {
      e.preventDefault();
      if (!onSubmit) return dlg.close();
      error.textContent = '';
      submitBtn.disabled = true;
      try { if ((await onSubmit(new FormData(e.target), dlg)) !== false) dlg.close(); }
      catch (err) { error.textContent = err.message; }
      finally { submitBtn.disabled = false; }
    } },
      h('h2', {}, title), body, error,
      h('div', { class: 'foot' }, extra, h('button', { type: 'button', onclick: () => dlg.close() }, submit ? 'Cancel' : 'Close'), submitBtn)));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  return dlg;
}
const field = (label, input, hint) => h('label', {}, label, input, hint ? h('span', { class: 'hint' }, hint) : null);

// ---------- State ----------
const state = { user: null, business: '', bank: { available: false }, needsSetup: false, setupCode: false, categories: [], accounts: [] };
const can = (role) => ({ viewer: 1, bookkeeper: 2, owner: 3 })[state.user?.role] >= { viewer: 1, bookkeeper: 2, owner: 3 }[role];
const app = document.getElementById('app');

async function loadLookups() {
  const [cats, accts] = await Promise.all([api('GET', '/api/categories'), api('GET', '/api/accounts')]);
  state.categories = cats.categories;
  state.rules = cats.rules;
  state.accounts = accts.accounts;
  state.connections = accts.connections;
}

function categoryOptions(selected, { blank = 'Uncategorized' } = {}) {
  const groups = [['income', 'Money in'], ['expense', 'Money out'], ['transfer', 'Not income or expense']];
  return [
    h('option', { value: '', selected: !selected }, blank),
    groups.map(([kind, label]) => h('optgroup', { label }, state.categories.filter((c) => c.kind === kind && (!c.archived || c.id === selected)).map((c) => h('option', { value: c.id, selected: c.id === selected }, c.name)))),
  ];
}
const accountOptions = (selected, list = state.accounts.filter((a) => !a.archived)) => list.map((a) => h('option', { value: a.id, selected: a.id === selected }, a.name));

// ---------- Sign in / first run ----------
function wave() {
  return s('svg', { viewBox: '0 0 600 90', preserveAspectRatio: 'none', 'aria-hidden': 'true' },
    s('path', { d: 'M0 60 C80 20 140 90 220 55 S360 10 440 50 540 80 600 30', fill: 'none', stroke: '#9fd3bf', 'stroke-width': 3, 'stroke-linecap': 'round' }),
    s('path', { d: 'M0 75 C90 45 150 95 230 70 S370 35 450 68 550 88 600 55', fill: 'none', stroke: '#2f5a50', 'stroke-width': 3, 'stroke-linecap': 'round' }));
}

function renderGate() {
  const setup = state.needsSetup;
  const error = h('p', { class: 'error', role: 'alert' });
  const form = h('form', { class: 'form', onsubmit: async (e) => {
    e.preventDefault();
    error.textContent = '';
    const f = Object.fromEntries(new FormData(e.target));
    try {
      const out = await api('POST', setup ? '/api/setup' : '/api/login', f);
      state.user = out.user;
      state.needsSetup = false;
      await start();
    } catch (err) { error.textContent = err.message; }
  } },
    h('h2', {}, setup ? 'Create the owner account' : 'Sign in'),
    setup ? h('p', { class: 'muted' }, 'This first account can connect banks and add your bookkeeper or staff.') : null,
    setup ? field('Your name', h('input', { name: 'name', required: true, autocomplete: 'name' })) : null,
    field('Email', h('input', { name: 'email', type: 'email', required: true, autocomplete: 'username' })),
    field('Password', h('input', { name: 'password', type: 'password', required: true, minLength: setup ? 10 : 1, autocomplete: setup ? 'new-password' : 'current-password' }), setup ? 'At least 10 characters.' : null),
    setup && state.setupCode ? field('Setup code', h('input', { name: 'setup_code', required: true, autocomplete: 'off' }), 'The SETUP_CODE value from the server settings.') : null,
    error,
    h('button', { class: 'primary', type: 'submit' }, setup ? 'Create account' : 'Sign in'));
  put(app, h('div', { class: 'gate' },
    h('aside', {}, h('div', {}, h('h1', {}, 'Money in, money out, and what is in the bank.'), h('p', {}, state.business)), wave()),
    h('section', {}, form)));
}

// ---------- Shell and routing ----------
const ROUTES = [
  ['overview', 'Overview', 'viewer'],
  ['transactions', 'Transactions', 'viewer'],
  ['reports', 'Reports', 'viewer'],
  ['accounts', 'Accounts & banks', 'viewer'],
  ['categories', 'Categories & rules', 'viewer'],
  ['team', 'Team', 'owner'],
];
let main;

function renderShell() {
  main = h('main', {});
  const nav = h('nav', { 'aria-label': 'Sections' }, ROUTES.filter((r) => can(r[2])).map(([id, label]) => h('a', { href: `#/${id}`, 'data-route': id }, label)));
  put(app, h('div', { class: 'shell' },
    h('div', { class: 'rail' },
      h('div', { class: 'brand' }, h('strong', {}, 'Revere Books'), h('span', {}, state.business)),
      nav,
      h('div', { class: 'who' }, h('b', {}, state.user.name), h('span', {}, { owner: 'Owner', bookkeeper: 'Bookkeeper', viewer: 'View only' }[state.user.role]), h('br'),
        h('button', { onclick: changePassword }, 'Change password'),
        h('button', { onclick: guard(async () => { await api('POST', '/api/logout'); state.user = null; renderGate(); }) }, 'Sign out'))),
    main));
}

const views = {};
async function route() {
  if (!state.user) return;
  const [id, query] = (location.hash.replace(/^#\//, '') || 'overview').split('?');
  const known = ROUTES.find((r) => r[0] === id && can(r[2])) ? id : 'overview';
  document.querySelectorAll('.rail nav a').forEach((a) => (a.dataset.route === known ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  try {
    await loadLookups();
    await views[known](new URLSearchParams(query || ''));
  } catch (err) {
    if (state.user) put(main, h('div', { class: 'panel empty' }, h('h2', {}, 'This page could not load'), h('p', {}, err.message), h('div', { class: 'actions' }, h('button', { onclick: route }, 'Try again'))));
  }
}
window.addEventListener('hashchange', route);
const head = (title, sub, ...actions) => h('div', { class: 'head' }, h('div', {}, h('h1', {}, title), sub ? h('p', {}, sub) : null), h('div', { class: 'actions' }, actions));

// ---------- Periods ----------
function periods() {
  const t = todayIso(), y = Number(t.slice(0, 4)), m = Number(t.slice(5, 7));
  const first = (yy, mm) => iso(new Date(Date.UTC(yy, mm - 1, 1)));
  const last = (yy, mm) => iso(new Date(Date.UTC(yy, mm, 0)));
  const q = Math.floor((m - 1) / 3);
  return {
    'This month': [first(y, m), t],
    'Last month': [first(y, m - 1), last(y, m - 1)],
    'This quarter': [first(y, q * 3 + 1), t],
    'Last quarter': [first(y, q * 3 - 2), last(y, q * 3)],
    'Year to date': [first(y, 1), t],
    'Last year': [first(y - 1, 1), last(y - 1, 12)],
  };
}
function periodPicker(current, names, onPick) {
  const all = periods();
  return h('div', { class: 'seg', role: 'group', 'aria-label': 'Period' }, names.map((n) => h('button', { type: 'button', 'aria-pressed': String(n === current), onclick: () => onPick(n, all[n]) }, n)));
}

// ---------- Overview ----------
let overviewPeriod = 'This month';
views.overview = async () => {
  const [from, to] = periods()[overviewPeriod];
  const d = await api('GET', `/api/summary?from=${from}&to=${to}`);
  if (!d.accounts.length) {
    put(main, head('Overview'), h('div', { class: 'panel empty' },
      h('h2', {}, 'Start by adding your business bank account'),
      h('p', {}, 'Add an account, then bring in transactions from a bank file or a bank connection. Your balance and money in and out appear here.'),
      h('div', { class: 'actions' }, h('a', { class: 'btn', href: '#/accounts' }, 'Go to Accounts & banks'))));
    return;
  }
  const attention = d.accounts.filter((a) => a.needs_attention);
  const out = d.by_category.filter((c) => c.direction === 'out').slice(0, 8);
  const inc = d.by_category.filter((c) => c.direction === 'in').slice(0, 6);
  const bars = (rows, cls) => rows.length
    ? h('div', { class: `bars ${cls}` }, rows.map((c) => h('div', { class: 'bar' }, h('span', {}, c.name), h('span', { class: 'num' }, money(c.total)), h('i', { style: { width: `${Math.max(1, (c.total / rows[0].total) * 100)}%` } }))))
    : h('p', { class: 'muted' }, 'Nothing in this period yet.');

  put(main, 
    head('Overview', null, periodPicker(overviewPeriod, ['This month', 'Last month', 'This quarter', 'Year to date'], (n) => { overviewPeriod = n; route(); })),
    attention.length ? h('div', { class: 'notice' }, h('span', {}, `${attention[0].institution || 'A bank'} needs attention: ${attention[0].needs_attention}`), h('a', { href: '#/accounts' }, 'Fix in Accounts & banks')) : null,
    d.uncategorized ? h('div', { class: 'notice' }, h('span', {}, `${d.uncategorized} transaction${d.uncategorized === 1 ? ' has' : 's have'} no category yet, so reports are incomplete.`), h('a', { href: '#/transactions?category=none' }, 'Categorize them')) : null,
    h('section', { class: 'standing', 'aria-label': 'Bank balance' },
      h('div', { class: 'total' },
        h('p', {}, d.accounts.length > 1 ? `In the bank across ${d.accounts.length} accounts` : 'In the bank'),
        h('div', { class: 'figure' }, money(d.total_balance_cents)),
        balanceChart(d.balance_history)),
      h('ul', {}, d.accounts.map((a) => h('li', {}, h('span', {}, a.name, h('small', {}, a.source === 'plaid' ? `Bank connection${a.last_synced_at ? `, synced ${fmtDate(a.last_synced_at)}` : ''}` : a.last_date ? `Imported up to ${fmtDate(a.last_date)}` : 'No transactions yet')), h('b', {}, money(a.balance_cents)))))),
    h('dl', { class: 'flow' },
      h('div', {}, h('dt', {}, 'Money in'), h('dd', { class: 'in' }, money(d.money_in)), h('small', {}, `${fmtDate(from)} to ${fmtDate(to)}`)),
      h('div', {}, h('dt', {}, 'Money out'), h('dd', { class: 'out' }, money(d.money_out)), h('small', {}, 'Transfers and owner draws excluded')),
      h('div', {}, h('dt', {}, d.net >= 0 ? 'Kept' : 'Shortfall'), h('dd', {}, money(d.net)), h('small', {}, 'Money in minus money out'))),
    h('div', { class: 'grid two', style: { marginBottom: '20px' } },
      h('div', { class: 'panel' }, h('h2', {}, 'Last 12 months'), h('p', {}, 'Money in rises above the line, money out falls below it.'), tideChart(d.months)),
      h('div', { class: 'panel' }, h('h2', {}, 'Where money went'), h('p', {}, overviewPeriod), bars(out, 'expense'), h('h2', { style: { margin: '22px 0 12px' } }, 'Where money came from'), bars(inc, 'income'))),
    h('div', { class: 'panel' }, h('h2', {}, 'Latest transactions'), h('p', {}, h('a', { href: '#/transactions' }, 'See all transactions')), txTable(d.recent, { compact: true })));
};

function balanceChart(points) {
  const W = 600, H = 120, pad = 10;
  const vals = points.map((p) => p.balance_cents);
  const min = Math.min(...vals), max = Math.max(...vals), span = max - min || 1;
  const x = (i) => (i / (points.length - 1)) * W;
  const y = (v) => pad + (1 - (v - min) / span) * (H - pad * 2 - 14);
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(p.balance_cents).toFixed(1)}`).join(' ');
  return s('svg', { class: 'balance', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': `Balance over the last ${points.length - 1} days, from ${money(vals[0])} to ${money(vals[vals.length - 1])}` },
    s('path', { d: `${line} L${W} ${H} L0 ${H} Z`, fill: '#1f4a40' }),
    s('path', { d: line, fill: 'none', stroke: '#9fd3bf', 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke' }));
}

function tideChart(months) {
  const W = 720, H = 300, left = 8, right = 8, band = 26;
  const peak = Math.max(1, ...months.map((m) => Math.max(m.money_in, m.money_out)));
  const half = (H - band) / 2 - 18;
  const mid = H / 2;
  const slot = (W - left - right) / months.length, bw = Math.min(34, slot * 0.62);
  const g = s('svg', { class: 'tide', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Money in and money out for each of the last 12 months' });
  g.append(s('rect', { x: 0, y: mid - band / 2, width: W, height: band, fill: '#f1f5f3', rx: 6 }));
  months.forEach((m, i) => {
    const cx = left + slot * i + slot / 2;
    const up = (m.money_in / peak) * half, down = (m.money_out / peak) * half;
    const label = monthFmt.format(new Date(`${m.month}-01T00:00:00Z`));
    const tip = `${monthLongFmt.format(new Date(`${m.month}-01T00:00:00Z`))}: in ${money(m.money_in)}, out ${money(m.money_out)}, net ${money(m.money_in - m.money_out)}`;
    const grp = s('g', {}, s('title', {}, tip));
    if (m.money_in) grp.append(s('rect', { x: cx - bw / 2, y: mid - band / 2 - up, width: bw, height: Math.max(up, 2), rx: 4, fill: '#1b7a5a' }));
    if (m.money_out) grp.append(s('rect', { x: cx - bw / 2, y: mid + band / 2, width: bw, height: Math.max(down, 2), rx: 4, fill: '#a13a59' }));
    grp.append(s('text', { x: cx, y: mid + 4.5, 'text-anchor': 'middle', 'font-size': 12.5, fill: '#5d6f69', 'font-weight': i === months.length - 1 ? 700 : 400 }, label));
    if (i === months.length - 1 || m.money_in === peak) if (m.money_in) grp.append(s('text', { x: cx, y: mid - band / 2 - up - 6, 'text-anchor': 'middle', 'font-size': 11.5, fill: '#1b7a5a', 'font-weight': 600 }, moneyRound(m.money_in)));
    if (i === months.length - 1 || m.money_out === peak) if (m.money_out) grp.append(s('text', { x: cx, y: mid + band / 2 + down + 14, 'text-anchor': 'middle', 'font-size': 11.5, fill: '#a13a59', 'font-weight': 600 }, moneyRound(m.money_out)));
    g.append(grp);
  });
  return g;
}

// ---------- Transactions ----------
function suggestRuleText(description) {
  const words = description.toLowerCase().replace(/[^a-z&'.\- ]+/g, ' ').split(/\s+/).filter((w) => w.length > 1);
  const generic = /^(interac|e-transfer|etransfer|e-tfr|transfer|deposit|withdrawal|cheque|chq|atm|pos|purchase|payment|pre-authorized|preauthorized|misc|online|branch|debit|credit|from|to|the|sent|received|payment|bill|misc)$/;
  const useful = words.filter((w) => !generic.test(w)).slice(0, 2).join(' ');
  return useful.length >= 4 ? useful : '';
}

function txTable(rows, { compact = false, onChange } = {}) {
  if (!rows.length) return h('p', { class: 'muted', style: { padding: '14px 0' } }, 'No transactions match.');
  const editable = can('bookkeeper');
  return h('div', { class: 'tablewrap' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Date'), h('th', {}, 'Description'), h('th', {}, 'Category'), h('th', { class: 'amount' }, 'Amount'))),
    h('tbody', {}, rows.map((t) => h('tr', {},
      h('td', { class: 'num' }, fmtDate(t.date)),
      h('td', {}, editable && !compact ? h('button', { class: 'link', style: { textAlign: 'left', textDecoration: 'none', color: 'inherit' }, title: 'Edit', onclick: () => editTransaction(t, onChange) }, t.description) : t.description,
        h('span', { class: 'sub' }, t.account, t.pending ? ' · pending' : '', t.notes ? ` · ${t.notes}` : '')),
      h('td', {}, editable && !compact
        ? h('select', { class: t.category_id ? '' : 'unset', 'aria-label': `Category for ${t.description}`, onchange: guard(async (e) => {
            const category_id = e.target.value ? Number(e.target.value) : null;
            await api('PATCH', `/api/transactions/${t.id}`, { category_id });
            e.target.className = category_id ? '' : 'unset';
            t.category_id = category_id;
            const textForRule = category_id ? suggestRuleText(t.description) : '';
            const name = state.categories.find((c) => c.id === category_id)?.name;
            if (textForRule) toast(`Filed under ${name}.`, { action: `Always for "${textForRule}"`, onAction: guard(async () => {
              const r = await api('POST', '/api/rules', { pattern: textForRule, direction: t.amount_cents >= 0 ? 'in' : 'out', category_id });
              toast(`Rule saved.${r.categorized ? ` ${r.categorized} more categorized.` : ''}`);
              onChange?.();
            }) });
          }) }, categoryOptions(t.category_id))
        : t.category || h('span', { class: 'tag warn' }, 'Uncategorized')),
      h('td', { class: `amount ${t.amount_cents >= 0 ? 'in' : 'out'}` }, signed(t.amount_cents)))))));
}

views.transactions = async (params) => {
  const f = { q: params.get('q') || '', account: params.get('account') || '', category: params.get('category') || '', direction: params.get('direction') || '', from: params.get('from') || '', to: params.get('to') || '' };
  let rows = [], total = 0;
  const list = h('div', {}), totals = h('div', { class: 'totals' }), more = h('div', { class: 'more' });
  const qs = () => new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString();
  const exportLink = h('a', { class: 'btn', href: '/api/export.csv' }, 'Download CSV');

  const load = guard(async (append = false) => {
    const d = await api('GET', `/api/transactions?${qs()}&limit=100&offset=${append ? rows.length : 0}`);
    rows = append ? rows.concat(d.rows) : d.rows;
    total = d.count;
    exportLink.href = `/api/export.csv?${qs()}`;
    put(totals, h('span', {}, h('b', {}, total.toLocaleString()), ' transactions'), h('span', {}, 'In ', h('b', { class: 'in' }, money(d.money_in))), h('span', {}, 'Out ', h('b', { class: 'out' }, money(d.money_out))), h('span', {}, 'Net ', h('b', {}, money(d.money_in - d.money_out))));
    put(list, txTable(rows, { onChange: () => load() }));
    put(more, rows.length < total ? h('button', { onclick: () => load(true) }, `Show more (${(total - rows.length).toLocaleString()} left)`) : '');
  });
  let timer;
  const set = (key, delay = 0) => (e) => { f[key] = e.target.value; clearTimeout(timer); timer = setTimeout(() => { history.replaceState(null, '', `#/transactions${qs() ? `?${qs()}` : ''}`); load(); }, delay); };

  put(main, 
    head('Transactions', 'Every line from your accounts. New lines are categorized by your rules; change any category here.',
      exportLink,
      can('bookkeeper') ? h('button', { class: 'primary', onclick: () => addTransaction(load) }, 'Add a transaction') : null),
    h('div', { class: 'panel' },
      h('div', { class: 'filters' },
        h('input', { type: 'search', placeholder: 'Search description or notes', value: f.q, 'aria-label': 'Search', oninput: set('q', 250) }),
        h('select', { 'aria-label': 'Account', onchange: set('account') }, h('option', { value: '' }, 'All accounts'), accountOptions(Number(f.account), state.accounts)),
        h('select', { 'aria-label': 'Category', onchange: set('category') }, h('option', { value: '' }, 'All categories'), h('option', { value: 'none', selected: f.category === 'none' }, 'Uncategorized'), state.categories.map((c) => h('option', { value: c.id, selected: String(c.id) === f.category }, c.name))),
        h('select', { 'aria-label': 'Direction', onchange: set('direction') }, [['', 'In and out'], ['in', 'Money in'], ['out', 'Money out']].map(([v, l]) => h('option', { value: v, selected: f.direction === v }, l))),
        h('input', { type: 'date', value: f.from, 'aria-label': 'From date', onchange: set('from') }),
        h('input', { type: 'date', value: f.to, 'aria-label': 'To date', onchange: set('to') })),
      totals, list, more));
  await load();
};

function txFields(t = {}) {
  const amount = t.amount_cents ? (Math.abs(t.amount_cents) / 100).toFixed(2) : '';
  return [
    h('div', { class: 'row' },
      field('Date', h('input', { name: 'date', type: 'date', required: true, value: t.date || todayIso() })),
      field('Account', h('select', { name: 'account_id', required: true, disabled: Boolean(t.id) }, accountOptions(t.account_id)))),
    field('Description', h('input', { name: 'description', required: true, maxLength: 300, value: t.description || '', placeholder: 'Cash payment, massage session' })),
    h('div', { class: 'row' },
      field('Direction', h('select', { name: 'direction' }, h('option', { value: 'in', selected: !(t.amount_cents < 0) }, 'Money in'), h('option', { value: 'out', selected: t.amount_cents < 0 }, 'Money out'))),
      field('Amount', h('input', { name: 'amount', type: 'number', step: '0.01', min: '0.01', required: true, value: amount, inputMode: 'decimal' }))),
  ];
}

function addTransaction(done) {
  if (!state.accounts.some((a) => !a.archived)) return toast('Add an account first, in Accounts & banks.', { bad: true });
  openDialog({
    title: 'Add a transaction',
    body: h('div', { class: 'form' }, h('p', { class: 'muted' }, 'For cash or anything that does not come through a bank feed.'), txFields(),
      field('Category', h('select', { name: 'category_id' }, categoryOptions(null, { blank: 'Decide from my rules' }))),
      field('Notes', h('textarea', { name: 'notes', maxLength: 500 }))),
    submit: 'Add transaction',
    onSubmit: async (fd) => { await api('POST', '/api/transactions', Object.fromEntries(fd)); toast('Transaction added.'); done(); },
  });
}

function editTransaction(t, done) {
  const manual = t.source === 'manual';
  const suggestion = suggestRuleText(t.description);
  const remember = h('input', { type: 'checkbox', name: 'remember', checked: Boolean(suggestion) && !t.category_id });
  const rememberText = h('input', { name: 'remember_text', value: suggestion, maxLength: 80, 'aria-label': 'Text to look for' });
  openDialog({
    title: manual ? 'Edit transaction' : t.description,
    body: h('div', { class: 'form' },
      manual ? txFields(t) : h('p', { class: 'muted' }, `${fmtDate(t.date)} · ${t.account} · `, h('b', { class: t.amount_cents >= 0 ? 'in' : 'out' }, signed(t.amount_cents)), t.source === 'plaid' ? ' · from your bank connection' : ' · from a bank file'),
      field('Category', h('select', { name: 'category_id' }, categoryOptions(t.category_id))),
      h('label', { class: 'check' }, remember, h('span', {}, `Use this category from now on for ${t.amount_cents >= 0 ? 'deposits' : 'payments'} whose description contains:`)),
      rememberText,
      field('Notes', h('textarea', { name: 'notes', maxLength: 500 }, t.notes || ''))),
    submit: 'Save changes',
    extra: t.source !== 'plaid' ? [h('button', { type: 'button', class: 'danger left', onclick: guard(async (e) => {
      if (!confirm('Delete this transaction? This cannot be undone.')) return;
      await api('DELETE', `/api/transactions/${t.id}`);
      e.target.closest('dialog').close();
      toast('Transaction deleted.');
      done?.();
    }) }, 'Delete')] : [],
    onSubmit: async (fd) => {
      const body = Object.fromEntries(fd);
      body.category_id = body.category_id || null;
      if (!remember.checked || !body.category_id) delete body.remember_text;
      delete body.remember;
      const r = await api('PATCH', `/api/transactions/${t.id}`, body);
      toast(r.also_categorized ? `Saved. ${r.also_categorized} similar transaction${r.also_categorized === 1 ? '' : 's'} categorized too.` : 'Changes saved.');
      done?.();
    },
  });
}

// ---------- Accounts & banks ----------
const TYPE_LABEL = { chequing: 'Chequing', savings: 'Savings', credit: 'Credit card', cash: 'Cash' };

views.accounts = async () => {
  const { accounts, connections } = state;
  const editor = can('bookkeeper'), isOwner = can('owner');
  const active = accounts.filter((a) => !a.archived), archived = accounts.filter((a) => a.archived);

  const row = (a) => h('tr', {},
    h('td', {}, h('b', {}, a.name), h('span', { class: 'sub' }, [a.institution, TYPE_LABEL[a.type], a.mask ? `ending ${a.mask}` : ''].filter(Boolean).join(' · '))),
    h('td', {}, a.source === 'plaid' ? h('span', { class: `tag ${a.needs_attention ? 'warn' : 'live'}` }, a.needs_attention ? 'Needs reconnecting' : 'Bank connection') : h('span', { class: 'tag' }, 'File import'),
      h('span', { class: 'sub' }, a.tx_count ? `${a.tx_count.toLocaleString()} transactions, latest ${fmtDate(a.last_date)}` : 'No transactions yet')),
    h('td', { class: 'amount' }, money(a.balance_cents)),
    h('td', {}, h('div', { class: 'actions', style: { justifyContent: 'flex-end' } },
      editor && a.source === 'manual' && !a.archived ? h('button', { onclick: () => importCsv(a) }, 'Import bank file') : null,
      editor ? h('button', { onclick: () => editAccount(a) }, 'Edit') : null)));

  const bankPanel = h('div', { class: 'panel' }, h('h2', {}, 'Bank connections'));
  if (!state.bank.available) {
    bankPanel.append(h('p', {}, 'Automatic bank feeds are off. They switch on once Plaid keys are added to the server settings; until then, import your bank’s transaction file.'),
      h('ol', { class: 'steps small muted' },
        h('li', {}, 'Create a Plaid account at dashboard.plaid.com and apply for the free Trial plan (real bank data, up to 10 bank connections).'),
        h('li', {}, 'Put PLAID_CLIENT_ID, PLAID_SECRET and PLAID_ENV=production in the server settings (.env file) and restart.'),
        h('li', {}, 'Come back here and choose “Connect a bank”.')));
  } else {
    bankPanel.append(h('p', {}, state.bank.environment === 'sandbox' ? 'Running in Plaid’s sandbox: connections use test banks and made-up data.' : 'Connected banks send new transactions and balances automatically.'));
    if (connections.length) bankPanel.append(h('table', {}, h('tbody', {}, connections.map((c) => h('tr', {},
      h('td', {}, h('b', {}, c.institution_name || 'Bank'), h('span', { class: 'sub' }, c.error ? c.error : c.last_synced_at ? `Last synced ${fmtDate(c.last_synced_at)}` : 'Not synced yet')),
      h('td', {}, h('div', { class: 'actions', style: { justifyContent: 'flex-end' } },
        editor ? h('button', { onclick: guard(async (e) => { e.target.disabled = true; try { const r = await api('POST', '/api/bank/sync', { connection_id: c.id }); toast(`Synced. ${r.added} new transaction${r.added === 1 ? '' : 's'}.`); } finally { route(); } }) }, 'Sync now') : null,
        isOwner && c.error ? h('button', { class: 'primary', onclick: () => connectBank(c.id) }, 'Reconnect') : null,
        isOwner ? h('button', { class: 'danger', onclick: guard(async () => {
          if (!confirm(`Disconnect ${c.institution_name || 'this bank'}? Its accounts and past transactions stay; new ones stop arriving.`)) return;
          await api('DELETE', `/api/bank/connections/${c.id}`); toast('Bank disconnected.'); route();
        }) }, 'Disconnect') : null)))))));
    if (isOwner) bankPanel.append(h('div', { class: 'actions', style: { marginTop: '14px' } }, h('button', { class: 'primary', onclick: () => connectBank() }, 'Connect a bank')));
    else bankPanel.append(h('p', { class: 'small muted' }, 'Only an owner can connect or disconnect a bank.'));
  }

  put(main, 
    head('Accounts & banks', 'Each bank account or card you want to track. Feed each one either by bank connection or by file import, not both.',
      editor ? h('button', { class: 'primary', onclick: () => editAccount() }, 'Add an account') : null),
    h('div', { class: 'grid' },
      h('div', { class: 'panel' }, h('h2', {}, 'Accounts'),
        active.length
          ? h('div', { class: 'tablewrap' }, h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Account'), h('th', {}, 'Fed by'), h('th', { class: 'amount' }, 'Balance'), h('th', {}))), h('tbody', {}, active.map(row), archived.length ? [h('tr', {}, h('th', { colSpan: 4 }, 'Archived (left out of balances and reports)')), archived.map(row)] : null)))
          : h('div', { class: 'empty' }, h('p', {}, 'No accounts yet. Add your business chequing account to begin.'))),
      bankPanel));
};

function editAccount(a) {
  const manual = !a || a.source === 'manual';
  openDialog({
    title: a ? 'Edit account' : 'Add an account',
    body: h('div', { class: 'form' },
      field('Account name', h('input', { name: 'name', required: true, maxLength: 80, value: a?.name || '', placeholder: 'Business chequing' })),
      h('div', { class: 'row' },
        field('Bank', h('input', { name: 'institution', maxLength: 60, value: a?.institution || '', list: 'banks', placeholder: 'RBC' })),
        field('Type', h('select', { name: 'type' }, Object.entries(TYPE_LABEL).map(([v, l]) => h('option', { value: v, selected: a?.type === v }, l))))),
      h('datalist', { id: 'banks' }, ['RBC', 'TD', 'Scotiabank', 'BMO', 'CIBC', 'National Bank', 'Vancity', 'Coast Capital', 'Tangerine'].map((b) => h('option', { value: b }))),
      manual ? field(a ? 'Balance right now (leave empty to keep as is)' : 'Balance right now', h('input', { name: 'balance', type: 'number', step: '0.01', inputMode: 'decimal', placeholder: a ? (a.balance_cents / 100).toFixed(2) : '0.00' }),
        a ? 'Enter what online banking shows to bring this account in line with the bank. For a credit card, enter what you owe as a negative number.' : 'What online banking shows today. You can correct it later; a bank file with a balance column sets it for you.') : null,
      a ? h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'archived', checked: a.archived }), h('span', {}, 'Archive: keep the history but leave it out of balances and reports')) : null),
    submit: a ? 'Save changes' : 'Add account',
    extra: a && can('owner') && a.source === 'manual' ? [h('button', { type: 'button', class: 'danger left', onclick: guard(async (e) => {
      if (!confirm(`Delete ${a.name} and its ${a.tx_count} transactions? This cannot be undone.`)) return;
      await api('DELETE', `/api/accounts/${a.id}`); e.target.closest('dialog').close(); toast('Account deleted.'); route();
    }) }, 'Delete account')] : [],
    onSubmit: async (fd) => {
      const body = Object.fromEntries(fd);
      if (a) body.archived = fd.has('archived');
      await api(a ? 'PATCH' : 'POST', a ? `/api/accounts/${a.id}` : '/api/accounts', body);
      toast(a ? 'Changes saved.' : 'Account added.');
      route();
    },
  });
}

// CSV import: pick file -> preview with the detected columns -> confirm.
function importCsv(account) {
  let text = '', preview = null;
  const options = { mapping: null, dateOrder: null, flipSign: account.type === 'credit' };
  const stage = h('div', { class: 'form' });
  const colSelect = (name, label, value, allowNone = true) => field(label, h('select', { onchange: (e) => { options.mapping = { ...preview.mapping, ...options.mapping, [name]: e.target.value === '' ? null : name === 'description' ? [Number(e.target.value)] : Number(e.target.value) }; refresh(); } },
    allowNone ? h('option', { value: '' }, 'None') : null, preview.columns.map((c) => h('option', { value: c.index, selected: (Array.isArray(value) ? value[0] : value) === c.index }, `${c.name}${c.sample ? ` (e.g. ${String(c.sample).slice(0, 22)})` : ''}`))));

  const refresh = guard(async () => {
    try { preview = await api('POST', '/api/import/preview', { text, account_id: account.id, ...options }); }
    catch (err) { put(stage, h('p', { class: 'error' }, err.message)); return; }
    const m = preview.mapping;
    const fresh = preview.total - preview.already_imported;
    put(stage, 
      h('p', {}, h('b', {}, `${preview.total.toLocaleString()} transactions`), ` from ${fmtDate(preview.first_date)} to ${fmtDate(preview.last_date)}. `, h('span', { class: 'muted' }, `Layout: ${preview.format}.`),
        preview.already_imported ? h('span', {}, ` ${preview.already_imported.toLocaleString()} are already here and will be skipped; ${fresh.toLocaleString()} are new.`) : null),
      h('p', {}, 'Money in ', h('b', { class: 'in' }, money(preview.money_in)), ' · Money out ', h('b', { class: 'out' }, money(preview.money_out)), preview.closing ? h('span', {}, ' · Bank balance after last line ', h('b', {}, money(preview.closing.balance_cents))) : null),
      h('div', { class: 'tablewrap', style: { margin: 0, padding: 0 } }, h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Date'), h('th', {}, 'Description'), h('th', { class: 'amount' }, 'Amount'))),
        h('tbody', {}, preview.sample.map((r) => h('tr', {}, h('td', { class: 'num' }, fmtDate(r.date)), h('td', {}, r.description), h('td', { class: `amount ${r.amount_cents >= 0 ? 'in' : 'out'}` }, signed(r.amount_cents))))))),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: options.flipSign, onchange: (e) => { options.flipSign = e.target.checked; refresh(); } }), h('span', {}, 'Money in and money out look swapped: flip them (common for credit card files)')),
      h('details', {}, h('summary', {}, 'Columns look wrong? Adjust them'),
        h('div', { class: 'form', style: { marginTop: '12px' } },
          h('div', { class: 'row' }, colSelect('date', 'Date column', m.date, false), colSelect('description', 'Description column', m.description)),
          h('div', { class: 'row' }, colSelect('amount', 'Amount column (one signed number)', m.amount), colSelect('balance', 'Running balance column', m.balance)),
          h('div', { class: 'row' }, colSelect('debit', 'Withdrawals column', m.debit), colSelect('credit', 'Deposits column', m.credit)),
          field('Date style', h('select', { onchange: (e) => { options.dateOrder = e.target.value; refresh(); } }, h('option', { value: 'mdy', selected: preview.dateOrder === 'mdy' }, 'Month first (12/31/2026)'), h('option', { value: 'dmy', selected: preview.dateOrder === 'dmy' }, 'Day first (31/12/2026)'))))),
      preview.skipped_count ? h('p', { class: 'small muted' }, `${preview.skipped_count} line${preview.skipped_count === 1 ? '' : 's'} could not be read and will be left out, e.g. “${preview.skipped[0].raw.slice(0, 80)}”.`) : null);
  });

  openDialog({
    title: `Import a bank file into ${account.name}`,
    wide: true,
    body: h('div', { class: 'form' },
      h('p', { class: 'muted' }, 'In online banking, download the account’s transactions as CSV (sometimes called “spreadsheet” or “Excel”), then choose that file here. RBC, TD, Scotiabank, BMO and CIBC files are recognized; importing overlapping dates twice is safe.'),
      h('input', { type: 'file', accept: '.csv,.txt,text/csv', 'aria-label': 'Bank CSV file', onchange: async (e) => { const file = e.target.files[0]; if (!file) return; text = await file.text(); options.mapping = null; options.dateOrder = null; refresh(); } }),
      stage),
    submit: 'Import transactions',
    onSubmit: async () => {
      if (!text) throw new Error('Choose a file first.');
      const r = await api('POST', '/api/import/commit', { text, account_id: account.id, ...options });
      toast(`Imported ${r.added.toLocaleString()} transactions (${r.categorized.toLocaleString()} categorized automatically${r.duplicates ? `, ${r.duplicates.toLocaleString()} already here` : ''}).`);
      route();
    },
  });
}

// Plaid Link
const loadScript = (src) => new Promise((resolve, reject) => {
  if (document.querySelector(`script[src="${src}"]`)) return resolve();
  document.head.append(h('script', { src, onload: resolve, onerror: () => reject(new Error('Could not reach the bank connection service. Check your internet connection or ad blocker.')) }));
});

const connectBank = guard(async (connectionId, resume) => {
  const token = resume?.token || (await api('POST', '/api/bank/link-token', { connection_id: connectionId || null })).link_token;
  await loadScript('https://cdn.plaid.com/link/v2/stable/link-initialize.js');
  try { sessionStorage.setItem('revere_link', JSON.stringify({ token, connectionId: connectionId || null })); } catch { /* storage unavailable */ }
  const handler = window.Plaid.create({
    token,
    receivedRedirectUri: resume ? resume.uri : undefined,
    onSuccess: guard(async (publicToken, metadata) => {
      toast('Bank approved. Fetching transactions…');
      const r = connectionId
        ? await api('POST', '/api/bank/sync', { connection_id: connectionId })
        : await api('POST', '/api/bank/connect', { public_token: publicToken, institution: metadata?.institution?.name || '' });
      toast(`Connected. ${r.added} transaction${r.added === 1 ? '' : 's'} so far; older history can take a few minutes, then use “Sync now”.`);
      location.hash = '#/accounts';
      route();
    }),
    onExit: (err) => { if (err) toast(err.display_message || 'The bank connection was not completed.', { bad: true }); },
  });
  handler.open();
});

// ---------- Categories & rules ----------
views.categories = async () => {
  const editor = can('bookkeeper');
  const KIND = { income: 'Money in', expense: 'Money out', transfer: 'Not income or expense' };
  const catRow = (c) => h('tr', {},
    h('td', {}, c.name, c.archived ? h('span', { class: 'tag', style: { marginLeft: '8px' } }, 'Archived') : null),
    h('td', { class: 'muted small' }, h('a', { href: `#/transactions?category=${c.id}` }, `${c.tx_count.toLocaleString()} transactions`)),
    h('td', {}, editor ? h('div', { class: 'actions', style: { justifyContent: 'flex-end' } }, h('button', { onclick: () => editCategory(c) }, 'Edit')) : null));
  const DIR = { in: 'deposits', out: 'payments', any: 'anything' };
  const byCat = new Map();
  for (const r of state.rules) byCat.set(r.category, [...(byCat.get(r.category) || []), r]);

  put(main, 
    head('Categories & rules', 'Categories are the lines on your reports. Rules file new transactions automatically when the bank’s description contains certain text.',
      editor ? h('button', { onclick: guard(async () => { const r = await api('POST', '/api/rules/apply'); toast(r.categorized ? `${r.categorized} transactions categorized.` : 'No uncategorized transactions matched a rule.'); route(); }) }, 'Run rules on uncategorized') : null,
      editor ? h('button', { class: 'primary', onclick: () => editCategory() }, 'Add a category') : null),
    h('div', { class: 'grid two' },
      h('div', { class: 'panel' }, Object.entries(KIND).map(([kind, label]) => [h('h2', { style: { margin: '6px 0 2px' } }, label),
        kind === 'transfer' ? h('p', { class: 'small muted' }, 'Left out of money in and money out totals: moving money between your own accounts, card payments, owner draws.') : null,
        h('table', { style: { marginBottom: '18px' } }, h('tbody', {}, state.categories.filter((c) => c.kind === kind).map(catRow)))])),
      h('div', { class: 'panel' }, h('h2', {}, 'Rules'), h('p', {}, `${state.rules.length} rules. The longest matching text wins.`),
        editor ? h('form', { class: 'form', style: { marginBottom: '18px' }, onsubmit: guard(async (e) => {
          e.preventDefault();
          const r = await api('POST', '/api/rules', Object.fromEntries(new FormData(e.target)));
          toast(`Rule saved.${r.categorized ? ` ${r.categorized} transactions categorized.` : ''}`); route();
        }) },
          field('When the description contains', h('input', { name: 'pattern', required: true, minLength: 3, maxLength: 80, placeholder: 'pacific blue cross' })),
          h('div', { class: 'row' },
            field('On', h('select', { name: 'direction' }, h('option', { value: 'any' }, 'Deposits and payments'), h('option', { value: 'in' }, 'Deposits only'), h('option', { value: 'out' }, 'Payments only'))),
            field('File it under', h('select', { name: 'category_id', required: true }, categoryOptions(null, { blank: 'Choose a category' })))),
          h('div', {}, h('button', { class: 'primary', type: 'submit' }, 'Add rule'))) : null,
        [...byCat.entries()].map(([cat, rules]) => h('details', {}, h('summary', {}, h('b', {}, cat), h('span', { class: 'muted small' }, ` · ${rules.length}`)),
          h('table', {}, h('tbody', {}, rules.map((r) => h('tr', {}, h('td', {}, `“${r.pattern}”`, h('span', { class: 'sub' }, `on ${DIR[r.direction]}`)),
            h('td', { style: { textAlign: 'right' } }, editor ? h('button', { class: 'link', onclick: guard(async () => { await api('DELETE', `/api/rules/${r.id}`); toast('Rule removed.'); route(); }) }, 'Remove') : null))))))))));
};

function editCategory(c) {
  openDialog({
    title: c ? 'Edit category' : 'Add a category',
    body: h('div', { class: 'form' },
      field('Name', h('input', { name: 'name', required: true, maxLength: 60, value: c?.name || '' })),
      field('Counts as', h('select', { name: 'kind' }, [['income', 'Money in'], ['expense', 'Money out'], ['transfer', 'Not income or expense (transfers, owner draws)']].map(([v, l]) => h('option', { value: v, selected: c?.kind === v }, l)))),
      c ? h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'archived', checked: Boolean(c.archived) }), h('span', {}, 'Archive: keep on past transactions but stop offering it')) : null),
    submit: c ? 'Save changes' : 'Add category',
    onSubmit: async (fd) => {
      const body = Object.fromEntries(fd);
      if (c) body.archived = fd.has('archived');
      await api(c ? 'PATCH' : 'POST', c ? `/api/categories/${c.id}` : '/api/categories', body);
      toast(c ? 'Changes saved.' : 'Category added.'); route();
    },
  });
}

// ---------- Reports ----------
let reportPeriod = 'Last month', reportRange = null;
views.reports = async () => {
  const all = periods();
  const [from, to] = reportRange || all[reportPeriod];
  const r = await api('GET', `/api/report?from=${from}&to=${to}`);
  const cur = r.current, prev = r.previous;
  const pct = (now, before) => (before ? Math.round(((now - before) / before) * 100) : null);
  const change = (now, before, goodWhenUp = true) => {
    const p = pct(now, before);
    if (p === null) return h('span', { class: 'delta' }, before === 0 && now ? 'new' : '');
    return h('span', { class: 'delta', style: { color: p === 0 ? '' : (p > 0) === goodWhenUp ? 'var(--in)' : 'var(--out)' } }, `${p > 0 ? '+' : ''}${p}%`);
  };
  const phrase = (now, before) => { if (!r.comparable) return ''; const p = pct(now, before); return p === null ? '' : p === 0 ? ', level with the period before' : `, ${p > 0 ? 'up' : 'down'} ${Math.abs(p)}% on the period before`; };
  const label = `${fmtDate(from)} to ${fmtDate(to)}`;
  const named = (list) => list.find((c) => c.id !== null);
  const top = (list) => named(list) ? `${named(list).name} (${money(named(list).total)}, ${Math.round((named(list).total / list.reduce((a, b) => a + b.total, 0)) * 100)}%)` : '';
  const prevTotal = (list, row) => list.find((p) => p.id === row.id)?.total || 0;
  const lines = (rows, prevRows, total, cls, goodWhenUp) => h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Category'), h('th', {}, 'Share'), h('th', { class: 'amount' }, 'This period'), r.comparable ? [h('th', { class: 'amount' }, 'Period before'), h('th', { class: 'amount' }, 'Change')] : null)),
    h('tbody', {},
      rows.map((c) => h('tr', {}, h('td', {}, c.name), h('td', {}, h('span', { class: `share ${cls}`, style: { width: `${Math.max(2, (c.total / total) * 90)}px` } }), h('span', { class: 'delta' }, ` ${Math.round((c.total / total) * 100)}%`)),
        h('td', { class: 'amount' }, money(c.total)), r.comparable ? [h('td', { class: 'amount muted' }, money(prevTotal(prevRows, c))), h('td', { class: 'amount' }, change(c.total, prevTotal(prevRows, c), goodWhenUp))] : null)),
      h('tr', { class: 'sum' }, h('td', { colSpan: 2 }, 'Total'), h('td', { class: 'amount' }, money(total)), r.comparable ? [h('td', { class: 'amount' }, money(prevRows.reduce((a, b) => a + b.total, 0))), h('td', { class: 'amount' }, change(total, prevRows.reduce((a, b) => a + b.total, 0), goodWhenUp))] : null)));

  const custom = h('form', { class: 'actions noprint', onsubmit: (e) => { e.preventDefault(); const f = new FormData(e.target); reportRange = [f.get('from'), f.get('to')]; reportPeriod = ''; route(); } },
    h('input', { type: 'date', name: 'from', value: from, required: true, 'aria-label': 'From', style: { width: 'auto' } }), h('span', { class: 'muted' }, 'to'),
    h('input', { type: 'date', name: 'to', value: to, required: true, 'aria-label': 'To', style: { width: 'auto' } }), h('button', { type: 'submit' }, 'Use these dates'));

  const sheet = cur.count === 0
    ? h('div', { class: 'panel empty' }, h('h2', {}, 'No transactions in this period'), h('p', {}, 'Pick another period, or import this period’s bank file in Accounts & banks.'))
    : h('article', { class: 'sheet' },
      h('header', {}, h('h1', {}, r.business), h('p', {}, `Financial report for stakeholders · ${label}`), h('p', { class: 'small' }, `Prepared ${fmtDate(r.generated_on)} from bank transactions${r.period_complete ? '' : ' · period still in progress'}`)),
      h('section', {}, h('h2', {}, 'Summary'),
        h('p', { class: 'lead' }, `The clinic brought in ${money(cur.money_in)}${phrase(cur.money_in, prev.money_in)}, and paid out ${money(cur.money_out)}${phrase(cur.money_out, prev.money_out)}. `,
          cur.net >= 0 ? `That left ${money(cur.net)} after expenses, a margin of ${cur.money_in ? Math.round((cur.net / cur.money_in) * 100) : 0}%.` : `Spending exceeded income by ${money(-cur.net)}.`),
        h('p', { class: 'lead' }, `Cash in the bank went from ${money(r.opening_balance_cents)} to ${money(r.closing_balance_cents)}. `,
          named(cur.income) ? `The largest source of income was ${top(cur.income)}` : '', named(cur.expenses) ? `${named(cur.income) ? '; the' : 'The'} largest cost was ${top(cur.expenses)}.` : named(cur.income) ? '.' : '')),
      h('section', {}, h('h2', {}, 'Cash position'),
        h('table', {}, h('tbody', {},
          h('tr', {}, h('td', {}, `Bank balance at start (${fmtDate(from)})`), h('td', { class: 'amount' }, money(r.opening_balance_cents))),
          h('tr', {}, h('td', {}, 'Money in'), h('td', { class: 'amount in' }, `+${money(cur.money_in)}`)),
          h('tr', {}, h('td', {}, 'Money out'), h('td', { class: 'amount out' }, `−${money(cur.money_out)}`)),
          h('tr', {}, h('td', {}, 'Owner draws and transfers (net)'), h('td', { class: 'amount' }, signed(cur.transfers_net))),
          r.closing_balance_cents - r.opening_balance_cents - cur.net - cur.transfers_net !== 0 ? h('tr', {}, h('td', {}, 'Balance adjustments and pending items'), h('td', { class: 'amount' }, signed(r.closing_balance_cents - r.opening_balance_cents - cur.net - cur.transfers_net))) : null,
          h('tr', { class: 'sum' }, h('td', {}, `Bank balance at end (${fmtDate(r.period_complete ? to : r.generated_on)})`), h('td', { class: 'amount' }, money(r.closing_balance_cents)))))),
      cur.income.length ? h('section', {}, h('h2', {}, 'Money in by source'), lines(cur.income, prev.income, cur.money_in, 'income', true)) : null,
      cur.expenses.length ? h('section', {}, h('h2', {}, 'Money out by category'), lines(cur.expenses, prev.expenses, cur.money_out, '', false)) : null,
      r.monthly.length > 1 ? h('section', {}, h('h2', {}, 'Month by month'), h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Month'), h('th', { class: 'amount' }, 'Money in'), h('th', { class: 'amount' }, 'Money out'), h('th', { class: 'amount' }, 'Net'))),
        h('tbody', {}, r.monthly.map((m) => h('tr', {}, h('td', {}, monthLongFmt.format(new Date(`${m.month}-01T00:00:00Z`))), h('td', { class: 'amount' }, money(m.money_in)), h('td', { class: 'amount' }, money(m.money_out)), h('td', { class: `amount ${m.money_in - m.money_out >= 0 ? 'in' : 'out'}` }, signed(m.money_in - m.money_out))))))) : null,
      r.largest_payments.length ? h('section', {}, h('h2', {}, 'Largest payments'), h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Date'), h('th', {}, 'Paid to'), h('th', {}, 'Category'), h('th', { class: 'amount' }, 'Amount'))),
        h('tbody', {}, r.largest_payments.map((p) => h('tr', {}, h('td', { class: 'num' }, fmtDate(p.date)), h('td', {}, p.description), h('td', {}, p.category), h('td', { class: 'amount' }, money(-p.amount_cents))))))) : null,
      h('section', {}, h('h2', {}, `Accounts as of ${fmtDate(r.generated_on)}`), h('table', {}, h('tbody', {},
        r.accounts.map((a) => h('tr', {}, h('td', {}, a.name, h('span', { class: 'sub' }, [a.institution, TYPE_LABEL[a.type]].filter(Boolean).join(' · '))), h('td', { class: 'amount' }, money(a.balance_cents)))),
        h('tr', { class: 'sum' }, h('td', {}, 'Total'), h('td', { class: 'amount' }, money(r.accounts.reduce((sum, a) => sum + a.balance_cents, 0))))))),
      h('footer', {},
        r.comparable ? h('p', {}, `“Period before” is ${fmtDate(prev.from)} to ${fmtDate(prev.to)}.`) : h('p', {}, `No comparison with an earlier period is shown because records begin on ${fmtDate(r.records_begin)}.`),
        r.uncategorized.n ? h('p', {}, `${r.uncategorized.n} transaction${r.uncategorized.n === 1 ? '' : 's'} totalling ${money(r.uncategorized.total)} in this period had no category when this report was prepared and appear as “Uncategorized”.`) : null,
        h('p', {}, 'Figures are cash amounts as they cleared the bank, including any GST collected or paid. Transfers between the clinic’s own accounts, card payments and owner draws are not counted as income or expenses. This is a management report, not audited financial statements.')));

  put(main, 
    head('Reports', 'A report for owners, partners, lenders or your accountant. Print it or save it as a PDF.',
      h('a', { class: 'btn', href: `/api/export.csv?from=${from}&to=${to}` }, 'Download the transactions'),
      h('button', { class: 'primary', onclick: () => window.print() }, 'Print or save as PDF')),
    h('div', { class: 'actions noprint', style: { marginBottom: '12px' } }, periodPicker(reportPeriod, Object.keys(all), (n) => { reportPeriod = n; reportRange = null; route(); })),
    h('div', { style: { marginBottom: '20px' } }, custom),
    r.uncategorized.n ? h('div', { class: 'notice noprint' }, h('span', {}, `${r.uncategorized.n} transaction${r.uncategorized.n === 1 ? '' : 's'} (${money(r.uncategorized.total)}) in this period ${r.uncategorized.n === 1 ? 'has' : 'have'} no category. Categorize them before sharing this report.`), h('a', { href: `#/transactions?category=none&from=${from}&to=${to}` }, 'Categorize them')) : null,
    sheet);
};

// ---------- Team ----------
views.team = async () => {
  const users = await api('GET', '/api/users');
  const ROLE = { owner: 'Owner: everything, including banks and team', bookkeeper: 'Bookkeeper: import, categorize, add and edit', viewer: 'View only: see everything, change nothing' };
  const roleSelect = (selected, attrs = {}) => h('select', attrs, Object.entries(ROLE).map(([v, l]) => h('option', { value: v, selected: v === selected }, l)));
  put(main, 
    head('Team', 'Give your bookkeeper, staff or accountant their own sign-in.',
      h('button', { class: 'primary', onclick: () => openDialog({
        title: 'Add a person',
        body: h('div', { class: 'form' },
          field('Name', h('input', { name: 'name', required: true, maxLength: 80 })),
          field('Email', h('input', { name: 'email', type: 'email', required: true })),
          field('Role', roleSelect('bookkeeper', { name: 'role' })),
          field('Starting password', h('input', { name: 'password', required: true, minLength: 10, autocomplete: 'new-password' }), 'At least 10 characters. Share it with them privately and ask them to change it after signing in.')),
        submit: 'Add person',
        onSubmit: async (fd) => { await api('POST', '/api/users', Object.fromEntries(fd)); toast('Person added.'); route(); },
      }) }, 'Add a person')),
    h('div', { class: 'panel' }, h('div', { class: 'tablewrap' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Person'), h('th', {}, 'Role'), h('th', {}))),
      h('tbody', {}, users.map((u) => h('tr', {},
        h('td', {}, h('b', {}, u.name), u.disabled ? h('span', { class: 'tag warn', style: { marginLeft: '8px' } }, 'Access removed') : null, h('span', { class: 'sub' }, u.email)),
        h('td', {}, roleSelect(u.role, { 'aria-label': `Role for ${u.name}`, onchange: guard(async (e) => { try { await api('PATCH', `/api/users/${u.id}`, { role: e.target.value }); toast('Role changed.'); } finally { route(); } }) })),
        h('td', {}, h('div', { class: 'actions', style: { justifyContent: 'flex-end' } },
          h('button', { onclick: () => openDialog({
            title: `Set a new password for ${u.name}`,
            body: field('New password', h('input', { name: 'password', required: true, minLength: 10, autocomplete: 'new-password' }), 'They are signed out everywhere and use this next time.'),
            submit: 'Set password',
            onSubmit: async (fd) => { await api('PATCH', `/api/users/${u.id}`, { password: fd.get('password') }); toast('Password set.'); },
          }) }, 'Set password'),
          u.id !== state.user.id ? h('button', { class: u.disabled ? '' : 'danger', onclick: guard(async () => { await api('PATCH', `/api/users/${u.id}`, { disabled: !u.disabled }); toast(u.disabled ? 'Access restored.' : 'Access removed.'); route(); }) }, u.disabled ? 'Restore access' : 'Remove access') : null)))))))));
};

function changePassword() {
  openDialog({
    title: 'Change your password',
    body: h('div', { class: 'form' },
      field('Current password', h('input', { name: 'current', type: 'password', required: true, autocomplete: 'current-password' })),
      field('New password', h('input', { name: 'password', type: 'password', required: true, minLength: 10, autocomplete: 'new-password' }), 'At least 10 characters.')),
    submit: 'Change password',
    onSubmit: async (fd) => { await api('POST', '/api/me/password', Object.fromEntries(fd)); toast('Password changed.'); },
  });
}

// ---------- Start ----------
async function start() {
  if (!state.user) return renderGate();
  renderShell();
  // Returning from a bank's own sign-in page (OAuth): pick the connection back up.
  if (location.pathname === '/bank-return' && location.search.includes('oauth_state_id')) {
    const uri = location.href;
    history.replaceState(null, '', '/#/accounts');
    let saved = null;
    try { saved = JSON.parse(sessionStorage.getItem('revere_link')); } catch { /* ignore */ }
    await route();
    if (saved?.token) connectBank(saved.connectionId, { token: saved.token, uri });
    return;
  }
  await route();
}

(async () => {
  try {
    const s0 = await api('GET', '/api/state');
    Object.assign(state, { user: s0.user, business: s0.business, bank: s0.bank_connection, needsSetup: s0.needs_setup, setupCode: s0.setup_code_required });
    document.title = `${s0.business} · Books`;
    await start();
  } catch (err) {
    put(app, h('p', { class: 'boot' }, `Could not reach the server: ${err.message}`));
  }
})();
