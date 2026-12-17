-- The private transfers the relayer signed, and for whom. A payer can only
-- report a transfer the network relayed for it, so nobody settles a request
-- with someone else's payment; and it bounds what one account can spend of the
-- relayers' fees.
CREATE TABLE relayed (
  transaction text PRIMARY KEY,
  account text NOT NULL,
  relayed_at timestamptz NOT NULL
);
CREATE INDEX relayed_account ON relayed (account, relayed_at);
