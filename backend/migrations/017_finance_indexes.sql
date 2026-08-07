-- ===============================================================
-- 017 财务快照模块 · 查询索引（300 家 × 百万处方规模）
-- 依据《财务快照模块 Migration 实施方案》第 7 节 + 014.2 最终冻结建表（014 已建表/主外键/唯一约束）。
-- 职责：为既有财务查询路径 / 聚合 / 审计 / 回溯补齐索引，不触碰任何表结构与既有约束。
--
-- 设计原则（与 014 现有约束对齐，避免重复与低基数索引）：
--   · 014 已存在：pricing_policy_version (org,version_no)/(org,effective_from) 两个 UNIQUE 约束索引
--                （UNIQUE NULLS NOT DISTINCT）。B-tree 可反向扫描，已覆盖
--                「≤ 接诊时刻取最近版本」(ORDER BY effective_from DESC LIMIT 1)，无需再建重复 DESC 索引。
--   · 014 已存在：_item PK(snapshot_id,seq) / _fee PK(snapshot_id,seq)+UNIQUE(snapshot_id,fee_type)
--                / batch_items PK(batch_id,snapshot_id)，按快照取明细均已覆盖。
--   · 本文件只补「014 约束未覆盖」的检索列：机构×时间范围、机构×状态×最近、
--                按药品回溯、净额聚合、批处理过滤、审计时间、目标回溯。
--   · 状态类低基数列（如 status）不做独立单列索引；并入「机构/时间」复合前导，在过滤实际生效处建立。
--   · FK 列不会自动创建索引；仅针对实际 JOIN、过滤、聚合查询建立索引。
--
-- 幂等：全程 CREATE INDEX IF NOT EXISTS。migrate.ts 单文件事务。
-- 不影响 014 / 015 / 015a / 016。
-- ===============================================================

-- ===============================================================
-- 1) prescription_finance_snapshot —— 快照头
--    · 机构×时间范围（批次生成、统计主路径），frozen_at DESC 匹配「最近优先」扫描
--    · 机构×状态×最近有效快照（诊所查询 ACTIVE 最近快照）
--    · policy_version JOIN 查找
--    （status 独立低基数列不做单列索引，并入机构×状态×时间复合索引。）
-- ===============================================================
CREATE INDEX IF NOT EXISTS idx_snapshot_org_frozen
  ON prescription_finance_snapshot (organization_id, frozen_at DESC);

CREATE INDEX IF NOT EXISTS idx_snapshot_org_status_time
  ON prescription_finance_snapshot (organization_id, status, frozen_at DESC);

CREATE INDEX IF NOT EXISTS idx_snapshot_policy_version
  ON prescription_finance_snapshot (policy_version_id);

-- ===============================================================
-- 2) prescription_finance_snapshot_item —— 快照明细
--    · 按药品回溯（对账 / 药耗统计 / 审计），(drug_id, snapshot_id) 前导 drug_id 聚类同药历史
--    · 按快照取明细 (snapshot_id, seq) 已是 014 PK，不再重复
-- ===============================================================
CREATE INDEX IF NOT EXISTS idx_item_drug_snapshot
  ON prescription_finance_snapshot_item (drug_id, snapshot_id);

-- ===============================================================
-- 3) prescription_finance_snapshot_fee —— 费用明细
--    · 按快照取明细 (snapshot_id, seq) 已是 014 PK
--    · (snapshot_id, fee_type) 已是 014 UNIQUE
--    · 本文件无需新增
-- ===============================================================
-- 无

-- ===============================================================
-- 4) finance_snapshot_event —— 生命周期事件（审计）
--    · 状态机审计：按快照按时间线 (snapshot_id, created_at)
-- ===============================================================
CREATE INDEX IF NOT EXISTS idx_event_snapshot_created
  ON finance_snapshot_event (snapshot_id, created_at);

-- ===============================================================
-- 5) finance_adjustment —— 调整单
--    · 净额聚合 / 批次调整过滤：按快照 + 状态 (snapshot_id, status)
--    · 机构审计列表：按机构 + 时间 (organization_id, created_at)
--    · 按处方回溯 / JOIN：prescription_id
--    （status 独立低基数列不做单列索引，已在 snapshot_id + status 复合中协同。）
-- ===============================================================
CREATE INDEX IF NOT EXISTS idx_adjustment_snapshot_status
  ON finance_adjustment (snapshot_id, status);

CREATE INDEX IF NOT EXISTS idx_adjustment_org_created
  ON finance_adjustment (organization_id, created_at);

CREATE INDEX IF NOT EXISTS idx_adjustment_prescription
  ON finance_adjustment (prescription_id);

-- ===============================================================
-- 6) settlement_batch —— 批次头
--    · 机构×结算期间过滤 (organization_id, period_month)
--    （批次表行数少（机构×月一条），status 低基数无需单列索引。）
-- ===============================================================
CREATE INDEX IF NOT EXISTS idx_batch_org_period
  ON settlement_batch (organization_id, period_month);

-- ===============================================================
-- 7) settlement_batch_items —— 批次行
--    · (batch_id, snapshot_id) 已是 014 PK
--    · 反向：某处方出现在哪些批次 (snapshot_id) —— 审查报告 C4
-- ===============================================================
CREATE INDEX IF NOT EXISTS idx_batch_items_snapshot
  ON settlement_batch_items (snapshot_id);

-- ===============================================================
-- 8) finance_operation_log —— 财务操作日志（审计）
--    · 全局审计时间 (created_at)
--    · 机构×审计时间 (organization_id, created_at)
--    · 按目标实体回溯 (target_type, target_id)
-- ===============================================================
CREATE INDEX IF NOT EXISTS idx_operation_log_created
  ON finance_operation_log (created_at);

CREATE INDEX IF NOT EXISTS idx_operation_log_org_created
  ON finance_operation_log (organization_id, created_at);

CREATE INDEX IF NOT EXISTS idx_operation_log_target
  ON finance_operation_log (target_type, target_id);

-- ===============================================================
-- 9) pricing_policy_version —— 计价规则版本
--    · 「≤ 接诊时刻取最近版本」由 014 UNIQUE NULLS NOT DISTINCT (org, effective_from)
--      （B-tree 可反向扫描 ORDER BY effective_from DESC LIMIT 1）覆盖，本文件不再重复建索引。
-- ===============================================================
-- 无
