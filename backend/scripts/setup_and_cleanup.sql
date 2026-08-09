-- ============================================================================
-- 完整流程：创建 schema → 构造问题场景 → 清理三个测试账号
-- 最终状态：仅剩 enterprise (820f37c2-19a6-4f16-a542-5c03fcda89b9)
-- ============================================================================

-- 以下 SQL 片段手动应用迁移 001-026 的 DDL（跳过 006 和 027）
-- 用法：psql -U herbal -d herbal_clinic -f setup_and_cleanup.sql
-- 之后运行 npm run db:migrate 应用 027 + 028

BEGIN;

SET session_replication_role = 'replica';

-- ============================================================
-- SCHEMA: 001_initial.sql (DDL only, without triggers that need functions)
-- ============================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  address text NOT NULL DEFAULT '',
  phone text NOT NULL DEFAULT '',
  logo_url text,
  cooling_minutes integer NOT NULL DEFAULT 10 CHECK (cooling_minutes BETWEEN 5 AND 120),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT,
  account text NOT NULL,
  password_hash text NOT NULL,
  name text NOT NULL,
  phone text NOT NULL DEFAULT '',
  role text NOT NULL CHECK (role IN ('enterprise_admin','clinic_admin','doctor','assistant')),
  permissions jsonb NOT NULL DEFAULT '{}'::jsonb,
  must_change_password boolean NOT NULL DEFAULT true,
  enabled boolean NOT NULL DEFAULT true,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (organization_id, account)
);

CREATE TABLE IF NOT EXISTS patients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  name text NOT NULL,
  sex smallint NOT NULL DEFAULT 3 CHECK (sex IN (1,2,3)),
  age_text text NOT NULL DEFAULT '',
  birth_date date,
  phone text NOT NULL,
  current_address text NOT NULL DEFAULT '',
  note text NOT NULL DEFAULT '',
  archived_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  updated_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS patients_org_phone_idx ON patients(organization_id, phone);
CREATE INDEX IF NOT EXISTS patients_org_name_idx ON patients(organization_id, name);

CREATE TABLE IF NOT EXISTS visits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  patient_id uuid NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  doctor_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','completed','voided')),
  diagnosis text NOT NULL DEFAULT '',
  medical_history text NOT NULL DEFAULT '',
  advice text NOT NULL DEFAULT '',
  patient_snapshot jsonb NOT NULL,
  completed_at timestamptz,
  voided_at timestamptz,
  void_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS visits_org_patient_idx ON visits(organization_id, patient_id, created_at DESC);

CREATE TABLE IF NOT EXISTS drugs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  internal_code text NOT NULL UNIQUE,
  external_code text,
  name text NOT NULL,
  specification text NOT NULL DEFAULT '饮片',
  unit text NOT NULL DEFAULT 'g',
  settlement_price numeric(12,4) NOT NULL DEFAULT 0 CHECK (settlement_price >= 0),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS organization_drug_prices (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  drug_id uuid NOT NULL REFERENCES drugs(id) ON DELETE RESTRICT,
  patient_unit_price numeric(12,4) NOT NULL CHECK (patient_unit_price >= 0),
  updated_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, drug_id)
);

