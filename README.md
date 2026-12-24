# Revere Books

Cash flow for Revere Massage & Wellness Centre: bank balance, money in and out, pay periods,
bills, creditors, fixed costs and a stakeholder report. Runs on Vercel with Supabase (Postgres).

## What is in it

- **Overview**: money in the bank, unpaid and overdue bills, creditors, this pay period, trend.
- **Transactions**: every bank line with a category; rules file new lines automatically.
- **Possible duplicates**: pairs in one account for the same amount within two days that came from different
  sources (or were typed in twice), to keep or delete. Lines from the same bank file are never paired.
- **Pay periods**: net profit for each half-month from what actually cleared the bank (clinic income minus
  practitioner payouts, wages, fixed and other costs, and taxes), plus the plan against fixed costs due.
- **Bills & creditors**, **Fixed costs**: the same lists as the Cash Flow Tracker workbook, editable.
- **Reports**: a stakeholder report for any period. Print it or save it as a PDF.
- **Accounts & imports**: import a bank CSV or a PDF statement downloaded from online banking. PDF lines are
  checked against the statement's own running balance, and an import carries on from the balance the books already show.
- **Team**: separate sign-ins for owner, bookkeeper and view-only people.
- **Activity log** (owners): every change with who made it and what changed, sign-ins, and what the system did
  by itself (app updates, log clean-up). Entries are removed once they are a year old, and the
  log is capped at 50,000 entries so it stays a small part of a free Supabase database.

Not in this version yet: the automatic bank connection (Plaid).

## Deploy on Vercel with Supabase

1. **Supabase**: open your project, click **Connect**, choose **Transaction pooler**, and copy the URI
   (it uses port 6543). Put your database password in place of `[YOUR-PASSWORD]`.
2. **Vercel**: Add New > Project > import this GitHub repository. Leave the build settings as they are.
3. In the Vercel project, open Settings > Environment Variables and add:
   - `DATABASE_URL` = the Supabase URI from step 1
   - `SETUP_CODE` = a phrase you make up
4. Deploy (or Redeploy, if it already deployed before you added the variables).
5. Open the site, create the owner account with your setup code, then use
   **Accounts & imports > Load a data file** to load your tracker data file.

After that, every push to `main` deploys automatically.

The app creates its own tables on first use, in a schema named `revere_books`. That schema is not
exposed through Supabase's public Data API, and row level security is switched on for every table.

## Run it on your own computer

Needs Node.js 20 or newer and a Postgres database (your Supabase one works).

    npm install
    copy .env.example .env      (then fill it in)
    node --env-file=.env index.js

Open http://localhost:3000

## How the numbers work

- Amounts are cash as it cleared the bank, GST included.
- Categories counted as "Owner, loan and transfer money" move the bank balance but are not clinic
  income or costs. Loan payments, owner pay and credit card payments count as money out.
- A category's group drives the pay period figures: "Practitioner payouts" is what counts as paid to practitioners.
- Fixed costs due is the plan from the Fixed costs page, not what actually left the bank.
- Accounts marked "Track separately" (such as a credit card whose payments already show in the bank)
  are left out of the bank totals.

## How it is built

- `public/index.html`: the whole interface in one file. The same file also runs as a page inside
  Claude, where it saves to Claude's storage instead of this server.
- `public/vendor/`: pdf.js (Mozilla, Apache 2.0 licence), used to read PDF statements in the browser.
- `server/app.js`: sign-in, team, and the API that stores the books as JSON records.
- `server/activity.js`: the activity log. Entries are written in the same transaction as the change.
- `server/db.js`: Postgres connection and tables. `server/auth.js`: passwords (scrypt), sessions, sign-in limits.
- `index.js`: entry point Vercel loads; run directly it also serves the page locally.

Do not commit business data. Data files and spreadsheets are listed in `.gitignore`.
