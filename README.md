# Revere Books

Money in, money out and bank balances for Revere Massage & Wellness Centre.

- **Overview**: what is in the bank, money in and out for the period, 12-month trend, where money went.
- **Transactions**: every bank line, searchable, each with a category. Download as CSV.
- **Automatic categories**: about 200 starting rules for a clinic (insurers, ICBC, card deposits, rent, payroll, utilities, software, taxes...). Change a category and choose "Always for ..." to teach it a new rule.
- **Reports**: a stakeholder report for any month, quarter, year or custom dates. Print it or save it as a PDF.
- **Bank feeds**: import the CSV file from RBC, TD, Scotiabank, BMO, CIBC (or any bank), or connect the bank through Plaid for automatic transactions and balances.
- **Team**: separate sign-ins for owner, bookkeeper and view-only people.

## Try it on this computer

1. Install Node.js 22 or newer (LTS) from https://nodejs.org
2. Double-click **Start Revere Books.bat** (or run `npm install` then `npm start` in this folder).
3. Open http://localhost:3000 and create the owner account.
4. Accounts & banks -> Add an account -> Import bank file.

Data is stored in the `data` folder (`revere.db`). Back that folder up; it is the books.

## Put it online

The app is one Node.js process plus a database file, so it runs on any host that offers a
Node or Docker service **with a persistent disk** (Render, Railway, Fly.io, a small VPS...).

1. Create the service from this folder (a `Dockerfile` is included). Start command without Docker: `npm start`.
2. Attach a persistent disk and set `DATA_DIR` to its path (the Dockerfile uses `/data`).
3. Set the settings from `.env.example` as environment variables: at least `NODE_ENV=production`,
   `SETUP_CODE` and `ENCRYPTION_KEY`.
4. Point a name such as `books.reverewellness.ca` at it, with HTTPS on (hosts do this for you).
5. Open the site and create the owner account using your `SETUP_CODE`. Add everyone else under Team.

Keep `ENCRYPTION_KEY` safe and unchanged: without it, stored bank connections cannot be read and banks must be reconnected.

## Turn on the automatic bank feed (Plaid)

1. Create an account at https://dashboard.plaid.com and get your keys. The Sandbox keys work
   immediately with test banks. For real banks apply for the free Trial plan (or Production access).
2. Set `PLAID_CLIENT_ID`, `PLAID_SECRET` and `PLAID_ENV` (`sandbox` or `production`).
3. For real banks, also set `PLAID_REDIRECT_URI=https://your-address/bank-return` and add the same
   address under Allowed redirect URIs in the Plaid dashboard. This needs the app to be online with HTTPS.
4. Restart. In Accounts & banks, choose **Connect a bank**.

New transactions are pulled every 6 hours and whenever someone presses **Sync now**.
Feed each account one way only: bank connection *or* file import.

## How the numbers work

- Amounts are cash as it cleared the bank, GST included.
- Categories marked "Not income or expense" (transfers between your accounts, card payments, owner
  draws) are left out of money in / money out, but still move the bank balance.
- A file-fed account's balance is the balance you stated (or the bank file's running balance) plus
  later transactions. Correct it any time with Edit -> "Balance right now".
- A connected account shows the balance the bank reports.

## Security notes

- Passwords are stored hashed (scrypt); bank access tokens are encrypted (AES-256-GCM).
  The app never sees or stores your online-banking password; Plaid handles the bank sign-in.
- Sign-in attempts are rate limited; sessions last 14 days.
- Online, always use HTTPS and set `NODE_ENV=production`.

## For developers

`server/` Express 5 + built-in `node:sqlite`; `public/` plain HTML/CSS/JS, no build step.
`npm test` runs the bank-file parser tests. Plaid uses the SDK's `plaid/legacy` client.

## Claude test page

`claude-test-page/index.html` is the single-file test version published as a Claude page.
It has the cash flow tracker tabs (pay periods, bills, creditors, fixed costs) and stores
its data in Claude, so it only runs there. It contains no business data.
