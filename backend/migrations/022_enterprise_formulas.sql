-- 022: 企业公共常用方（企业预设公共方，诊所只读引用生成草稿）
-- 覆盖需求：
--   Q20 企业后台预设公共常用方；诊所有私有常用方
--   Q21 企业公共常用方只提供药方模板，医生自主修改
--   Q53 企业公共常用方更新直接替换
--   Q54 企业分类 + 搜索
--   Q55 只显示方名和药味（本表仅存方名/分类/药味/加工方式，不强制存功效说明）
--
-- 设计说明：
--   这是企业级「公共方」，全体诊所共享只读，故不含 organization_id、不参与诊所 RLS（类比 drugs 表）。
--   仅 enterprise_admin 可写；诊所端通过只读接口引用，点击生成私有草稿（不落进 common_formulas）。
--   更新即「直接替换」（Q53）：UPDATE 时先删旧 items 再插新，无版本历史（符合"直接替换"）。
--   分类用 category 字段（Q54 企业分类），支持按名称/分类搜索。

CREATE TABLE enterprise_formulas (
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

CREATE TABLE enterprise_formula_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  formula_id uuid NOT NULL REFERENCES enterprise_formulas(id) ON DELETE CASCADE,
  sequence_no integer NOT NULL,
  drug_id uuid NOT NULL REFERENCES drugs(id) ON DELETE RESTRICT,
  single_dose_g numeric(12,3) NOT NULL CHECK (single_dose_g > 0),
  decoction_method text NOT NULL DEFAULT 'normal',
  UNIQUE (formula_id, sequence_no)
);

CREATE INDEX enterprise_formulas_name_idx ON enterprise_formulas(name);
CREATE INDEX enterprise_formulas_category_idx ON enterprise_formulas(category);
CREATE INDEX enterprise_formula_items_formula_idx ON enterprise_formula_items(formula_id);
