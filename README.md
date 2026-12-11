# 📊 Financial Telemetry Dashboard — Turnkey Personal Finance & Plaid Platform

A turnkey, full-stack personal finance and liquidity telemetry platform built with **React 18**, **TypeScript**, **Tailwind CSS**, **Supabase (PostgreSQL + RLS)**, and the **Plaid API**.

Designed to give individuals a self-hosted, institutional-grade command center for real-time account balances, credit card liabilities, checking-to-bill payment matching, monthly cycle history, and interactive daily cash-flow projections.

---

## ✨ Key Architectural Features

### 1. Real-Time Plaid Linking, Liabilities & Connections Manager (`src/components/PlaidLink.tsx`, `api/plaid/`)
- **One-Click Institution Linking & Update Mode**: Serverless Plaid Link token creation (`/api/plaid/create-link-token`, `/api/plaid/exchange-public-token`) for checking, savings, credit card, and brokerage accounts, plus **Update Mode** (`Reauth` / `Grant Consent`) to re-authenticate or add `liabilities` consent without consuming a new connection slot.
- **Automated Balance & Liabilities Sync**: Bulk refresh across Banking (**Available** or **Current/Settled** balance mode), Credit Cards, and Investments (`/api/plaid/get-balances`), including **Plaid Liabilities** sync for statement balances, minimum payments, and due dates.
- **Per-Card Payment Due Sync Mode**: Configure each credit card in Admin to sync **Statement Balance (Plaid)**, **Minimum Payment Due (Plaid)**, or **Manual Override (Keep Custom Amount)** while still syncing current balance and due date.
- **Manage Connections, Item Removal & Dual Account Routing**: Inspect active Items, remap accounts, revoke/disconnect Items via `/api/plaid/remove-item`, and optionally route new connections to a second Plaid credential pair (`PLAID_CLIENT_ID_2` / `PLAID_SECRET_2`) with failback snapshots (`api/plaid/_client.js`).

### 2. Checking Transaction Matching & Daily Scheduled Auto-Sync (`api/plaid/sync-bills.js`)
- **Bank-Agnostic Checking Sync**: Matches outflow transactions from your primary Plaid-linked checking account against unpaid checking bills and credit cards using learned or custom `plaid_match` keywords, closest-amount disambiguation, and pending-to-posted transaction upgrading.
- **Interactive Sync & Recent Activity Modal**: Inspect auto-matched items, teach match keywords for unmatched outflows, ignore non-bill transactions, or browse **All Recent Transactions** from the cached snapshot.
- **Daily Scheduled Auto-Sync**: Configurable daily auto-sync (default **07:00 ET**) via Vercel Cron (`vercel.json` → `/api/plaid/sync-bills`) and client-side check while the Dashboard or Admin panel is open.

### 3. Interactive Daily Cash-Flow Projections (`src/pages/Dashboard.tsx`)
- **Daily Projected Balance Chart**: Interactive monotone-cubic SVG projection chart inside the **Expected Balance Breakdown** modal with multi-horizon cards (**Before Friday**, **Before Next Friday**, **Before Friday After Next**), extended **30D**, **2M**, and **Next Month** range toggles, and a **Checking Only** / **Include CC Bills** source filter.
- **Paycheck & Benefit Modeling**: Supports standard employer pay frequencies (**Weekly**, **Bi-weekly**, **Semi-monthly 1st & 15th**, **Semi-monthly 15th & Last Day**, **Semi-monthly Custom**, **Monthly**, or **None**) with optional weekend-to-Friday adjustment, plus optional SSA **Social Security** benefit schedules (**2nd/3rd/4th Wednesday** by birth date, **3rd of Month** pre-May 1997 / SS+SSI, **1st of Month** SSI, or **None** by default), configurable in `/admin` or `.env`. Also includes trailing-average / current-balance credit card estimates.
- **Accounting-Grade Formatting**: Negative balances render in standard accounting notation `($123.45)` alongside color-coded recency telemetry indicators (*Emerald / Amber / Rose*).

### 4. Drag-and-Drop Admin Control Center & Monthly Payment History (`src/pages/Admin.tsx`, `src/lib/paymentCycles.ts`)
- **Full CRUD & Drag-and-Drop Ordering**: Built with `@dnd-kit` to reorder and edit Credit Cards, Bills, Banking Accounts, Investments, and Income Streams in real time, with 2-decimal blur formatting.
- **Persistent Monthly Payment Ledger (`payment_records`)**: Decouples monthly payment history (`YYYY-MM`) from rolling statement cycles (`Paid (Mon)` / `Paid` / `Next Month` / `Due` pills) and provides a filterable **History** modal in Admin.
- **Automated Monthly Date Rollover**: One-click **Sync Card Dates** and **Sync Bill Dates** roll due dates forward to the current month (preserving Plaid cards that already rolled to next month) while clamping short-month edge cases (e.g., `31st` → `Feb 28th`).

### 5. Security, Privacy & Local API Dev Middleware
- **Supabase JWT Authentication & Separate Admin Session**: Email/password authentication (`src/lib/supabase.ts`) with a dedicated `admin-auth-token` storage key for Admin.
- **OWASP 15-Minute Idle Timeout (`src/hooks/useIdleTimeout.ts`)**: Automatically terminates unattended sessions across all routes.
- **PostgreSQL Row-Level Security (`schema.sql`)**: Database-level RLS policies across all financial tables, `dashboard_metadata`, and `payment_records`.
- **Local `/api/*` Vite Dev Plugin (`vite.config.ts`)**: Executes Vercel serverless functions directly during `npm run dev` without requiring `vercel dev`.

---

## 🛠️ Tech Stack

- **Frontend**: React 18, TypeScript, Tailwind CSS, `@dnd-kit`, Lucide Icons
- **Backend & Database**: Supabase (PostgreSQL, Auth, RLS) + Vercel Serverless Functions & Cron (`api/plaid/`, `vercel.json`)
- **Financial Data API**: Plaid (`plaid`, `react-plaid-link`)
- **Build Tooling**: Vite 8

---

## 🚀 Turnkey Setup

1. **Clone & Install**
   ```bash
   git clone https://github.com/dmrusoff/Financial-Telemetry-Dashboard.git
   cd Financial-Telemetry-Dashboard
   npm install
   ```
2. **Initialize Supabase Schema**
   Run [`schema.sql`](./schema.sql) in your Supabase SQL Editor.
3. **Configure Environment Variables**
   ```bash
   cp .env.example .env
   ```
   Fill in your Supabase and Plaid values:
   - `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_USER_NAME`
   - `VITE_PAYCHECK_FREQUENCY`, `VITE_PAYCHECK_REFERENCE_DATE`, `VITE_SOCIAL_SECURITY_SCHEDULE` *(optional paycheck & Social Security defaults; also configurable in `/admin`)*
   - `PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV`
   - `PLAID_CLIENT_ID_2`, `PLAID_SECRET_2`, `PLAID_REDIRECT_URI` *(optional dual-account routing & OAuth redirect)*
   - `SUPABASE_SERVICE_ROLE_KEY` *(required for server-side Vercel Cron `/api/plaid/sync-bills`)*
4. **Launch Development Server**
   ```bash
   npm run dev
   ```
5. **Production Build**
   ```bash
   npm run build
   ```
