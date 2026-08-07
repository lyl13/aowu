-- ===============================================================
-- 015 财务快照模块 · RLS 行级隔离
-- 依据《015 财务快照 RLS 实施设计（已确认）》冻结设计。
-- 沿用既有 rls_is_root() / rls_effective_org()（009/010/011 已建，不重建）。
-- 职责：仅为 014 财务表施加行级隔离策略。
-- 不新增字段、不修改 014、不实现 016 不可变逻辑、不建业务字段。
-- 幂等：ENABLE/FORCE + DROP POLICY IF EXISTS + CREATE POLICY。
-- migrate.ts 单文件事务。
-- ===============================================================
-- 设计说明（不改变 015 结构）
-- ---------------------------------------------------------------
-- 1) 子表 FORCE RLS 保持：
--    prescription_finance_snapshot_item / _fee / finance_snapshot_event /
--    settlement_batch_items —— 均为 FORCE ROW LEVEL SECURITY，经父表 EXISTS 派生 org。
-- 2) 子表 INSERT 依赖父表已存在：
--    由 finance-snapshot service 保证顺序 head → item → fee （先写头再写明细）。
-- 3) FORCE RLS 前提：
--    所有业务连接必须经 requestDb 设置 app.org_id / app.user_role；
--    禁止业务查询使用绕过 RLS 的 owner 权限。
-- 4) 不在本次 RLS 处理不可变：
--    以下留给 016：
--      - pricing_policy_version 禁 UPDATE/DELETE
--      - finance_adjustment 禁 DELETE，UPDATE 白名单
--      - snapshot 金额 / 明细不可修改
-- ===============================================================
-- ===============================================================

-- ===============================================================
-- 1) prescription_finance_snapshot —— 快照头（有 org 列，直接隔离）
-- {
--   organization_id NOT NULL
-- }
-- ===============================================================
ALTER TABLE prescription_finance_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE prescription_finance_snapshot FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pfs_head_select ON prescription_finance_snapshot;
CREATE POLICY pfs_head_select ON prescription_finance_snapshot FOR SELECT
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS pfs_head_insert ON prescription_finance_snapshot;
CREATE POLICY pfs_head_insert ON prescription_finance_snapshot FOR INSERT
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS pfs_head_update ON prescription_finance_snapshot;
CREATE POLICY pfs_head_update ON prescription_finance_snapshot FOR UPDATE
  USING ( rls_is_root() OR organization_id = rls_effective_org() )
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS pfs_head_delete ON prescription_finance_snapshot;
CREATE POLICY pfs_head_delete ON prescription_finance_snapshot FOR DELETE
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

-- ===============================================================
-- 2) prescription_finance_snapshot_item —— 药品明细（无 org 列，经父快照派生）
-- ===============================================================
ALTER TABLE prescription_finance_snapshot_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE prescription_finance_snapshot_item FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pfs_item_select ON prescription_finance_snapshot_item;
CREATE POLICY pfs_item_select ON prescription_finance_snapshot_item FOR SELECT
  USING ( EXISTS (
    SELECT 1 FROM prescription_finance_snapshot pf
    WHERE pf.prescription_id = snapshot_id
      AND ( rls_is_root() OR pf.organization_id = rls_effective_org() )
  ));

DROP POLICY IF EXISTS pfs_item_insert ON prescription_finance_snapshot_item;
CREATE POLICY pfs_item_insert ON prescription_finance_snapshot_item FOR INSERT
  WITH CHECK ( EXISTS (
    SELECT 1 FROM prescription_finance_snapshot pf
    WHERE pf.prescription_id = snapshot_id
      AND ( rls_is_root() OR pf.organization_id = rls_effective_org() )
  ));

DROP POLICY IF EXISTS pfs_item_update ON prescription_finance_snapshot_item;
CREATE POLICY pfs_item_update ON prescription_finance_snapshot_item FOR UPDATE
  USING ( EXISTS (
    SELECT 1 FROM prescription_finance_snapshot pf
    WHERE pf.prescription_id = snapshot_id
      AND ( rls_is_root() OR pf.organization_id = rls_effective_org() )
  ))
  WITH CHECK ( EXISTS (
    SELECT 1 FROM prescription_finance_snapshot pf
    WHERE pf.prescription_id = snapshot_id
      AND ( rls_is_root() OR pf.organization_id = rls_effective_org() )
  ));

DROP POLICY IF EXISTS pfs_item_delete ON prescription_finance_snapshot_item;
CREATE POLICY pfs_item_delete ON prescription_finance_snapshot_item FOR DELETE
  USING ( EXISTS (
    SELECT 1 FROM prescription_finance_snapshot pf
    WHERE pf.prescription_id = snapshot_id
      AND ( rls_is_root() OR pf.organization_id = rls_effective_org() )
  ));