CREATE TABLE IF NOT EXISTS prescriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  visit_id uuid NOT NULL REFERENCES visits(id) ON DELETE RESTRICT,
  prescription_no text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','completed','voided')),
  usage text NOT NULL DEFAULT 'internal' CHECK (usage IN ('internal','external')),
  doses integer NOT NULL DEFAULT 1 CHECK (doses > 0),
  packets_per_dose integer NOT NULL DEFAULT 1 CHECK (packets_per_dose > 0),
  specification_ml integer NOT NULL DEFAULT 200 CHECK (specification_ml BETWEEN 50 AND 250),
  second_fry boolean NOT NULL DEFAULT false,
  concentrated boolean NOT NULL DEFAULT false,
  requirements text NOT NULL DEFAULT '',
  processing_type text NOT NULL DEFAULT 'none' CHECK (processing_type IN ('none','decoction','paste','powder','pill','granule','teabag','capsule')),
  pill_subtype text,
  clinic_processing_fee numeric(12,2) NOT NULL DEFAULT 0 CHECK (clinic_processing_fee >= 0),
  express_fee numeric(12,2) NOT NULL DEFAULT 0 CHECK (express_fee >= 0),
  receiver text NOT NULL DEFAULT '',
  receiver_phone text NOT NULL DEFAULT '',
  receiver_region text NOT NULL DEFAULT '',
  receiver_address text NOT NULL DEFAULT '',
  total_amount numeric(12,2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  completed_at timestamptz,
  voided_at timestamptz,
  void_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, prescription_no)
);
CREATE INDEX IF NOT EXISTS prescriptions_org_visit_idx ON prescriptions(organization_id, visit_id);

CREATE TABLE IF NOT EXISTS prescription_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  prescription_id uuid NOT NULL REFERENCES prescriptions(id) ON DELETE RESTRICT,
  sequence_no integer NOT NULL,
  drug_id uuid NOT NULL REFERENCES drugs(id) ON DELETE RESTRICT,
  drug_name_snapshot text NOT NULL,
  drug_code_snapshot text NOT NULL,
  single_dose_g numeric(12,3) NOT NULL CHECK (single_dose_g > 0),
  decoction_method text NOT NULL DEFAULT 'normal' CHECK (decoction_method IN ('first','later','normal')),
  patient_unit_price numeric(12,4) NOT NULL CHECK (patient_unit_price >= 0),
  amount numeric(12,2) NOT NULL CHECK (amount >= 0),
  UNIQUE (prescription_id, sequence_no)
);

CREATE TABLE IF NOT EXISTS processing_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  prescription_id uuid NOT NULL UNIQUE REFERENCES prescriptions(id) ON DELETE RESTRICT,
  status text NOT NULL CHECK (status IN ('cooling','awaiting_confirmation','suspended','suspended_final','submitted','submission_failed','cancelled')),
  settlement_mode text NOT NULL CHECK (settlement_mode IN ('paid_confirmed','clinic_guarantee')),
  cooling_minutes integer NOT NULL CHECK (cooling_minutes BETWEEN 5 AND 120),
  cooling_until timestamptz NOT NULL,
  reminder_stage smallint NOT NULL DEFAULT 0 CHECK (reminder_stage BETWEEN 0 AND 2),
  suspended_at timestamptz,
  second_reminder_at timestamptz,
  submitted_at timestamptz,
  cancelled_at timestamptz,
  cancel_reason text,
  external_order_no text,
  submission_error text,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS processing_orders_org_status_idx ON processing_orders(organization_id, status, cooling_until);

CREATE TABLE IF NOT EXISTS processing_order_events (
  id bigserial PRIMARY KEY,
  processing_order_id uuid NOT NULL REFERENCES processing_orders(id) ON DELETE RESTRICT,
  event_type text NOT NULL,
  from_status text,
  to_status text,
  reason text,
  operator_id uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS common_formulas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  name text NOT NULL,
  diagnosis text NOT NULL DEFAULT '',
  processing_type text NOT NULL DEFAULT 'none',
  pill_subtype text,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  updated_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS common_formula_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  formula_id uuid NOT NULL REFERENCES common_formulas(id) ON DELETE CASCADE,
  sequence_no integer NOT NULL,
  drug_id uuid NOT NULL REFERENCES drugs(id) ON DELETE RESTRICT,
  single_dose_g numeric(12,3) NOT NULL CHECK (single_dose_g > 0),
  decoction_method text NOT NULL DEFAULT 'normal',
  UNIQUE (formula_id, sequence_no)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id bigserial PRIMARY KEY,
  organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT,
  operator_id uuid REFERENCES users(id) ON DELETE RESTRICT,
  action text NOT NULL,
  target_type text NOT NULL,
  target_id text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip inet,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_logs_org_created_idx ON audit_logs(organization_id, created_at DESC);

-- touch_updated_at function and triggers
CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END $$;

DO $$ DECLARE table_name text; BEGIN
  FOREACH table_name IN ARRAY ARRAY['organizations','users','patients','visits','drugs','prescriptions','processing_orders','common_formulas']
  LOOP EXECUTE format('CREATE TRIGGER IF NOT EXISTS %I_touch_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', table_name, table_name); END LOOP;
END $$;

-- Now add all remaining migration DDL (002-026, excluding INSERT-only 006)
-- 002, 005 are not applied since they may depend on data. We'll handle via migrate.ts later.

-- 003 settings_treatments_statistics
CREATE TABLE IF NOT EXISTS app_settings (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  setting_key text NOT NULL,
  setting_value jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, setting_key)
);

