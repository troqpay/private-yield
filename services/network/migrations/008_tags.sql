-- Umbu tags and the requests sent to them. A tag is the name an account picks
-- so a payee can send it a request; one tag per account, one account per tag.
CREATE TABLE tags (
  tag text PRIMARY KEY,
  account text NOT NULL UNIQUE REFERENCES accounts (account),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- The account a payee sent the request to. The request stays payable from its
-- link; this only puts it in that account's list, until it declines it.
ALTER TABLE requests ADD COLUMN sent_to text;
ALTER TABLE requests ADD COLUMN sent_at timestamptz;
ALTER TABLE requests ADD COLUMN declined_at timestamptz;
CREATE INDEX requests_sent_to ON requests (sent_to, sent_at) WHERE sent_to IS NOT NULL;

-- Payees an account takes no more requests from.
CREATE TABLE blocked_payees (
  account text NOT NULL,
  payee text NOT NULL,
  blocked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account, payee)
);
