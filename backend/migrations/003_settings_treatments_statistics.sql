CREATE TABLE app_settings (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  setting_key text NOT NULL,
  setting_value jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, setting_key)
);

CREATE TABLE treatment_items (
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
CREATE INDEX treatment_items_org_idx ON treatment_items(organization_id, archived_at, sort_order, created_at);

CREATE TABLE visit_treatments (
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
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'app_settings_touch_updated_at') THEN
    CREATE TRIGGER app_settings_touch_updated_at BEFORE UPDATE ON app_settings FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'treatment_items_touch_updated_at') THEN
    CREATE TRIGGER treatment_items_touch_updated_at BEFORE UPDATE ON treatment_items FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
  END IF;
END $$;
