-- My Companies: the other installations whose super admin is this one's
-- (app/auth/companies.py). Empty everywhere but in the provider's own.
CREATE TABLE IF NOT EXISTS erp.companies (
    company_id SERIAL PRIMARY KEY,
    name       VARCHAR(100) NOT NULL,
    address    VARCHAR(200) NOT NULL UNIQUE,
    added_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
