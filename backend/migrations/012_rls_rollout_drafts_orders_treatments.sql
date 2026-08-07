-- 阶段 B：RLS 铺开（第二批）——草稿 / 代加工 / 治疗 / 常用方 / 机构药品价
--
-- 继续沿用 011 的决策与函数（rls_is_root / rls_effective_org 已在 009~011 定义，此处直接复用，不再重复创建）：
--   企业账号（app.org_id='ROOT'）= 全权旁路（读写放行）。
--   诊所账号（app.org_id=<机构 uuid>）= 仅本机构读写。
--   未设置 app.org_id = fail-closed（0 行，不 500）。
--
-- 本批启用（organization_id 均为 NOT NULL，策略与 visits/prescriptions 一致）：
--   prescription_drafts / processing_orders / treatment_items / common_formulas / organization_drug_prices
-- 子表（无 org 列，靠父表约束，不上 FORCE）：
--   common_formula_items / processing_order_events

-- ===============================================================
-- 1) prescription_drafts
-- ===============================================================
ALTER TABLE prescription_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE prescription_drafts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS prescription_drafts_rls_select ON prescription_drafts;
CREATE POLICY prescription_drafts_rls_select ON prescription_drafts FOR SELECT
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS prescription_drafts_rls_insert ON prescription_drafts;
CREATE POLICY prescription_drafts_rls_insert ON prescription_drafts FOR INSERT
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS prescription_drafts_rls_update ON prescription_drafts;
CREATE POLICY prescription_drafts_rls_update ON prescription_drafts FOR UPDATE
  USING ( rls_is_root() OR organization_id = rls_effective_org() )
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS prescription_drafts_rls_delete ON prescription_drafts;
CREATE POLICY prescription_drafts_rls_delete ON prescription_drafts FOR DELETE
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

-- ===============================================================
-- 2) processing_orders
-- ===============================================================
ALTER TABLE processing_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE processing_orders FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS processing_orders_rls_select ON processing_orders;
CREATE POLICY processing_orders_rls_select ON processing_orders FOR SELECT
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS processing_orders_rls_insert ON processing_orders;
CREATE POLICY processing_orders_rls_insert ON processing_orders FOR INSERT
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS processing_orders_rls_update ON processing_orders;
CREATE POLICY processing_orders_rls_update ON processing_orders FOR UPDATE
  USING ( rls_is_root() OR organization_id = rls_effective_org() )
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS processing_orders_rls_delete ON processing_orders;
CREATE POLICY processing_orders_rls_delete ON processing_orders FOR DELETE
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

-- ===============================================================
-- 3) treatment_items
-- ===============================================================
ALTER TABLE treatment_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE treatment_items FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS treatment_items_rls_select ON treatment_items;
CREATE POLICY treatment_items_rls_select ON treatment_items FOR SELECT
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS treatment_items_rls_insert ON treatment_items;
CREATE POLICY treatment_items_rls_insert ON treatment_items FOR INSERT
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS treatment_items_rls_update ON treatment_items;
CREATE POLICY treatment_items_rls_update ON treatment_items FOR UPDATE
  USING ( rls_is_root() OR organization_id = rls_effective_org() )
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS treatment_items_rls_delete ON treatment_items;
CREATE POLICY treatment_items_rls_delete ON treatment_items FOR DELETE
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

-- ===============================================================
-- 4) common_formulas
-- ===============================================================
ALTER TABLE common_formulas ENABLE ROW LEVEL SECURITY;
ALTER TABLE common_formulas FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS common_formulas_rls_select ON common_formulas;
CREATE POLICY common_formulas_rls_select ON common_formulas FOR SELECT
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS common_formulas_rls_insert ON common_formulas;
CREATE POLICY common_formulas_rls_insert ON common_formulas FOR INSERT
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS common_formulas_rls_update ON common_formulas;
CREATE POLICY common_formulas_rls_update ON common_formulas FOR UPDATE
  USING ( rls_is_root() OR organization_id = rls_effective_org() )
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS common_formulas_rls_delete ON common_formulas;
CREATE POLICY common_formulas_rls_delete ON common_formulas FOR DELETE
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

-- ===============================================================
-- 5) organization_drug_prices
-- ===============================================================
ALTER TABLE organization_drug_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_drug_prices FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS organization_drug_prices_rls_select ON organization_drug_prices;
CREATE POLICY organization_drug_prices_rls_select ON organization_drug_prices FOR SELECT
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS organization_drug_prices_rls_insert ON organization_drug_prices;
CREATE POLICY organization_drug_prices_rls_insert ON organization_drug_prices FOR INSERT
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS organization_drug_prices_rls_update ON organization_drug_prices;
CREATE POLICY organization_drug_prices_rls_update ON organization_drug_prices FOR UPDATE
  USING ( rls_is_root() OR organization_id = rls_effective_org() )
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS organization_drug_prices_rls_delete ON organization_drug_prices;
CREATE POLICY organization_drug_prices_rls_delete ON organization_drug_prices FOR DELETE
  USING ( rls_is_root() OR organization_id = rls_effective_org() );
