-- Sessions: an account proves itself with a signed message and gets a short token.
CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  account text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_expires_at ON sessions (expires_at);

-- Each proof works once.
CREATE TABLE session_nonces (
  nonce text PRIMARY KEY,
  account text NOT NULL,
  used_at timestamptz NOT NULL DEFAULT now()
);
