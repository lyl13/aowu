-- ===============================================================
-- 028 人工交接状态 + 作废财务口径对齐
-- 职责：
--   1. processing_orders.status 新增 pending_handover / handover_completed
--   2. processing_orders 新增 handover_at / handover_note 字段
--   3. v_prescription_effective_finance 排除 VOIDED 快照
--
-- 前置：001~027 已应用。
-- 幂等：ALTER TABLE IF NOT EXISTS / DROP + ADD CONSTRAINT / CREATE OR REPLACE VIEW。
-- 不修改旧迁移，不删除合法历史状态，不修改快照金额列。
-- 不改变视图列名、列顺序、数据类型。
-- ===============================================================

-- ===============================================================
-- 1) 扩展 processing_orders 状态 CHECK 约束
--    V1 新增两个人工交接状态；原有 7 个状态保持不变。
--    submitted 保留兼容历史数据，V1 无路由可达。
-- ===============================================================
DO $do$
BEGIN
  -- 删除旧约束（名称可能因历史原因不同，使用 IF EXISTS）
  ALTER TABLE processing_orders DROP CONSTRAINT IF EXISTS processing_orders_status_check;
  -- 重建约束，新增 pending_handover / handover_completed
  ALTER TABLE processing_orders ADD CONSTRAINT processing_orders_status_check
    CHECK (status IN (
      'cooling',
      'awaiting_confirmation',
      'suspended',
      'suspended_final',
      'pending_handover',
      'handover_completed',
      'submitted',
      'submission_failed',
      'cancelled'
    ));
END $do$;

-- ===============================================================
-- 2) processing_orders 新增人工交接待补字段
--    handover_at: 标记交接完成时间
--    handover_note: 操作备注
--    均为可空，不影响存量数据。
-- ===============================================================
ALTER TABLE processing_orders ADD COLUMN IF NOT EXISTS handover_at timestamptz;
ALTER TABLE processing_orders ADD COLUMN IF NOT EXISTS handover_note text;

-- ===============================================================
-- 3) v_prescription_effective_finance 排除 VOIDED
--    视图列名、列序、数据类型与原 019 迁移完全一致，
--    仅 WHERE 子句增加 s.status != 'VOIDED' 过滤已作废处方。
-- ===============================================================
CREATE OR REPLACE VIEW v_prescription_effective_finance
WITH (security_invoker = true)
AS
SELECT
  s.prescription_id,
  s.organization_id,
  s.policy_version_id,
  s.frozen_at,
  s.status,
  s.data_quality_level,
  s.drug_patient_total,
  s.drug_org_total,
  s.fee_patient_total,
  s.fee_org_total,
  s.patient_total,
  s.org_total,
  s.margin,
  s.margin_flag,
  COALESCE(adj.approved_patient_delta, 0) AS adjustment_patient_total,
  COALESCE(adj.approved_org_delta,     0) AS adjustment_org_total,
  (s.patient_total + COALESCE(adj.approved_patient_delta, 0)) AS effective_patient_total,
  (s.org_total     + COALESCE(adj.approved_org_delta,     0)) AS effective_org_total,
  ( (s.patient_total + COALESCE(adj.approved_patient_delta, 0))
    - (s.org_total   + COALESCE(adj.approved_org_delta,     0)) ) AS effective_margin
FROM prescription_finance_snapshot s
LEFT JOIN (
  SELECT
    snapshot_id,
    SUM(patient_delta) FILTER (WHERE status = 'approved') AS approved_patient_delta,
    SUM(org_delta)     FILTER (WHERE status = 'approved') AS approved_org_delta
  FROM finance_adjustment
  GROUP BY snapshot_id
) adj ON adj.snapshot_id = s.prescription_id
WHERE s.status != 'VOIDED';