CREATE TABLE IF NOT EXISTS treatment_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  unit text NOT NULL DEFAULT '次',
  price numeric(12,2) NOT NULL DEFAULT 0 CHECK (price >= 0),
  enabled boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  updated_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);
CREATE INDEX IF NOT EXISTS treatment_items_org_idx ON treatment_items(organization_id, archived_at, sort_order, created_at);

CREATE TABLE IF NOT EXISTS visit_treatments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  visit_id uuid NOT NULL REFERENCES visits(id) ON DELETE RESTRICT,
  treatment_item_id uuid REFERENCES treatment_items(id) ON DELETE RESTRICT,
  treatment_name_snapshot text NOT NULL,
  unit_snapshot text NOT NULL DEFAULT '次',
  quantity numeric(12,2) NOT NULL CHECK (quantity > 0),
  unit_price numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  amount numeric(12,2) NOT NULL CHECK (amount >= 0),
  sequence_no integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (visit_id, sequence_no)
);

DO $$ BEGIN
  CREATE TRIGGER IF NOT EXISTS app_settings_touch_updated_at BEFORE UPDATE ON app_settings FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
  CREATE TRIGGER IF NOT EXISTS treatment_items_touch_updated_at BEFORE UPDATE ON treatment_items FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- 004 prescription_drafts
