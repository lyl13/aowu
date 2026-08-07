-- ===============================================================
-- 015.1 财务快照 RLS 修复 · pricing_policy_version INSERT 权限
-- 目的：修复诊所「销售倍率覆盖规则」无法创建的问题。
--
-- 背景（V3.1.1 财务模型）：
--   pricing_policy_version 用于保存计价规则版本：
--     organization_id IS NULL         → 企业默认规则（企业维护）
--     organization_id = 某诊所ID       → 该诊所覆盖规则（诊所维护销售倍率）
--  患者价格 = 结算价 × 诊所倍率，诊所需能创建自己的 organization override。
--
-- 原 015 设计错误：
--   ppv_insert WITH CHECK ( rls_is_root() )  → 仅企业 ROOT 可建，诊所报 42501。
--
-- 本次修复（仅改 INSERT 策略）：
--   WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() )
--   允许：
--     ✅ 企业 ROOT 创建企业默认规则（organization_id IS NULL）
--     ✅ 诊所管理员创建自己的倍率覆盖（organization_id = 当前机构ID）
--   禁止：
--     ❌ 诊所创建 organization_id IS NULL 的企业规则
--     ❌ 诊所创建其他机构的规则
--
-- 不修改：
--   - 014 表结构
--   - 015 其它 RLS 策略
--   - SELECT（rls_is_root() OR organization_id = rls_effective_org() OR organization_id IS NULL）保持不变
--   - UPDATE/DELETE（仍保持 ROOT 控制）
--
-- 幂等：DROP POLICY IF EXISTS + CREATE POLICY，migrate.ts 单文件事务。
-- ===============================================================

DROP POLICY IF EXISTS ppv_insert ON pricing_policy_version;
CREATE POLICY ppv_insert ON pricing_policy_version FOR INSERT
  WITH CHECK ( rls_is_root()
            OR organization_id = rls_effective_org() );
