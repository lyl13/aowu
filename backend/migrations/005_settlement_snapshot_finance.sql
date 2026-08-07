ALTER TABLE prescription_items
  ADD COLUMN IF NOT EXISTS settlement_unit_price numeric(12,4) CHECK (settlement_unit_price IS NULL OR settlement_unit_price >= 0);

UPDATE prescription_items
SET settlement_unit_price = patient_unit_price
WHERE settlement_unit_price IS NULL;

