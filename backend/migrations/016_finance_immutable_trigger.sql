-- ===============================================================
-- 016 财务快照模块 · 不可变保护 Trigger（财务事实不可变）
-- 依据《财务快照模块 Migration 实施方案》第 6 节 + V3.1.1 冻结设计 + 016 审查意见。
-- 职责：阻止对「财务事实」金额列 / 关键列的 UPDATE 与 DELETE，
--       仅放行各表明确允许的状态 / 审批列。
--
-- 审查落实（M16-1 ~ M16-5）：
--   M16-1: finance_adjustment 触发器只做「字段不可变」，不做状态机；
--          状态流转（pending→approved/rejected/cancelled）由业务层控制；
--          审批字段修改仅允许业务审批 service 调用，不由 trigger 实现。
--   M16-2: 通用 jsonb 比对 + 注释：新增财务字段必须同步更新 allowlist，
--          否则默认禁止修改（禁止借新增字段绕过不可变保护）。
--   M16-3: finance_snapshot_event / finance_operation_log 为永久追加审计，
--          不提供 UPDATE / DELETE。
--   M16-4: RAISE EXCEPTION 使用统一 SQLSTATE（F0001 / F0002），
--          前缀 F = Finance immutable/Frozen namespace，
--          用于 backend 识别财务不可变错误。
--   M16-5: settlement_batch_items 全字段不可修改（014.2 定义写入即冻结）。
--
-- 不触碰：014 表结构 / 015 RLS / 财务口径 / snapshot 模型。
-- 不触碰 settlement_batch 头（其 status 等允许变化，保留 touch_updated_at）。
-- 幂等：CREATE OR REPLACE FUNCTION + DROP TRIGGER IF EXISTS + CREATE TRIGGER。
-- migrate.ts 单文件事务。
-- ===============================================================

-- ===============================================================
-- 0) 核心守卫函数
--    通过 TG_TABLE_NAME 定位 allowlist（放行 UPDATE 的列集合）。
--      allow = []        ：该表任一列 UPDATE 都拒绝
--      allow = 非空数组   ：仅数组内列可 UPDATE（其余列变更即 RAISE）
--      allow = NULL      ：完全禁止 UPDATE（整行有变即 RAISE）
--    DELETE：一律拒绝（财务事实不可删；另有 RESTRICT 外键兜底）
--
--    统一 SQLSTATE：
--      F0001 : DELETE 不可变违规
--      F0002 : UPDATE 字段不可变违规 / 非 UPDATE 操作防御
--    前缀 F = Finance immutable/Frozen namespace，
--    用于 backend 识别财务不可变错误。
--
--    ⚠️ 新增财务字段必须同步更新下方对应 allowlist，否则默认禁止修改，
--       避免借新增字段绕过不可变保护（M16-2）。
-- ===============================================================
CREATE OR REPLACE FUNCTION finance_immutable_guard()
RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  allow text[];
  jn jsonb;
  jo jsonb;
  k   text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'finance immutable: DELETE not allowed on %.%',
      TG_TABLE_SCHEMA, TG_TABLE_NAME
      USING ERRCODE = 'F0001';
  ELSIF TG_OP <> 'UPDATE' THEN
    -- 防御：若未来误把本函数挂到触发 INSERT / TRUNCATE 等的触发器上，
    -- 直接拒绝，避免产生未知行为（统一归为不可变/仅追加类错误）。
    RAISE EXCEPTION 'finance immutable: unsupported % on %.%',
      TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
      USING ERRCODE = 'F0002';
  END IF;

  -- UPDATE only —— 按表取 allowlist
  SELECT CASE TG_TABLE_NAME
    WHEN 'prescription_finance_snapshot' THEN
      ARRAY['status','data_quality_level']::text[]
    WHEN 'prescription_finance_snapshot_item' THEN
      ARRAY[]::text[]
    WHEN 'prescription_finance_snapshot_fee' THEN
      ARRAY[]::text[]
    WHEN 'finance_adjustment' THEN
      ARRAY['status','approved_by','approved_at',
            'rejected_by','rejected_at','reject_reason',
            'cancelled_by','cancelled_at']::text[]
    ELSE NULL::text[]
  END INTO allow;

  jo := to_jsonb(OLD);
  jn := to_jsonb(NEW);

  -- allow = NULL：财务追加类 / 建后不可改类表，禁止任何列变更
  IF allow IS NULL THEN
    IF jn IS DISTINCT FROM jo THEN
      RAISE EXCEPTION 'finance immutable: UPDATE not allowed on table %',
        TG_TABLE_NAME
        USING ERRCODE = 'F0002';
    END IF;
    RETURN NEW;
  END IF;

  -- 逐列比对：allowlist 之外任一列有变更即拒绝
  FOR k IN SELECT jsonb_object_keys(jo)
  LOOP
    IF k = ANY(allow) THEN
      CONTINUE;
    END IF;
    IF jn->k IS DISTINCT FROM jo->k THEN
      RAISE EXCEPTION 'immutable column: %.%', TG_TABLE_NAME, k
        USING ERRCODE = 'F0002';
    END IF;
  END LOOP;

  RETURN NEW;
