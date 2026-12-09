-- 1. Credit Cards Table
CREATE TABLE IF NOT EXISTS credit_cards (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL,
  issuer TEXT NOT NULL,
  name TEXT NOT NULL,
  credit_limit NUMERIC DEFAULT 0,
  current_balance NUMERIC DEFAULT 0,
  payment_due NUMERIC DEFAULT 0,
  due_date DATE,
  last_statement_issue_date DATE,
  closing_day INTEGER DEFAULT 15,
  grace_days INTEGER DEFAULT 25,
  paid BOOLEAN DEFAULT false,
  sort_order INTEGER DEFAULT 0,
  plaid_match TEXT,
  plaid_access_token TEXT,
  plaid_item_id TEXT,
  plaid_account_id TEXT,
  last_plaid_sync TIMESTAMPTZ
);

ALTER TABLE credit_cards ADD COLUMN IF NOT EXISTS last_statement_issue_date DATE;
ALTER TABLE credit_cards ADD COLUMN IF NOT EXISTS plaid_match TEXT;

-- 2. Bills Table
CREATE TABLE IF NOT EXISTS bills (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL,
  category TEXT NOT NULL,
  name TEXT NOT NULL,
  frequency TEXT DEFAULT 'Monthly',
  amount NUMERIC DEFAULT 0,
  paid BOOLEAN DEFAULT false,
  due_date DATE,
  source TEXT,
  sort_order INTEGER DEFAULT 0,
  plaid_match TEXT
);

ALTER TABLE bills ADD COLUMN IF NOT EXISTS plaid_match TEXT;

-- 3. Banking Accounts Table
CREATE TABLE IF NOT EXISTS banking (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL,
  bank TEXT NOT NULL,
  name TEXT NOT NULL,
  account TEXT,
  balance NUMERIC DEFAULT 0,
  sort_order INTEGER DEFAULT 0,
  plaid_access_token TEXT,
  plaid_item_id TEXT,
  plaid_account_id TEXT,
  last_plaid_sync TIMESTAMPTZ
);

-- 4. Investments Table
CREATE TABLE IF NOT EXISTS investments (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL,
  type TEXT NOT NULL,
  brokerage TEXT NOT NULL,
  account TEXT,
  balance NUMERIC DEFAULT 0,
  interest_accrued NUMERIC DEFAULT 0,
  sort_order INTEGER DEFAULT 0,
  plaid_access_token TEXT,
  plaid_item_id TEXT,
  plaid_account_id TEXT,
  last_plaid_sync TIMESTAMPTZ
);

-- 5. Income Streams Table
CREATE TABLE IF NOT EXISTS income (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL,
  name TEXT NOT NULL,
  amount NUMERIC DEFAULT 0,
  sort_order INTEGER DEFAULT 0
);

-- 6. Dashboard Metadata Table
CREATE TABLE IF NOT EXISTS dashboard_metadata (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT,
  updated_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now()) NOT NULL,
  UNIQUE(user_id, key)
);

CREATE INDEX IF NOT EXISTS idx_dashboard_metadata_user_id ON dashboard_metadata(user_id);

-- 7. Monthly Payment Records Ledger
CREATE TABLE IF NOT EXISTS payment_records (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now()) NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now()) NOT NULL,
  item_type TEXT NOT NULL CHECK (item_type IN ('card', 'bill')),
  item_id UUID NOT NULL,
  billing_month TEXT NOT NULL, -- 'YYYY-MM'
  for_due_date DATE,
  amount_paid NUMERIC DEFAULT 0,
  paid_date DATE,
  pending BOOLEAN DEFAULT false,
  source TEXT DEFAULT 'manual' CHECK (source IN ('bank_tx', 'bofa_tx', 'plaid_liability', 'manual')),
  plaid_transaction_id TEXT,
  plaid_pending_transaction_id TEXT,
  notes TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_records_item_month
  ON payment_records (item_type, item_id, billing_month);

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_records_plaid_tx_id
  ON payment_records (plaid_transaction_id)
  WHERE plaid_transaction_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payment_records_billing_month
  ON payment_records (billing_month);

CREATE INDEX IF NOT EXISTS idx_payment_records_item_lookup
  ON payment_records (item_type, item_id, for_due_date);

-- Enable Row-Level Security (RLS)
ALTER TABLE credit_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE bills ENABLE ROW LEVEL SECURITY;
ALTER TABLE banking ENABLE ROW LEVEL SECURITY;
ALTER TABLE investments ENABLE ROW LEVEL SECURITY;
ALTER TABLE income ENABLE ROW LEVEL SECURITY;
ALTER TABLE dashboard_metadata ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_records ENABLE ROW LEVEL SECURITY;

-- Idempotent RLS Policies for Authenticated Users
DROP POLICY IF EXISTS "Authenticated full access to credit_cards" ON credit_cards;
CREATE POLICY "Authenticated full access to credit_cards"
  ON credit_cards FOR ALL TO authenticated
  USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Authenticated full access to bills" ON bills;
CREATE POLICY "Authenticated full access to bills"
  ON bills FOR ALL TO authenticated
  USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Authenticated full access to banking" ON banking;
CREATE POLICY "Authenticated full access to banking"
  ON banking FOR ALL TO authenticated
  USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Authenticated full access to investments" ON investments;
CREATE POLICY "Authenticated full access to investments"
  ON investments FOR ALL TO authenticated
  USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Authenticated full access to income" ON income;
CREATE POLICY "Authenticated full access to income"
  ON income FOR ALL TO authenticated
  USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Users can view own metadata" ON dashboard_metadata;
CREATE POLICY "Users can view own metadata"
  ON dashboard_metadata FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "Users can update own metadata" ON dashboard_metadata;
CREATE POLICY "Users can update own metadata"
  ON dashboard_metadata FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "Users can insert own metadata" ON dashboard_metadata;
CREATE POLICY "Users can insert own metadata"
  ON dashboard_metadata FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "Authenticated full access to payment_records" ON payment_records;
CREATE POLICY "Authenticated full access to payment_records"
  ON payment_records FOR ALL TO authenticated
  USING (true) WITH CHECK (true);
