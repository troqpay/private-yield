-- What the auditor decided about each reported payment. A note settles one
-- request only: the payee's note is kept with a unique commitment.
CREATE TABLE audits (
  request_id text NOT NULL REFERENCES requests (id),
  transaction text NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('paid', 'refused')),
  reason text,
  commitment text UNIQUE,
  audited_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (request_id, transaction)
);