END;
$fn$;

-- ===============================================================
-- 1) prescription_finance_snapshot —— 快照头
--    金额列( *_total / margin / margin_flag 等)不可改；仅放行 status / data_quality_level
-- ===============================================================
DROP TRIGGER IF EXISTS trg_snapshot_immutable ON prescription_finance_snapshot;
CREATE TRIGGER trg_snapshot_immutable
  BEFORE UPDATE OR DELETE ON prescription_finance_snapshot
  FOR EACH ROW EXECUTE FUNCTION finance_immutable_guard();

-- ===============================================================
-- 2) prescription_finance_snapshot_item —— 药品明细（全部列不可改）
-- ===============================================================
DROP TRIGGER IF EXISTS trg_snapshot_item_immutable ON prescription_finance_snapshot_item;
CREATE TRIGGER trg_snapshot_item_immutable
  BEFORE UPDATE OR DELETE ON prescription_finance_snapshot_item
  FOR EACH ROW EXECUTE FUNCTION finance_immutable_guard();

-- ===============================================================
-- 3) prescription_finance_snapshot_fee —— 费用明细（全部金额/单价/数量列不可改）
-- ===============================================================
DROP TRIGGER IF EXISTS trg_snapshot_fee_immutable ON prescription_finance_snapshot_fee;
CREATE TRIGGER trg_snapshot_fee_immutable
  BEFORE UPDATE OR DELETE ON prescription_finance_snapshot_fee
  FOR EACH ROW EXECUTE FUNCTION finance_immutable_guard();

-- ===============================================================
-- 4) finance_snapshot_event —— 生命周期事件（永久追加审计，不提供 UPDATE/DELETE）M16-3
-- ===============================================================
DROP TRIGGER IF EXISTS trg_event_immutable ON finance_snapshot_event;
CREATE TRIGGER trg_event_immutable
  BEFORE UPDATE OR DELETE ON finance_snapshot_event
  FOR EACH ROW EXECUTE FUNCTION finance_immutable_guard();

-- ===============================================================
-- 5) finance_adjustment —— 调整单
--    只做字段不可变：禁止改 patient_delta / org_delta / type / adjustment_no 等；
--    放行 status + 审批字段。
--    M16-1：状态流转（pending→approved/rejected/cancelled）由业务层控制，
--           本触发器不实现状态机，仅保证「字段不可变」。
--    审批字段（approved_by/at、rejected_by/at、cancelled_by/at 等）的修改
--           仅允许业务审批 service 调用，由业务层负责权限与状态一致性校验。
-- ===============================================================
DROP TRIGGER IF EXISTS trg_adjustment_immutable ON finance_adjustment;
CREATE TRIGGER trg_adjustment_immutable
  BEFORE UPDATE OR DELETE ON finance_adjustment
  FOR EACH ROW EXECUTE FUNCTION finance_immutable_guard();

-- ===============================================================
-- 6) settlement_batch_items —— 批次行（M16-5：全字段不可修改，写入即冻结）
-- ===============================================================
DROP TRIGGER IF EXISTS trg_batch_item_immutable ON settlement_batch_items;
CREATE TRIGGER trg_batch_item_immutable
  BEFORE UPDATE OR DELETE ON settlement_batch_items
  FOR EACH ROW EXECUTE FUNCTION finance_immutable_guard();

-- ===============================================================
-- 7) finance_operation_log —— 财务操作日志（永久追加审计，不提供 UPDATE/DELETE）M16-3
-- ===============================================================
DROP TRIGGER IF EXISTS trg_operation_log_immutable ON finance_operation_log;
CREATE TRIGGER trg_operation_log_immutable
  BEFORE UPDATE OR DELETE ON finance_operation_log
  FOR EACH ROW EXECUTE FUNCTION finance_immutable_guard();

-- ===============================================================
-- 8) pricing_policy_version —— 计价规则版本（建后不可改，UPDATE+DELETE 均禁）
-- ===============================================================
DROP TRIGGER IF EXISTS trg_policy_version_immutable ON pricing_policy_version;
CREATE TRIGGER trg_policy_version_immutable
  BEFORE UPDATE OR DELETE ON pricing_policy_version
  FOR EACH ROW EXECUTE FUNCTION finance_immutable_guard();
