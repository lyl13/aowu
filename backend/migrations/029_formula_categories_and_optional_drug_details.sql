-- 029: 诊所私有常用方分类、完整煎法以及药品可选规格/产地。

ALTER TABLE common_formulas
  ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT '未分类';

CREATE INDEX IF NOT EXISTS common_formulas_org_category_idx
  ON common_formulas (organization_id, category);

CREATE TABLE IF NOT EXISTS clinic_formula_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);

CREATE INDEX IF NOT EXISTS clinic_formula_categories_org_enabled_idx
  ON clinic_formula_categories (organization_id, enabled, name);

ALTER TABLE clinic_formula_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE clinic_formula_categories FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_formula_categories_rls_all ON clinic_formula_categories
  USING (rls_is_root() OR organization_id = rls_effective_org())
  WITH CHECK (rls_is_root() OR organization_id = rls_effective_org());

DROP TRIGGER IF EXISTS clinic_formula_categories_touch_updated_at ON clinic_formula_categories;
CREATE TRIGGER clinic_formula_categories_touch_updated_at
  BEFORE UPDATE ON clinic_formula_categories
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

ALTER TABLE drugs ALTER COLUMN specification DROP NOT NULL;
ALTER TABLE drugs ALTER COLUMN origin DROP NOT NULL;

ALTER TABLE common_formula_items DROP CONSTRAINT IF EXISTS common_formula_items_decoction_method_check;
ALTER TABLE enterprise_formula_items DROP CONSTRAINT IF EXISTS enterprise_formula_items_decoction_method_check;
ALTER TABLE common_formula_items ADD CONSTRAINT common_formula_items_decoction_method_check
  CHECK (decoction_method IN ('normal','first','later','package','separate','melt','infuse','crush','separate_pack','powder'));
ALTER TABLE enterprise_formula_items ADD CONSTRAINT enterprise_formula_items_decoction_method_check
  CHECK (decoction_method IN ('normal','first','later','package','separate','melt','infuse','crush','separate_pack','powder'));