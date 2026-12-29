-- Petty cash: a separate fund with its own balance. It never counts in the drawer, sales, bank-ins or bank balance.
-- The fund's row is created the first time somebody records petty cash.
ALTER TABLE cash_accounts DROP CONSTRAINT IF EXISTS cash_accounts_kind_check;
ALTER TABLE cash_accounts ADD CONSTRAINT cash_accounts_kind_check CHECK (kind IN ('cash', 'bank', 'petty'));
CREATE UNIQUE INDEX IF NOT EXISTS cash_accounts_one_petty ON cash_accounts (kind) WHERE kind = 'petty';
