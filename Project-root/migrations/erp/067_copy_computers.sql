-- The company's own computers that keep copies of its data (app/erp/copies.py).
-- Only hashes of the set-up code and the key are here.
CREATE TABLE IF NOT EXISTS erp.copy_computers (
    computer_id  SERIAL PRIMARY KEY,
    name         VARCHAR(100) NOT NULL,
    code_secret  CHAR(64) UNIQUE,
    code_until   TIMESTAMPTZ,
    key_secret   CHAR(64) UNIQUE,
    added_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    set_up_at    TIMESTAMPTZ,
    last_copy_at TIMESTAMPTZ,
    last_copy    VARCHAR(40)
);
