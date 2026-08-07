DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'touch_updated_at') THEN
    EXECUTE $create$
      CREATE FUNCTION touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        NEW.updated_at = now();
        RETURN NEW;
      END $fn$;
    $create$;
  END IF;
END $do$;

CREATE TABLE IF NOT EXISTS pricing_policy_version (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT,
  version_no integer NOT NULL,
  effective_from timestamptz NOT NULL,
  patient_price_multiplier numeric(5,4) NOT NULL DEFAULT 1
    CONSTRAINT pricing_policy_version_multiplier_pos CHECK (patient_price_multiplier > 0),
  default_processing_fee_patient numeric(12,2) NOT NULL DEFAULT 0,
  default_processing_fee_org numeric(12,2) NOT NULL DEFAULT 0,
  default_express_fee_patient numeric(12,2) NOT NULL DEFAULT 0,
  default_express_fee_org numeric(12,2) NOT NULL DEFAULT 0,
  policy_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_pricing_policy_version_org_version
    UNIQUE NULLS NOT DISTINCT (organization_id, version_no),
  CONSTRAINT uq_pricing_policy_version_org_effective
    UNIQUE NULLS NOT DISTINCT (organization_id, effective_from)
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
  CONSTRAINT snapshot_total_patient_consistent
    CHECK (patient_total = drug_patient_total + fee_patient_total),
  CONSTRAINT snapshot_total_org_consistent
    CHECK (org_total = drug_org_total + fee_org_total),
  CONSTRAINT snapshot_margin_consistent
    CHECK (margin = patient_total - org_total),
  CONSTRAINT snapshot_margin_flag_sign
    CHECK (
      (margin > 0 AND margin_flag = 'POSITIVE') OR
      (margin < 0 AND margin_flag = 'NEGATIVE') OR
      (margin = 0 AND margin_flag = 'ZERO')
    ),
  CONSTRAINT snapshot_margin_flag_valid
    CHECK (margin_flag IN ('POSITIVE','NEGATIVE','ZERO')),
  CONSTRAINT snapshot_status_valid
    CHECK (status IN ('ACTIVE','VOID_REQUESTED','VOIDED','PARTIALLY_VOIDED')),
  CONSTRAINT snapshot_dql_valid
    CHECK (data_quality_level IN ('FULL','PARTIAL','BACKFILL_ESTIMATED'))
);

CREATE TABLE IF NOT EXISTS prescription_finance_snapshot_item (
  snapshot_id uuid NOT NULL REFERENCES prescription_finance_snapshot(prescription_id) ON DELETE RESTRICT,
  seq integer NOT NULL,
  drug_id uuid NOT NULL REFERENCES drugs(id) ON DELETE RESTRICT,
  drug_name text,
  drug_code_snapshot text,
  specification text,
  unit text,
  single_dose_g numeric(12,3),
  doses integer,
  quantity numeric(12,2) NOT NULL DEFAULT 0,
  patient_unit_price numeric(12,4) NOT NULL,
  org_unit_price numeric(12,4) NOT NULL,
  patient_amount numeric(12,2) NOT NULL DEFAULT 0,
  org_amount numeric(12,2) NOT NULL DEFAULT 0,
  decoction_method text,
  price_source_type text,
  price_source_id uuid,
  pricing_rule_snapshot jsonb,
  PRIMARY KEY (snapshot_id, seq),
  CONSTRAINT snapshot_item_seq_positive CHECK (seq > 0),
  CONSTRAINT snapshot_item_quantity_positive CHECK (quantity > 0),
  CONSTRAINT snapshot_item_price_source_valid
    CHECK (price_source_type IS NULL OR price_source_type IN ('enterprise_default','organization_override','special_contract'))
);
COMMENT ON COLUMN prescription_finance_snapshot_item.drug_id IS
  'drug_id 仅用于内部关联、药耗统计、审计追踪；展示金额与历史账单金额一律读取 snapshot_item 自身字段，不实时 join drugs。';
