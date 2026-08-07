-- 阶段 B：RLS 铺开（第一批）——核心诊疗闭环表
--
-- 决策确认：
--   企业账号（app.org_id='ROOT'）= 全权旁路（开发者管理场所，能读写一切）——不再"只读"。
--   诊所账号（app.org_id=<机构 uuid>）= 仅本机构读写。
--   未设置 app.org_id = fail-closed（0 行，不 500）。
--
-- 本批启用：visits / prescriptions / audit_logs
-- 后续批：prescription_drafts / processing_orders / treatment_items / common_formulas / organization_drug_prices
-- 豁免（不上 FORCE）：users / organizations / sessions / drugs / visit_completion_idempotency
-- 不单独上（无 org 列，靠父表）：prescription_items / visit_treatments / common_formula_items

-- ---------------------------------------------------------------
-- ROOT = 全权旁路：读写均放行（含 INSERT/UPDATE/DELETE）。
-- rls_is_root() 名不副实（现不仅 "root 判断"，也用于写放行），但保留函数名以兼容，
-- 语义在注释与策略中体现。
-- ---------------------------------------------------------------
CREATE OR REPLACE FUNCTION rls_is_root() RETURNS boolean
  LANGUAGE sql STABLE PARALLEL SAFE AS
$$ SELECT COALESCE(current_setting('app.org_id', true), '') = 'ROOT' $$;

-- 当前机构的有效 uuid；为 ROOT、未设置或非法时返回 NULL。
-- （写策略中若既非 ROOT 也非本机构 uuid，则静默拦截。）
CREATE OR REPLACE FUNCTION rls_effective_org() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE AS
$$ SELECT NULLIF(current_setting('app.org_id', true), '')::uuid
   WHERE current_setting('app.org_id', true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' $$;

-- ===============================================================
-- 1) visits
-- ===============================================================
ALTER TABLE visits ENABLE ROW LEVEL SECURITY;
ALTER TABLE visits FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS visits_rls_select ON visits;
CREATE POLICY visits_rls_select ON visits FOR SELECT
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS visits_rls_insert ON visits;
CREATE POLICY visits_rls_insert ON visits FOR INSERT
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS visits_rls_update ON visits;
CREATE POLICY visits_rls_update ON visits FOR UPDATE
  USING ( rls_is_root() OR organization_id = rls_effective_org() )
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS visits_rls_delete ON visits;
CREATE POLICY visits_rls_delete ON visits FOR DELETE
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

-- ===============================================================
-- 2) prescriptions
-- ===============================================================
ALTER TABLE prescriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE prescriptions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS prescriptions_rls_select ON prescriptions;
CREATE POLICY prescriptions_rls_select ON prescriptions FOR SELECT
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS prescriptions_rls_insert ON prescriptions;
CREATE POLICY prescriptions_rls_insert ON prescriptions FOR INSERT
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS prescriptions_rls_update ON prescriptions;
CREATE POLICY prescriptions_rls_update ON prescriptions FOR UPDATE
  USING ( rls_is_root() OR organization_id = rls_effective_org() )
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS prescriptions_rls_delete ON prescriptions;
CREATE POLICY prescriptions_rls_delete ON prescriptions FOR DELETE
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

-- ===============================================================
-- 3) audit_logs
-- ===============================================================
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;

-- audit_logs.organization_id 可为 NULL（如 enterprise 全局动作，organization_id 为空）。
-- 策略：NULL 行仅 ROOT 可见；非 NULL 行按机构可见（或 ROOT 可见）。
DROP POLICY IF EXISTS audit_logs_rls_select ON audit_logs;
CREATE POLICY audit_logs_rls_select ON audit_logs FOR SELECT
  USING ( rls_is_root() OR (organization_id IS NOT NULL AND organization_id = rls_effective_org()) );

DROP POLICY IF EXISTS audit_logs_rls_insert ON audit_logs;
CREATE POLICY audit_logs_rls_insert ON audit_logs FOR INSERT
  WITH CHECK ( rls_is_root() OR (organization_id IS NOT NULL AND organization_id = rls_effective_org()) );

DROP POLICY IF EXISTS audit_logs_rls_update ON audit_logs;
CREATE POLICY audit_logs_rls_update ON audit_logs FOR UPDATE
  USING ( rls_is_root() OR (organization_id IS NOT NULL AND organization_id = rls_effective_org()) )
  WITH CHECK ( rls_is_root() OR (organization_id IS NOT NULL AND organization_id = rls_effective_org()) );

DROP POLICY IF EXISTS audit_logs_rls_delete ON audit_logs;
CREATE POLICY audit_logs_rls_delete ON audit_logs FOR DELETE
  USING ( rls_is_root() OR (organization_id IS NOT NULL AND organization_id = rls_effective_org()) );
