-- Accounts admitted to the pool's allowlist. One account, one entry: the
-- service computes the leaf from the keys the account registered.
CREATE TABLE accounts (
  account text PRIMARY KEY,
  note_key text NOT NULL UNIQUE,
  leaf text NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('admitting', 'admitted')),
  admitted_tx text,
  created_at timestamptz NOT NULL DEFAULT now(),
  admitted_at timestamptz,
  blocked_at timestamptz
);
