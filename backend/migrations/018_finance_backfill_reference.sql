-- ===============================================================
-- 018 财务快照模块 · 回填参考对象（仅 DDL）
-- 依据《018 财务快照回填 实施设计 最终冻结版 v3》。
-- 职责：补齐 financial 编号生成的序列与生成函数；仅为消灭已发现缺口。
--       回填本身不写 finance_adjustment，本文件只是为调整单编号提供支撑。
--
-- 设计要点（v3#5 / 冻结）：
--   · adjustment_no = 'ADJ' + YYYYMMDD + 6位全局流水。
--   · 6 位来自 seq_finance_adjustment_no 的 sequence 原值：不足 6 位左侧补零；
--     超过 999999 直接失败（不截断、不复用、不用取模/modulo 造成周期重复）。
--   · 不是“每日流水”，禁止前端/报表解释为当天第 N 号；DB 的 UNIQUE(adjustment_no)
--     是最终防重闸门。
--
-- 幂等：CREATE SEQUENCE IF NOT EXISTS / CREATE OR REPLACE FUNCTION。
-- migrate.ts 单文件事务。
-- 不触碰：014 表结构 / 015 RLS / 016 Trigger / 财务口径 / finance_adjustment 表结构。
-- ===============================================================

-- ===============================================================
-- 1) seq_finance_adjustment_no —— adjustment_no 流水序列（全局单调）
--    供 finance_adjustment_no() 生成唯一、可追溯的编号后缀。
--    显式声明初始行为（START WITH 1 / INCREMENT BY 1 / MINVALUE 1），
--    不设 MAXVALUE（避免未来迁移限制）。保持全局单调。
--    不改变既有 schema 行为（新序列默认即如此）。
-- ===============================================================
CREATE SEQUENCE IF NOT EXISTS seq_finance_adjustment_no
  AS bigint
  START WITH 1
  INCREMENT BY 1
  MINVALUE 1;

-- ===============================================================
-- 2) finance_adjustment_no() —— 调整单编号生成函数（唯一来源）
--    格式：'ADJ' || YYYYMMDD || 6位流水
--    语义：日期前缀用于按日分组与追溯；6 位为 seq_finance_adjustment_no 的
--          sequence 原值（不足 6 位左侧补零），不是每日流水。
--    约束：原值 > 999999 直接失败（六位容量用尽），不截断、不复用。
--    时间：使用 now()（即 transaction_timestamp()），与财务冻结时间轴一致。
-- ===============================================================
CREATE OR REPLACE FUNCTION finance_adjustment_no()
RETURNS text
LANGUAGE plpgsql AS $fn$
DECLARE
  v bigint;
BEGIN
  v := nextval('seq_finance_adjustment_no');
  IF v > 999999 THEN
    RAISE EXCEPTION 'adjustment_no sequence capacity exceeded (6-digit limit): %', v
      USING ERRCODE = 'F0004';
  END IF;
  RETURN 'ADJ' || to_char(now(), 'YYYYMMDD') || lpad(v::text, 6, '0');
END;
$fn$;

