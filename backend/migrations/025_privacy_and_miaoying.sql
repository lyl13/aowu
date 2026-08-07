-- 上线基线 V1.0：停止采集身份证、补齐妙应映射/同步状态及导入审计。

SELECT set_config('app.org_id', 'ROOT', true);

CREATE TABLE IF NOT EXISTS privacy_cleanup_logs (
  id bigserial PRIMARY KEY,
  cleanup_type text NOT NULL,
  affected_rows integer NOT NULL DEFAULT 0,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE cleared integer;
BEGIN
  UPDATE patients SET id_card='' WHERE id_card<>'';
  GET DIAGNOSTICS cleared = ROW_COUNT;
  INSERT INTO privacy_cleanup_logs(cleanup_type, affected_rows, detail)
  VALUES ('clear_patient_id_card', cleared, '{"reason":"V1.0停止采集身份证"}'::jsonb);
END $$;

ALTER TABLE prescription_items ADD COLUMN IF NOT EXISTS special_requirement text NOT NULL DEFAULT '';
ALTER TABLE prescription_items ADD COLUMN IF NOT EXISTS external_code_snapshot text NOT NULL DEFAULT '';
ALTER TABLE prescription_items DROP CONSTRAINT IF EXISTS prescription_items_special_requirement_check;
ALTER TABLE prescription_items ADD CONSTRAINT prescription_items_special_requirement_check CHECK (special_requirement IN ('','4','5','8','11'));

ALTER TABLE processing_orders ADD COLUMN IF NOT EXISTS submission_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE processing_orders ADD COLUMN IF NOT EXISTS last_submission_at timestamptz;
ALTER TABLE processing_orders ADD COLUMN IF NOT EXISTS miaoying_response_code text;
ALTER TABLE processing_orders ADD COLUMN IF NOT EXISTS miaoying_response_message text;

ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS payment_status text NOT NULL DEFAULT 'unpaid';
ALTER TABLE prescriptions DROP CONSTRAINT IF EXISTS prescriptions_payment_status_check;
ALTER TABLE prescriptions ADD CONSTRAINT prescriptions_payment_status_check CHECK (payment_status IN ('unpaid','paid'));
ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS paid_at timestamptz;
ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS paid_by uuid REFERENCES users(id) ON DELETE RESTRICT;

ALTER TABLE prescriptions DROP CONSTRAINT IF EXISTS prescriptions_processing_type_check;
ALTER TABLE prescriptions ADD CONSTRAINT prescriptions_processing_type_check CHECK (processing_type IN ('none','decoction','concentrate','paste','powder','pill','granule','teabag','capsule','dispense_only','prescription_only'));

ALTER TABLE drugs ADD COLUMN IF NOT EXISTS miaoying_decoction_method text NOT NULL DEFAULT '3';
ALTER TABLE drugs ADD COLUMN IF NOT EXISTS miaoying_special_requirement text NOT NULL DEFAULT '';
ALTER TABLE drugs ADD COLUMN IF NOT EXISTS miaoying_category_code text NOT NULL DEFAULT '';
ALTER TABLE drugs ADD COLUMN IF NOT EXISTS miaoying_category_name text NOT NULL DEFAULT '';
ALTER TABLE drugs ADD COLUMN IF NOT EXISTS catalog_source text NOT NULL DEFAULT 'manual';
ALTER TABLE drugs DROP CONSTRAINT IF EXISTS drugs_catalog_source_check;
ALTER TABLE drugs ADD CONSTRAINT drugs_catalog_source_check CHECK (catalog_source IN ('manual','miaoying'));

CREATE TABLE IF NOT EXISTS organization_drug_availability (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  drug_id uuid NOT NULL REFERENCES drugs(id) ON DELETE CASCADE,
  available boolean NOT NULL DEFAULT true,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id,drug_id)
);
ALTER TABLE organization_drug_availability ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_drug_availability FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS organization_drug_availability_scope ON organization_drug_availability;
CREATE POLICY organization_drug_availability_scope ON organization_drug_availability USING (rls_is_root() OR organization_id=rls_effective_org()) WITH CHECK (rls_is_root() OR organization_id=rls_effective_org());

CREATE TABLE IF NOT EXISTS import_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT,
  import_type text NOT NULL CHECK (import_type IN ('drugs','prices')),
  original_filename text NOT NULL,
  total_rows integer NOT NULL,
  success_rows integer NOT NULL,
  failed_rows integer NOT NULL,
  errors jsonb NOT NULL DEFAULT '[]'::jsonb,
  imported_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE import_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_jobs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS import_jobs_scope ON import_jobs;
CREATE POLICY import_jobs_scope ON import_jobs USING (rls_is_root() OR organization_id=rls_effective_org()) WITH CHECK (rls_is_root() OR organization_id=rls_effective_org());