-- ===============================================================
-- 3) prescription_finance_snapshot_fee —— 费用明细（无 org 列，经父快照派生）
-- ===============================================================
ALTER TABLE prescription_finance_snapshot_fee ENABLE ROW LEVEL SECURITY;
ALTER TABLE prescription_finance_snapshot_fee FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pfs_fee_select ON prescription_finance_snapshot_fee;
CREATE POLICY pfs_fee_select ON prescription_finance_snapshot_fee FOR SELECT
  USING ( EXISTS (
    SELECT 1 FROM prescription_finance_snapshot pf
    WHERE pf.prescription_id = snapshot_id
      AND ( rls_is_root() OR pf.organization_id = rls_effective_org() )
  ));

DROP POLICY IF EXISTS pfs_fee_insert ON prescription_finance_snapshot_fee;
CREATE POLICY pfs_fee_insert ON prescription_finance_snapshot_fee FOR INSERT
  WITH CHECK ( EXISTS (
    SELECT 1 FROM prescription_finance_snapshot pf
    WHERE pf.prescription_id = snapshot_id
      AND ( rls_is_root() OR pf.organization_id = rls_effective_org() )
  ));

DROP POLICY IF EXISTS pfs_fee_update ON prescription_finance_snapshot_fee;
CREATE POLICY pfs_fee_update ON prescription_finance_snapshot_fee FOR UPDATE
  USING ( EXISTS (
    SELECT 1 FROM prescription_finance_snapshot pf
    WHERE pf.prescription_id = snapshot_id
      AND ( rls_is_root() OR pf.organization_id = rls_effective_org() )
  ))
  WITH CHECK ( EXISTS (
    SELECT 1 FROM prescription_finance_snapshot pf
    WHERE pf.prescription_id = snapshot_id
      AND ( rls_is_root() OR pf.organization_id = rls_effective_org() )
  ));

DROP POLICY IF EXISTS pfs_fee_delete ON prescription_finance_snapshot_fee;
CREATE POLICY pfs_fee_delete ON prescription_finance_snapshot_fee FOR DELETE
  USING ( EXISTS (
    SELECT 1 FROM prescription_finance_snapshot pf
    WHERE pf.prescription_id = snapshot_id
      AND ( rls_is_root() OR pf.organization_id = rls_effective_org() )
  ));

-- ===============================================================
-- 4) finance_snapshot_event —— 快照生命周期事件（无 org 列，经父快照派生）
-- ===============================================================
ALTER TABLE finance_snapshot_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_snapshot_event FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS fse_select ON finance_snapshot_event;
CREATE POLICY fse_select ON finance_snapshot_event FOR SELECT
  USING ( EXISTS (
    SELECT 1 FROM prescription_finance_snapshot pf
    WHERE pf.prescription_id = snapshot_id
      AND ( rls_is_root() OR pf.organization_id = rls_effective_org() )
  ));

DROP POLICY IF EXISTS fse_insert ON finance_snapshot_event;
CREATE POLICY fse_insert ON finance_snapshot_event FOR INSERT
  WITH CHECK ( EXISTS (
    SELECT 1 FROM prescription_finance_snapshot pf
    WHERE pf.prescription_id = snapshot_id
      AND ( rls_is_root() OR pf.organization_id = rls_effective_org() )
  ));

-- finance_snapshot_event 为追加写审计，无 UPDATE / DELETE 策略（默认拒绝 + 016兜底）。

-- ===============================================================
-- 5) finance_adjustment —— 调整单（有 org 列，直接隔离）
-- {
--   organization_id NOT NULL
-- }
-- ===============================================================
ALTER TABLE finance_adjustment ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_adjustment FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS fa_select ON finance_adjustment;
CREATE POLICY fa_select ON finance_adjustment FOR SELECT
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS fa_insert ON finance_adjustment;
CREATE POLICY fa_insert ON finance_adjustment FOR INSERT
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS fa_update ON finance_adjustment;
CREATE POLICY fa_update ON finance_adjustment FOR UPDATE
  USING ( rls_is_root() OR organization_id = rls_effective_org() )
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS fa_delete ON finance_adjustment;
CREATE POLICY fa_delete ON finance_adjustment FOR DELETE
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

