ALTER TABLE organization_drug_prices
  ADD COLUMN IF NOT EXISTS settlement_price numeric(12,4) CHECK (settlement_price IS NULL OR settlement_price >= 0);

ALTER TABLE organization_drug_prices
  ALTER COLUMN patient_unit_price DROP NOT NULL;

UPDATE organization_drug_prices odp
SET settlement_price = d.settlement_price
FROM drugs d
WHERE odp.drug_id = d.id AND odp.settlement_price IS NULL;
