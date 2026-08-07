-- 阶段 B：RLS 行级隔离（D1：enterprise 跨机构只读）
--
-- 试点：仅在 patients 单表启用 RLS，跑通请求级机构隔离后再铺开到其它表。
-- 机制：应用在每个请求的事务内 SET LOCAL app.org_id = <机构 uuid 或 'ROOT'>，
--       RLS 策略据此决定可见/可写范围。事务结束（COMMIT/ROLLBACK）后 SET LOCAL 自动失效，
--       保证连接回池后状态干净，杜绝跨请求/跨实例串号。
--
-- 取值约定：
--   app.org_id = '<uuid>'  → 机构账号：本机构数据（读写）；
--   app.org_id = 'ROOT'    → 企业账号（organization_id IS NULL）：跨机构只读（不可写）。

-- 注册会话级自定义参数（psql 也能 SET；属性可空，未设置时 current_setting(..., true) 返回 NULL）。
SELECT set_config('app.org_id', '', false);

-- ROOT 判断：企业账号只读跨机构。
CREATE OR REPLACE FUNCTION rls_is_root() RETURNS boolean
  LANGUAGE sql STABLE PARALLEL SAFE AS
$$ SELECT COALESCE(current_setting('app.org_id', true), '') = 'ROOT' $$;

-- 当前机构的有效 uuid；未设置、为 ROOT 或格式非法时为 NULL（开放管理员 / 未授权情形）。
-- 必须用正则先过滤，否则 ROOT/空等非 uuid 值直接 ::uuid 会抛错（22P02），导致 fail-open 变 500。
CREATE OR REPLACE FUNCTION rls_effective_org() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE AS
$$ SELECT NULLIF(current_setting('app.org_id', true), '')::uuid
   WHERE current_setting('app.org_id', true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' $$;

-- ---------------------------------------------------------------
-- 试点表：patients
-- ---------------------------------------------------------------
ALTER TABLE patients ENABLE ROW LEVEL SECURITY;
ALTER TABLE patients FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS patients_rls_select ON patients;
CREATE POLICY patients_rls_select ON patients FOR SELECT
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS patients_rls_insert ON patients;
CREATE POLICY patients_rls_insert ON patients FOR INSERT
  WITH CHECK ( organization_id = rls_effective_org() );

DROP POLICY IF EXISTS patients_rls_update ON patients;
CREATE POLICY patients_rls_update ON patients FOR UPDATE
  USING ( organization_id = rls_effective_org() )
  WITH CHECK ( organization_id = rls_effective_org() );

DROP POLICY IF EXISTS patients_rls_delete ON patients;
CREATE POLICY patients_rls_delete ON patients FOR DELETE
  USING ( organization_id = rls_effective_org() );
