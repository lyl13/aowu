CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE organizations (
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

CREATE TABLE users (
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

CREATE TABLE patients (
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
CREATE INDEX patients_org_phone_idx ON patients(organization_id, phone);
CREATE INDEX patients_org_name_idx ON patients(organization_id, name);

CREATE TABLE visits (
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
CREATE INDEX visits_org_patient_idx ON visits(organization_id, patient_id, created_at DESC);

CREATE TABLE drugs (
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

CREATE TABLE organization_drug_prices (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  drug_id uuid NOT NULL REFERENCES drugs(id) ON DELETE RESTRICT,
  patient_unit_price numeric(12,4) NOT NULL CHECK (patient_unit_price >= 0),
  updated_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, drug_id)
);

CREATE TABLE prescriptions (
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
CREATE INDEX prescriptions_org_visit_idx ON prescriptions(organization_id, visit_id);

CREATE TABLE prescription_items (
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

CREATE TABLE processing_orders (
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
CREATE INDEX processing_orders_org_status_idx ON processing_orders(organization_id, status, cooling_until);

CREATE TABLE processing_order_events (
  id bigserial PRIMARY KEY,
  processing_order_id uuid NOT NULL REFERENCES processing_orders(id) ON DELETE RESTRICT,
  event_type text NOT NULL,
  from_status text,
  to_status text,
  reason text,
  operator_id uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE common_formulas (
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

CREATE TABLE common_formula_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  formula_id uuid NOT NULL REFERENCES common_formulas(id) ON DELETE CASCADE,
  sequence_no integer NOT NULL,
  drug_id uuid NOT NULL REFERENCES drugs(id) ON DELETE RESTRICT,
  single_dose_g numeric(12,3) NOT NULL CHECK (single_dose_g > 0),
  decoction_method text NOT NULL DEFAULT 'normal',
  UNIQUE (formula_id, sequence_no)
);

CREATE TABLE audit_logs (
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
CREATE INDEX audit_logs_org_created_idx ON audit_logs(organization_id, created_at DESC);

CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END $$;

DO $$ DECLARE table_name text; BEGIN
  FOREACH table_name IN ARRAY ARRAY['organizations','users','patients','visits','drugs','prescriptions','processing_orders','common_formulas']
  LOOP EXECUTE format('CREATE TRIGGER %I_touch_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', table_name, table_name); END LOOP;
END $$;