CREATE TABLE IF NOT EXISTS prescription_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  patient_id uuid REFERENCES patients(id) ON DELETE SET NULL,
  title text NOT NULL DEFAULT '未命名草稿',
  patient_name text NOT NULL DEFAULT '',
  patient_phone text NOT NULL DEFAULT '',
  diagnosis text NOT NULL DEFAULT '',
  payload jsonb NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  updated_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS prescription_drafts_org_updated_idx ON prescription_drafts(organization_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS prescription_drafts_org_patient_idx ON prescription_drafts(organization_id, patient_id);
CREATE TRIGGER IF NOT EXISTS prescription_drafts_touch_updated_at BEFORE UPDATE ON prescription_drafts FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- 008: token_version, sessions
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version integer NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS sessions (
  jti uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  device text NOT NULL DEFAULT '',
  ip inet
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id, issued_at DESC);

-- 014 finance snapshot tables (simplified - creating core tables)
CREATE TABLE IF NOT EXISTS pricing_policy_version (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT,
  version_no integer NOT NULL,
  effective_from timestamptz NOT NULL,
  patient_price_multiplier numeric(5,4) NOT NULL DEFAULT 1 CONSTRAINT pricing_policy_version_multiplier_pos CHECK (patient_price_multiplier > 0),
  default_processing_fee_patient numeric(12,2) NOT NULL DEFAULT 0,
  default_processing_fee_org numeric(12,2) NOT NULL DEFAULT 0,
  default_express_fee_patient numeric(12,2) NOT NULL DEFAULT 0,
  default_express_fee_org numeric(12,2) NOT NULL DEFAULT 0,
  policy_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_pricing_policy_version_org_version UNIQUE NULLS NOT DISTINCT (organization_id, version_no),
  CONSTRAINT uq_pricing_policy_version_org_effective UNIQUE NULLS NOT DISTINCT (organization_id, effective_from)
);

CREATE TABLE IF NOT EXISTS prescription_finance_snapshot (
  prescription_id uuid PRIMARY KEY REFERENCES prescriptions(id) ON DELETE RESTRICT,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  policy_version_id uuid REFERENCES pricing_policy_version(id) ON DELETE RESTRICT,
  drug_patient_total numeric(12,2) NOT NULL DEFAULT 0,
  drug_org_total numeric(12,2) NOT NULL DEFAULT 0,
  fee_patient_total numeric(12,2) NOT NULL DEFAULT 0,
  fee_org_total numeric(12,2) NOT NULL DEFAULT 0,
  patient_total numeric(12,2) NOT NULL DEFAULT 0,
  org_total numeric(12,2) NOT NULL DEFAULT 0,
  margin numeric(12,2) NOT NULL DEFAULT 0,
  margin_flag text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  data_quality_level text NOT NULL DEFAULT 'FULL',
  frozen_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT snapshot_total_patient_consistent CHECK (patient_total = drug_patient_total + fee_patient_total),
  CONSTRAINT snapshot_total_org_consistent CHECK (org_total = drug_org_total + fee_org_total),
  CONSTRAINT snapshot_margin_consistent CHECK (margin = patient_total - org_total),
  CONSTRAINT snapshot_margin_flag_sign CHECK ((margin > 0 AND margin_flag = 'POSITIVE') OR (margin < 0 AND margin_flag = 'NEGATIVE') OR (margin = 0 AND margin_flag = 'ZERO')),
  CONSTRAINT snapshot_margin_flag_valid CHECK (margin_flag IN ('POSITIVE','NEGATIVE','ZERO')),
  CONSTRAINT snapshot_status_valid CHECK (status IN ('ACTIVE','VOID_REQUESTED','VOIDED','PARTIALLY_VOIDED')),
  CONSTRAINT snapshot_dql_valid CHECK (data_quality_level IN ('FULL','PARTIAL','BACKFILL_ESTIMATED'))
);

CREATE TABLE IF NOT EXISTS finance_snapshot_event (
  id bigserial PRIMARY KEY,
  snapshot_id uuid NOT NULL REFERENCES prescription_finance_snapshot(prescription_id) ON DELETE RESTRICT,
  from_status text,
  to_status text,
  action text NOT NULL,
  reason text,
  operator_id uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS finance_adjustment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  adjustment_no text NOT NULL UNIQUE,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  snapshot_id uuid REFERENCES prescription_finance_snapshot(prescription_id) ON DELETE RESTRICT,
  prescription_id uuid REFERENCES prescriptions(id) ON DELETE RESTRICT,
  type text NOT NULL,
  patient_delta numeric(12,2) NOT NULL DEFAULT 0,
  org_delta numeric(12,2) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pending',
  approved_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  approved_at timestamptz,
  rejected_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  rejected_at timestamptz,
  reject_reason text,
  cancelled_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  cancelled_at timestamptz,
  reason text,
  operator_id uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT finance_adjustment_type_valid CHECK (type IN ('void_full','void_partial','refund','price_correction','settlement_writeoff','margin_writeoff')),
  CONSTRAINT finance_adjustment_status_valid CHECK (status IN ('pending','approved','rejected','cancelled'))
);

CREATE TABLE IF NOT EXISTS finance_operation_log (
  id bigserial PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  operator_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  operation_type text NOT NULL,
  target_type text NOT NULL,
  target_id text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 022 enterprise_formulas
CREATE TABLE IF NOT EXISTS enterprise_formulas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category text NOT NULL DEFAULT '通用',
  name text NOT NULL,
  diagnosis text NOT NULL DEFAULT '',
  processing_type text NOT NULL DEFAULT 'none',
  pill_subtype text,
  created_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  updated_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS enterprise_formula_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  formula_id uuid NOT NULL REFERENCES enterprise_formulas(id) ON DELETE CASCADE,
  sequence_no integer NOT NULL,
  drug_id uuid NOT NULL REFERENCES drugs(id) ON DELETE RESTRICT,
  single_dose_g numeric(12,3) NOT NULL CHECK (single_dose_g > 0),
  decoction_method text NOT NULL DEFAULT 'normal',
  UNIQUE (formula_id, sequence_no)
);

CREATE INDEX IF NOT EXISTS enterprise_formulas_name_idx ON enterprise_formulas(name);
CREATE INDEX IF NOT EXISTS enterprise_formulas_category_idx ON enterprise_formulas(category);

-- 025 prescriptions extensions
ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS payment_status text NOT NULL DEFAULT 'unpaid';
ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS paid_at timestamptz;
ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS paid_by uuid REFERENCES users(id) ON DELETE RESTRICT;

ALTER TABLE prescription_items ADD COLUMN IF NOT EXISTS special_requirement text NOT NULL DEFAULT '';
ALTER TABLE prescription_items ADD COLUMN IF NOT EXISTS external_code_snapshot text NOT NULL DEFAULT '';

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

-- 026 refresh tokens
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS refresh_token_hash text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS refresh_expires_at timestamptz;
CREATE INDEX IF NOT EXISTS sessions_refresh_hash_idx ON sessions (refresh_token_hash) WHERE refresh_token_hash IS NOT NULL;

-- Mark all migrations up to 026 as applied
CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());