COMMENT ON COLUMN prescription_finance_snapshot_item.quantity IS
  '财务计量数量（可非 g 单位），由业务层在生成快照事务内一次写定，禁止事后以 single_dose_g/doses/unit 二次推导。';

CREATE TABLE IF NOT EXISTS prescription_finance_snapshot_fee (
  snapshot_id uuid NOT NULL REFERENCES prescription_finance_snapshot(prescription_id) ON DELETE RESTRICT,
  seq integer NOT NULL,
  fee_type text NOT NULL,
  patient_amount numeric(12,2) NOT NULL DEFAULT 0,
  org_amount numeric(12,2) NOT NULL DEFAULT 0,
  quantity numeric(12,2) NOT NULL DEFAULT 1,
  unit_patient_price numeric(12,4) NOT NULL DEFAULT 0,
  unit_org_price numeric(12,4) NOT NULL DEFAULT 0,
  note text,
  PRIMARY KEY (snapshot_id, seq),
  CONSTRAINT snapshot_fee_seq_positive CHECK (seq > 0),
  CONSTRAINT snapshot_fee_type_valid
    CHECK (fee_type IN ('processing_fee','express_fee','discount','coupon','other_service_fee')),
  CONSTRAINT uq_snapshot_fee_snapshot_type UNIQUE (snapshot_id, fee_type)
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
  CONSTRAINT finance_adjustment_type_valid
    CHECK (type IN ('void_full','void_partial','refund','price_correction','settlement_writeoff','margin_writeoff')),
  CONSTRAINT finance_adjustment_status_valid
    CHECK (status IN ('pending','approved','rejected','cancelled')),
  CONSTRAINT finance_adjustment_no_format
    CHECK (adjustment_no ~ '^ADJ[0-9]{8}[0-9]{6}$'),
  CONSTRAINT finance_adjustment_nonzero_delta
    CHECK (patient_delta <> 0 OR org_delta <> 0)
);

CREATE TABLE IF NOT EXISTS settlement_batch (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  period_month text NOT NULL,
  scope text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  cutoff_time timestamptz NOT NULL,
  snapshot_count integer NOT NULL DEFAULT 0,
  patient_total numeric(12,2) NOT NULL DEFAULT 0,
  org_total numeric(12,2) NOT NULL DEFAULT 0,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  settled_at timestamptz,
  reconciled_at timestamptz,
  CONSTRAINT settlement_batch_scope_valid
    CHECK (scope IN ('enterprise_settlement','patient_billing')),
  CONSTRAINT settlement_batch_status_valid
    CHECK (status IN ('draft','locked','settled','reconciled')),
  CONSTRAINT settlement_batch_period_month_format
    CHECK (period_month ~ '^[0-9]{4}-[0-9]{2}$')
);
DROP TRIGGER IF EXISTS settlement_batch_touch_updated_at ON settlement_batch;
CREATE TRIGGER settlement_batch_touch_updated_at
  BEFORE UPDATE ON settlement_batch
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE IF NOT EXISTS settlement_batch_items (
  batch_id uuid NOT NULL REFERENCES settlement_batch(id) ON DELETE RESTRICT,
  snapshot_id uuid NOT NULL REFERENCES prescription_finance_snapshot(prescription_id) ON DELETE RESTRICT,
  snapshot_amount_patient numeric(12,2) NOT NULL DEFAULT 0,
  snapshot_amount_org numeric(12,2) NOT NULL DEFAULT 0,
  adjustment_amount_patient numeric(12,2) NOT NULL DEFAULT 0,
  adjustment_amount_org numeric(12,2) NOT NULL DEFAULT 0,
  final_amount_patient numeric(12,2) NOT NULL DEFAULT 0,
  final_amount_org numeric(12,2) NOT NULL DEFAULT 0,
  PRIMARY KEY (batch_id, snapshot_id)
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
