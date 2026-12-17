-- Payment requests and their states (SPEC 4.3).
CREATE TABLE requests (
  id text PRIMARY KEY,
  payee text NOT NULL,
  member text NOT NULL,
  amount text NOT NULL,
  signed jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'paying', 'paid', 'cancelled')),
  payer text,
  reserved_until timestamptz,
  quote jsonb,
  -- One payment per request, and one transaction pays one request.
  payment_tx text UNIQUE,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX requests_payee ON requests (payee);

-- A POST sent again with the same Idempotency-Key gets the first answer.
CREATE TABLE idempotency (
  account text NOT NULL,
  key text NOT NULL,
  route text NOT NULL,
  status integer NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account, key)
);