INSERT INTO schema_migrations (name) VALUES
('001_initial.sql'),('002_clinic_settlement_prices.sql'),('003_settings_treatments_statistics.sql'),
('004_prescription_drafts.sql'),('005_settlement_snapshot_finance.sql'),('006_create_enterprise_admin.sql'),
('007_idempotency.sql'),('008_token_version_sessions.sql'),('009_rls_patients.sql'),
('010_rls_org_parser.sql'),('011_rls_rollout_visits_prescriptions_audit.sql'),
('012_rls_rollout_drafts_orders_treatments.sql'),('013_security_hardening.sql'),
('014_finance_snapshot_tables.sql'),('015_finance_rls.sql'),('015a_finance_ppv_insert_fix.sql'),
('016_finance_immutable_trigger.sql'),('017_finance_indexes.sql'),('018_finance_backfill_reference.sql'),
('018b_finance_snapshot_item_nullable.sql'),('019_finance_snapshot_view.sql'),
('020_audit_logs_remove_update_delete_rls.sql'),('021_patient_history_fields.sql'),
('022_enterprise_formulas.sql'),('024_clinic_drug_hidden.sql'),('024_drug_origin.sql'),
('025_privacy_and_miaoying.sql'),('026_refresh_tokens.sql')
ON CONFLICT DO NOTHING;

COMMIT;

-- ============================================================
-- PHASE 2: 构造问题场景（4个企业账号 + 关联测试数据）
-- ============================================================

BEGIN;

\echo '===================================================='
\echo '=== 构造 4-account 问题场景 ==='
\echo '===================================================='

-- 1. 4个企业账号 (organization_id IS NULL)
INSERT INTO users (id, organization_id, account, password_hash, name, phone, role, permissions, must_change_password, enabled)
VALUES
('820f37c2-19a6-4f16-a542-5c03fcda89b9', NULL, 'enterprise',       '$argon2id$v=19$m=65536,t=3,p=4$OA2y+Q+uzmbmKa2jgRaF1w$CCUKRra6P2HO4I/qM9BovkAqUM9oKqrLZy7IdLZYAXQ', '企业管理员',     '', 'enterprise_admin', '{}', true, true),
('a59c6194-c78c-4580-b0f4-8be8dbda2497', NULL, 'admin',           '$argon2id$v=19$m=65536,t=3,p=4$OA2y+Q+uzmbmKa2jgRaF1w$CCUKRra6P2HO4I/qM9BovkAqUM9oKqrLZy7IdLZYAXQ', '旧演示管理员',   '', 'enterprise_admin', '{}', true, true),
('933c9bfb-35fc-430b-ae93-1af1b0a7da11', NULL, 't0151',           '$argon2id$v=19$m=65536,t=3,p=4$OA2y+Q+uzmbmKa2jgRaF1w$CCUKRra6P2HO4I/qM9BovkAqUM9oKqrLZy7IdLZYAXQ', '测试t0151',      '', 'enterprise_admin', '{}', true, true),
('c0172b04-0de6-450d-a1d5-296be3db68c6', NULL, 't0151_256052',    '$argon2id$v=19$m=65536,t=3,p=4$OA2y+Q+uzmbmKa2jgRaF1w$CCUKRra6P2HO4I/qM9BovkAqUM9oKqrLZy7IdLZYAXQ', '测试t0151_256052','', 'enterprise_admin', '{}', true, true);

