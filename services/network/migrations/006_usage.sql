-- Usage metering and the revenue split (SPEC 5.3).
-- The member whose app opened an account, and the one whose app paid a request.
ALTER TABLE accounts ADD COLUMN member text;
ALTER TABLE requests ADD COLUMN payer_member text;

-- One event per confirmed payment, written with the auditor's verdict: the
-- request is the key, so a payment is never metered twice.
CREATE TABLE usage_events (
  request_id text PRIMARY KEY REFERENCES requests (id),
  transaction text NOT NULL UNIQUE,
  payee_member text NOT NULL,
  payer_member text,
  amount text NOT NULL,
  shares text NOT NULL,
  pool_fee text NOT NULL,
  rules text NOT NULL,
  confirmed_at timestamptz NOT NULL DEFAULT now()
);

-- Each member's protected balance after every pool transaction, as the view
-- key shows it, from the ledger's close on; accounts no member opened count
-- under 'unattributed'.
CREATE TABLE member_balances (
  ledger integer NOT NULL,
  closed_at timestamptz NOT NULL,
  member text NOT NULL,
  shares numeric NOT NULL,
  PRIMARY KEY (ledger, member)
);
