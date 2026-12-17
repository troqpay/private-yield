-- One payment at a time per relayer: a payer holds a relayer for a few minutes,
-- so two payers never build on the same sequence number.
CREATE TABLE relay_leases (
  relayer text PRIMARY KEY,
  account text NOT NULL,
  until timestamptz NOT NULL
);
CREATE INDEX relay_leases_account ON relay_leases (account);
