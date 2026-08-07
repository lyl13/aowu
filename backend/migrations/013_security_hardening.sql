-- ===============================================================
-- 013 安全加固（本批次）
--   1) 登录账号锁定（决策 D4：连续失败 5 次锁 15 分钟）
--      users.failed_attempts / users.locked_until
--   2) app_settings 补 RLS（阶段 B 收尾）
--      此前 app_settings 是豁免表（靠每个查询显式带 organization_id），
--      现 FORCE RLS，改为数据库层强制的机构隔离，杜绝误用全局 sql 池读到别家设置。
-- ===============================================================

-- ---------------------------------------------------------------
-- 1) 登录账号锁定
-- ---------------------------------------------------------------
ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until timestamptz NULL;

-- 说明：failed_attempts 记录连续失败次数；locked_until 非空且 > now() 即锁定。
--       登录成功清零；达到上限 5 次时置 locked_until = now()+15min 并清零计数（解锁后从 0 重算）。

-- ---------------------------------------------------------------
-- 2) app_settings 补 RLS
--    app_settings.organization_id 为 NOT NULL，策略与 visits/prescriptions 等一致：
--      ROOT（企业账号）跨机构读写，诊所账号仅本机构，未设置 fail-closed。
-- ---------------------------------------------------------------
ALTER TABLE app_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS app_settings_rls_select ON app_settings;
CREATE POLICY app_settings_rls_select ON app_settings FOR SELECT
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS app_settings_rls_insert ON app_settings;
CREATE POLICY app_settings_rls_insert ON app_settings FOR INSERT
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS app_settings_rls_update ON app_settings;
CREATE POLICY app_settings_rls_update ON app_settings FOR UPDATE
  USING ( rls_is_root() OR organization_id = rls_effective_org() )
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS app_settings_rls_delete ON app_settings;
CREATE POLICY app_settings_rls_delete ON app_settings FOR DELETE
  USING ( rls_is_root() OR organization_id = rls_effective_org() );