-- ===============================================================
-- 6) settlement_batch —— 结算批次（有 org 列，直接隔离）
-- {
--   organization_id NOT NULL
-- }
-- ===============================================================
ALTER TABLE settlement_batch ENABLE ROW LEVEL SECURITY;
ALTER TABLE settlement_batch FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sb_select ON settlement_batch;
CREATE POLICY sb_select ON settlement_batch FOR SELECT
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS sb_insert ON settlement_batch;
CREATE POLICY sb_insert ON settlement_batch FOR INSERT
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS sb_update ON settlement_batch;
CREATE POLICY sb_update ON settlement_batch FOR UPDATE
  USING ( rls_is_root() OR organization_id = rls_effective_org() )
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS sb_delete ON settlement_batch;
CREATE POLICY sb_delete ON settlement_batch FOR DELETE
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

-- ===============================================================
-- 7) settlement_batch_items —— 批次行（无 org 列，经父批次派生）
-- ===============================================================
ALTER TABLE settlement_batch_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE settlement_batch_items FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sbi_select ON settlement_batch_items;
CREATE POLICY sbi_select ON settlement_batch_items FOR SELECT
  USING ( EXISTS (
    SELECT 1 FROM settlement_batch sb
    WHERE sb.id = batch_id
      AND ( rls_is_root() OR sb.organization_id = rls_effective_org() )
  ));

DROP POLICY IF EXISTS sbi_insert ON settlement_batch_items;
CREATE POLICY sbi_insert ON settlement_batch_items FOR INSERT
  WITH CHECK ( EXISTS (
    SELECT 1 FROM settlement_batch sb
    WHERE sb.id = batch_id
      AND ( rls_is_root() OR sb.organization_id = rls_effective_org() )
  ));

DROP POLICY IF EXISTS sbi_update ON settlement_batch_items;
CREATE POLICY sbi_update ON settlement_batch_items FOR UPDATE
  USING ( EXISTS (
    SELECT 1 FROM settlement_batch sb
    WHERE sb.id = batch_id
      AND ( rls_is_root() OR sb.organization_id = rls_effective_org() )
  ))
  WITH CHECK ( EXISTS (
    SELECT 1 FROM settlement_batch sb
    WHERE sb.id = batch_id
      AND ( rls_is_root() OR sb.organization_id = rls_effective_org() )
  ));

DROP POLICY IF EXISTS sbi_delete ON settlement_batch_items;
CREATE POLICY sbi_delete ON settlement_batch_items FOR DELETE
  USING ( EXISTS (
    SELECT 1 FROM settlement_batch sb
    WHERE sb.id = batch_id
      AND ( rls_is_root() OR sb.organization_id = rls_effective_org() )
  ));

-- ===============================================================
-- 8) finance_operation_log —— 财务操作日志（有 org 列，直接隔离；审计只读）
-- {
--   organization_id NOT NULL
-- }
-- ===============================================================
ALTER TABLE finance_operation_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_operation_log FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS fol_select ON finance_operation_log;
CREATE POLICY fol_select ON finance_operation_log FOR SELECT
  USING ( rls_is_root() OR organization_id = rls_effective_org() );

DROP POLICY IF EXISTS fol_insert ON finance_operation_log;
CREATE POLICY fol_insert ON finance_operation_log FOR INSERT
  WITH CHECK ( rls_is_root() OR organization_id = rls_effective_org() );

-- finance_operation_log 为审计日志：无 UPDATE / DELETE 策略（默认拒绝 + 016兜底）。

-- ===============================================================
-- 9) pricing_policy_version —— 计价规则版本（org 可空）
-- {
--   organization_id NULL = 企业默认版本
--   SELECT: root OR 本机构 OR 企业默认行(NULL) —— 诊所计价兜底需能读 NULL 行
--   INSERT/UPDATE/DELETE: 仅 root
-- }
-- ===============================================================
ALTER TABLE pricing_policy_version ENABLE ROW LEVEL SECURITY;
ALTER TABLE pricing_policy_version FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ppv_select ON pricing_policy_version;
CREATE POLICY ppv_select ON pricing_policy_version FOR SELECT
  USING ( rls_is_root()
       OR organization_id = rls_effective_org()
       OR organization_id IS NULL );

DROP POLICY IF EXISTS ppv_insert ON pricing_policy_version;
CREATE POLICY ppv_insert ON pricing_policy_version FOR INSERT
  WITH CHECK ( rls_is_root() );

DROP POLICY IF EXISTS ppv_update ON pricing_policy_version;
CREATE POLICY ppv_update ON pricing_policy_version FOR UPDATE
  USING ( rls_is_root() )
  WITH CHECK ( rls_is_root() );

DROP POLICY IF EXISTS ppv_delete ON pricing_policy_version;
CREATE POLICY ppv_delete ON pricing_policy_version FOR DELETE
  USING ( rls_is_root() );
