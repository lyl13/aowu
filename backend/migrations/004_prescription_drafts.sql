CREATE TABLE prescription_drafts (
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

CREATE INDEX prescription_drafts_org_updated_idx ON prescription_drafts(organization_id, updated_at DESC);
CREATE INDEX prescription_drafts_org_patient_idx ON prescription_drafts(organization_id, patient_id);

CREATE TRIGGER prescription_drafts_touch_updated_at
  BEFORE UPDATE ON prescription_drafts
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
