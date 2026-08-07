-- ===============================================================
-- 018b 财务快照模块 · snapshot_item quantity/unit 幂等可空化
-- 依据《018 财务快照回填 实施设计 最终冻结版 v3》A 项。
--
-- 目的：历史回填中，非重量单位（颗粒/胶囊/袋装等）或 count 无法可靠恢复的
--       快照明细，允许 quantity/unit 为 NULL（禁止猜测），以换取历史诚实。
--
-- 边界（冻结）：
--   · quantity  -> 可空
--   · unit      -> 可空（若原定义非空才动作）
--   · patient_amount / org_amount  保持 NOT NULL（金额事实不改，只改数量/单位可空）
--   · 其它字段、CHECK、索引、RLS、016 一律不动
--
-- 幂等：DO 块根据 information_schema 的 is_nullable 判断，仅在“当前非空”时
--       执行 DROP NOT NULL；重复应用无副作用。
-- migrate.ts 单文件事务。
-- ===============================================================

DO $do$
DECLARE
  _q_null  boolean;
  _u_null  boolean;
BEGIN
  -- quantity
  SELECT (is_nullable = 'YES') INTO _q_null
    FROM information_schema.columns
   WHERE table_schema = 'public'
     AND table_name   = 'prescription_finance_snapshot_item'
     AND column_name  = 'quantity';
  IF NOT COALESCE(_q_null, false) THEN
    ALTER TABLE prescription_finance_snapshot_item
      ALTER COLUMN quantity DROP NOT NULL;
  END IF;

  -- unit
  SELECT (is_nullable = 'YES') INTO _u_null
    FROM information_schema.columns
   WHERE table_schema = 'public'
     AND table_name   = 'prescription_finance_snapshot_item'
     AND column_name  = 'unit';
  IF NOT COALESCE(_u_null, false) THEN
    ALTER TABLE prescription_finance_snapshot_item
      ALTER COLUMN unit DROP NOT NULL;
  END IF;
END
$do$;