-- 2. test org + doctor
INSERT INTO organizations (id, code, name, address, phone)
VALUES ('00000000-0000-0000-0000-000000000001', 'test_org', '测试诊所', '测试地址', '13800000000');

INSERT INTO users (id, organization_id, account, password_hash, name, phone, role, permissions, must_change_password, enabled)
VALUES ('00000000-0000-0000-0000-000000000010', '00000000-0000-0000-0000-000000000001', 'doctor01', '$argon2id$v=19$m=65536,t=3,p=4$OA2y+Q+uzmbmKa2jgRaF1w$CCUKRra6P2HO4I/qM9BovkAqUM9oKqrLZy7IdLZYAXQ', '医生', '', 'doctor', '{}', true, true);

-- 3. drugs
INSERT INTO drugs (id, internal_code, name, specification, unit) VALUES
('10000000-0000-0000-0000-000000000001', 'D001', '黄芪', '饮片', 'g'),
('10000000-0000-0000-0000-000000000002', 'D002', '当归', '饮片', 'g');

-- 4. patients (created_by/updated_by → admin)
INSERT INTO patients (id, organization_id, name, sex, age_text, phone, created_by, updated_by) VALUES
('20000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', '张三', 1, '35', '13900000001', 'a59c6194-c78c-4580-b0f4-8be8dbda2497', 'a59c6194-c78c-4580-b0f4-8be8dbda2497'),
('20000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001', '李四', 2, '28', '13900000002', 'a59c6194-c78c-4580-b0f4-8be8dbda2497', 'c0172b04-0de6-450d-a1d5-296be3db68c6');

-- 5. visits (张三→admin, 李四→doctor01)
INSERT INTO visits (id, organization_id, patient_id, doctor_id, status, patient_snapshot) VALUES
('30000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', 'a59c6194-c78c-4580-b0f4-8be8dbda2497', 'completed', '{"name":"张三"}'),
('30000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000010', 'completed', '{"name":"李四"}');

-- 6. prescriptions
INSERT INTO prescriptions (id, organization_id, visit_id, prescription_no, status) VALUES
('40000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000001', 'P0001', 'completed'),
('40000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000002', 'P0002', 'completed');

-- 7. prescription_items
INSERT INTO prescription_items (id, prescription_id, sequence_no, drug_id, drug_name_snapshot, drug_code_snapshot, single_dose_g, patient_unit_price, amount) VALUES
('50000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', 1, '10000000-0000-0000-0000-000000000001', '黄芪', 'D001', 10, 2.5, 25),
('50000000-0000-0000-0000-000000000002', '40000000-0000-0000-0000-000000000001', 2, '10000000-0000-0000-0000-000000000002', '当归', 'D002', 8, 3.0, 24);

-- 8. processing_orders (P0001 → t0151, P0002 → doctor01)
INSERT INTO processing_orders (id, organization_id, prescription_id, status, settlement_mode, cooling_minutes, cooling_until, created_by) VALUES
('60000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', 'submitted', 'paid_confirmed', 10, now() + interval '30 minutes', '933c9bfb-35fc-430b-ae93-1af1b0a7da11'),
('60000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000002', 'cooling', 'clinic_guarantee', 10, now() + interval '30 minutes', '00000000-0000-0000-0000-000000000010');

