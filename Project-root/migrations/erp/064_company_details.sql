-- The company's own details, which were written into the code: the head of
-- every printed document, the header, the sign-in page, the installed app's
-- name. app/erp/services/company_settings_service.py reads them, and an admin
-- changes them under "Company Details" in the account menu.
--
-- logo_file is a picture under static/ made for one company: the sign-in page
-- and the app icons use it until a logo is uploaded.
ALTER TABLE erp.company_settings
    ADD COLUMN IF NOT EXISTS name VARCHAR(100) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS legal_name VARCHAR(100) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS address VARCHAR(300) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS phone VARCHAR(200) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS email VARCHAR(200) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS gstin VARCHAR(15) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS logo_file VARCHAR(100) NOT NULL DEFAULT '';

-- A database already at work belongs to the company the code was written for,
-- and its bills must not lose their head on the day of the deploy. A new one
-- is empty here and starts without details: it may be anybody's.
INSERT INTO erp.company_settings
    (id, name, legal_name, address, phone, email, gstin, logo_file)
SELECT 1,
       'Maharaja Bikes',
       'Maharaja Trading Co.',
       '6-B, SHIV SHAKTI ESTATE, VERKA CHOWK, DEHLON ROAD, BHAGWANPURA, 141114 LUDHIANA',
       '86996-42398, 91546-94000, 94170-42398',
       'maharaja.bikes@gmail.com',
       '03AFIPS4089J1Z1',
       'img/logo.webp'
WHERE EXISTS (SELECT 1 FROM erp.items)
   OR EXISTS (SELECT 1 FROM erp.po_headers)
   OR EXISTS (SELECT 1 FROM erp.production)
ON CONFLICT (id) DO UPDATE SET
    name = EXCLUDED.name,
    legal_name = EXCLUDED.legal_name,
    address = EXCLUDED.address,
    phone = EXCLUDED.phone,
    email = EXCLUDED.email,
    gstin = EXCLUDED.gstin,
    logo_file = EXCLUDED.logo_file;
