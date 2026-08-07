-- ===============================================================
-- 019 财务快照模块 · 衍生只读视图 v_prescription_effective_finance
-- 依据《处方财务快照系统设计 V3.1.1》（C8，保持不变）+ 《V2 C6 净额口径》。
-- 职责：统一导出「每单有效两线总额 + 毛差」，作为企业对账 / 诊所利润 / 患者应收的
--       唯一只读口径，避免多处查询各写一套、口径漂移。
--
-- 核心设计（继承既有冻结设计，本视图不新增任何财务口径 / 状态 / 模型）：
--   · 净额口径（V2 C6 / V3 C8 写死）：
--       effective_patient_total = snapshot.patient_total + Σ(approved.patient_delta)
--       effective_org_total     = snapshot.org_total     + Σ(approved.org_delta)
--       effective_margin        = effective_patient_total − effective_org_total（可负）
--       margin_flag             = 快照自身 margin_flag（派生视图不重算毛差方向）
--   · 只统计 status='approved' 的调整单；pending / rejected / cancelled **不计**入有效净额
--     （设计明确：未审批不得影响本视图一致性）。
--   · 事实源不变：仍以 prescription_finance_snapshot + finance_adjustment 为准，
--     不读 pricing_policy_version 重算金额、不 join prescription_items / drugs。
--   · 安全（WITH (security_invoker = true)）：
--       - 底层表权限检查以「实际调用者」身份评估（PG15+ 特性，PG17 原生支持，无需替代方案）；
--       - 行级隔离仍由底层表 FORCE ROW LEVEL SECURITY 依据会话 app.org_id 强制执行
--         （enterprise ROOT 全量、诊所本机构），不因 security_invoker 而削弱；
--       - DB owner（herbal）为 FORCE RLS 目标：FORCE 强制 owner 也不能绕过行级过滤，
--         杜绝「owner 绕过 RLS」；本部署以 owner 连接属于既定安全设计（见下注释）。
--       - 若未来开放只读报表/分析账号直连本视图：除 GRANT SELECT 于视图外，还须对该账号
--         GRANT SELECT(底层表 prescription_finance_snapshot、finance_adjustment) 及其所在
--         schema 的 USAGE，并确保会话正确设置 app.org_id，否则权限不足或 RLS fail-closed。
--   · 性能：快照侧命中 idx_snapshot_org_*；调整侧依赖 idx_adjustment_snapshot_status
--     (snapshot_id, status) 支撑按快照分组 + approved 过滤。

-- 幂等：CREATE OR REPLACE VIEW（可重复执行）。migrate.ts 单文件事务。
-- 依赖 014（基表）→ 017（索引）→ 018（回填参考），不触碰 015 RLS / 016 Trigger / 财务口径。
-- ===============================================================

CREATE OR REPLACE VIEW v_prescription_effective_finance
WITH (security_invoker = true)
AS
SELECT
  -- ============ 快照事实（复制快照自身字段，不回表 / 不重算） ============
  s.prescription_id,
  s.organization_id,
  s.policy_version_id,                 -- 仅追溯引用，不参与任何重算
  s.frozen_at,
  s.status,
  s.data_quality_level,                -- 原 V3 accuracy_level（014 已更名）

  -- 快照两线分解
  s.drug_patient_total,
  s.drug_org_total,
  s.fee_patient_total,
  s.fee_org_total,

  -- 快照两线总额 + 毛差（事实源）
  s.patient_total,
  s.org_total,
  s.margin,
  s.margin_flag,                       -- 快照自身毛差方向（派生视图不重算）

  -- ============ 已批准的调整合计（pending/rejected/cancelled 不计） ============
  COALESCE(adj.approved_patient_delta, 0) AS adjustment_patient_total,
  COALESCE(adj.approved_org_delta,     0) AS adjustment_org_total,

  -- ============ 有效净额（对账 / 利润 / 患者应收统一走这里） ============
  (s.patient_total + COALESCE(adj.approved_patient_delta, 0)) AS effective_patient_total,
  (s.org_total     + COALESCE(adj.approved_org_delta,     0)) AS effective_org_total,
  ( (s.patient_total + COALESCE(adj.approved_patient_delta, 0))
    - (s.org_total   + COALESCE(adj.approved_org_delta,     0)) ) AS effective_margin

FROM prescription_finance_snapshot s
LEFT JOIN (
  -- 每张快照的已批准调整净额（带符号）。分布键 snapshot_id 命中 idx_adjustment_snapshot_status。
  SELECT
    snapshot_id,
    SUM(patient_delta) FILTER (WHERE status = 'approved') AS approved_patient_delta,
    SUM(org_delta)     FILTER (WHERE status = 'approved') AS approved_org_delta
  FROM finance_adjustment
  GROUP BY snapshot_id
) adj ON adj.snapshot_id = s.prescription_id;

-- ===============================================================
-- 说明注释（审计 / 口径可追溯）
-- ===============================================================
COMMENT ON VIEW v_prescription_effective_finance IS
  '处方有效财务净额视图（只读）。effective_patient_total = snapshot.patient_total + Σ(approved patient_delta)；'
  'effective_org_total = snapshot.org_total + Σ(approved org_delta)；effective_margin = 两者之差（可负）。'
  '只统计 status=approved 的调整单，pending/rejected/cancelled 不计入有效净额。'
  'margin_flag 取快照自身方向，不因调整重算。金额一律来自快照与调整自身字段，不回查计价版本/主档重算。';