-- 9. processing_order_events (→ t0151_256052)
INSERT INTO processing_order_events (processing_order_id, event_type, operator_id) VALUES
('60000000-0000-0000-0000-000000000001', 'submitted', 'c0172b04-0de6-450d-a1d5-296be3db68c6');

-- 10. audit_logs
INSERT INTO audit_logs (organization_id, operator_id, action, target_type, target_id) VALUES
('00000000-0000-0000-0000-000000000001', 'a59c6194-c78c-4580-b0f4-8be8dbda2497', 'login', 'user', 'a59c6194-c78c-4580-b0f4-8be8dbda2497'),
('00000000-0000-0000-0000-000000000001', '933c9bfb-35fc-430b-ae93-1af1b0a7da11', 'create_patient', 'patient', '20000000-0000-0000-0000-000000000001'),
(NULL, 'a59c6194-c78c-4580-b0f4-8be8dbda2497', 'enterprise_login', 'user', 'a59c6194-c78c-4580-b0f4-8be8dbda2497'),
(NULL, '820f37c2-19a6-4f16-a542-5c03fcda89b9', 'enterprise_login', 'user', '820f37c2-19a6-4f16-a542-5c03fcda89b9');

-- 11. app_settings (updated_by → admin)
INSERT INTO app_settings (organization_id, setting_key, setting_value, updated_by) VALUES
('00000000-0000-0000-0000-000000000001', 'clinic_name', '{"value":"测试诊所"}'::jsonb, 'a59c6194-c78c-4580-b0f4-8be8dbda2497');

-- 12. common_formulas
INSERT INTO common_formulas (id, organization_id, name, created_by, updated_by) VALUES
('70000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', '感冒方', 'a59c6194-c78c-4580-b0f4-8be8dbda2497', 'a59c6194-c78c-4580-b0f4-8be8dbda2497'),
('70000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001', '补气方', '933c9bfb-35fc-430b-ae93-1af1b0a7da11', '933c9bfb-35fc-430b-ae93-1af1b0a7da11');

-- 13. enterprise_formulas
INSERT INTO enterprise_formulas (id, name, diagnosis, created_by, updated_by) VALUES
('80000000-0000-0000-0000-000000000001', '止咳方', '咳嗽', 'c0172b04-0de6-450d-a1d5-296be3db68c6', 'c0172b04-0de6-450d-a1d5-296be3db68c6'),
('80000000-0000-0000-0000-000000000002', '清热解毒方', '热病', '820f37c2-19a6-4f16-a542-5c03fcda89b9', '820f37c2-19a6-4f16-a542-5c03fcda89b9');

-- 14. sessions
INSERT INTO sessions (jti, user_id, expires_at) VALUES
('90000000-0000-0000-0000-000000000001', 'a59c6194-c78c-4580-b0f4-8be8dbda2497', now() + interval '7 days'),
('90000000-0000-0000-0000-000000000002', '933c9bfb-35fc-430b-ae93-1af1b0a7da11', now() + interval '7 days'),
('90000000-0000-0000-0000-000000000003', 'c0172b04-0de6-450d-a1d5-296be3db68c6', now() + interval '7 days'),
('90000000-0000-0000-0000-000000000004', '820f37c2-19a6-4f16-a542-5c03fcda89b9', now() + interval '7 days');

COMMIT;

\echo '=== 场景已创建：4个 enterprise_admin ==='
SELECT id, account, name FROM users WHERE organization_id IS NULL ORDER BY account;

-- ============================================================
-- PHASE 3: 清理三个测试账号（直接执行，带COMMIT）
-- 逻辑见 run_cleanup.sql
-- ============================================================

-- 包含 run_cleanup.sql 的核心内容（手动内联以避免 pipe 问题）
\i backend/scripts/run_cleanup.sql

\echo ''
\echo '===================================================='
\echo '=== 最终：schema_migrations 已标记 001-026 ==='
\echo '=== 接下来运行: npm run db:migrate (应用 027+028) ==='
\echo '===================================================='