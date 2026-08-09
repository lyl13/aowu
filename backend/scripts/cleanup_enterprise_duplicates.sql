-- ============================================================================
-- 一次性清理：删除三个测试企业账号及其关联数据
-- 保留: 820f37c2-19a6-4f16-a542-5c03fcda89b9 (enterprise)
-- 删除: a59c6194-c78c-4580-b0f4-8be8dbda2497 (admin)
--       933c9bfb-35fc-430b-ae93-1af1b0a7da11 (t0151)
--       c0172b04-0de6-450d-a1d5-296be3db68c6 (t0151_256052)
-- ============================================================================
-- 使用方式：
--   1. 先运行 PART 1 诊断
--   2. 确认无误后，在单个事务中运行 PART 2
--   3. 此脚本仅用于本地开发数据库一次性清理，不纳入迁移序列
-- ============================================================================

-- ============================================================================
-- PART 1: 只读诊断 —— 确认引用情况和数据归属
-- ============================================================================

\echo '===================================================='
\echo 'PART 1: 只读诊断'
\echo '===================================================='

\echo ''
\echo '=== 四个企业账号 ==='
SELECT id, account, name, role, enabled FROM users WHERE organization_id IS NULL ORDER BY account;

\echo ''
\echo '=== 诊断：测试账号在各表中的引用 ==='
-- 带完整记录信息的诊断

\echo '--- patients ---'
SELECT p.id AS patient_id, p.name, p.created_by, u1.account AS created_by_account,
       p.updated_by, u2.account AS updated_by_account
FROM patients p
LEFT JOIN users u1 ON u1.id = p.created_by
LEFT JOIN users u2 ON u2.id = p.updated_by
WHERE p.created_by IN (SELECT id FROM users WHERE organization_id IS NULL AND account IN ('admin','t0151','t0151_256052'))
   OR p.updated_by IN (SELECT id FROM users WHERE organization_id IS NULL AND account IN ('admin','t0151','t0151_256052'));

\echo '--- visits (doctor_id 匹配测试账号) ---'
SELECT v.id AS visit_id, v.patient_id, p.name AS patient_name,
       v.doctor_id, u.account AS doctor_account
FROM visits v
JOIN patients p ON p.id = v.patient_id
JOIN users u ON u.id = v.doctor_id
WHERE v.doctor_id IN (SELECT id FROM users WHERE organization_id IS NULL AND account IN ('admin','t0151','t0151_256052'))
   OR v.patient_id IN (SELECT id FROM patients WHERE created_by IN (SELECT id FROM users WHERE organization_id IS NULL AND account IN ('admin','t0151','t0151_256052')));

\echo '--- prescriptions (关联上述 visits) ---'
SELECT pr.id AS prescription_id, pr.visit_id, pr.prescription_no
FROM prescriptions pr
JOIN visits v ON v.id = pr.visit_id
WHERE v.doctor_id IN (SELECT id FROM users WHERE organization_id IS NULL AND account IN ('admin','t0151','t0151_256052'))
   OR v.patient_id IN (SELECT id FROM patients WHERE created_by IN (SELECT id FROM users WHERE organization_id IS NULL AND account IN ('admin','t0151','t0151_256052')));

\echo '--- processing_orders (created_by 匹配测试账号) ---'
SELECT po.id AS order_id, po.prescription_id, po.created_by, u.account AS created_by_account
FROM processing_orders po
LEFT JOIN users u ON u.id = po.created_by
WHERE po.created_by IN (SELECT id FROM users WHERE organization_id IS NULL AND account IN ('admin','t0151','t0151_256052'));

\echo '--- common_formulas (created_by/updated_by 匹配测试账号) ---'
SELECT cf.id AS formula_id, cf.name, cf.created_by, u1.account AS created_by_account,
       cf.updated_by, u2.account AS updated_by_account
FROM common_formulas cf
LEFT JOIN users u1 ON u1.id = cf.created_by
LEFT JOIN users u2 ON u2.id = cf.updated_by
WHERE cf.created_by IN (SELECT id FROM users WHERE organization_id IS NULL AND account IN ('admin','t0151','t0151_256052'))
   OR cf.updated_by IN (SELECT id FROM users WHERE organization_id IS NULL AND account IN ('admin','t0151','t0151_256052'));

\echo '--- enterprise_formulas (created_by/updated_by 匹配测试账号) ---'
SELECT ef.id AS formula_id, ef.name, ef.created_by, u1.account AS created_by_account,
       ef.updated_by, u2.account AS updated_by_account
FROM enterprise_formulas ef
LEFT JOIN users u1 ON u1.id = ef.created_by
LEFT JOIN users u2 ON u2.id = ef.updated_by
WHERE ef.created_by IN (SELECT id FROM users WHERE organization_id IS NULL AND account IN ('admin','t0151','t0151_256052'))
   OR ef.updated_by IN (SELECT id FROM users WHERE organization_id IS NULL AND account IN ('admin','t0151','t0151_256052'));

\echo '--- audit_logs (operator_id 匹配测试账号) ---'
SELECT al.id, al.action, al.target_type, al.operator_id, u.account AS operator_account
FROM audit_logs al
JOIN users u ON u.id = al.operator_id
WHERE al.operator_id IN (SELECT id FROM users WHERE organization_id IS NULL AND account IN ('admin','t0151','t0151_256052'));

\echo '--- app_settings (updated_by 匹配测试账号) ---'
SELECT s.organization_id, s.setting_key, s.updated_by, u.account AS updated_by_account
FROM app_settings s
JOIN users u ON u.id = s.updated_by
WHERE s.updated_by IN (SELECT id FROM users WHERE organization_id IS NULL AND account IN ('admin','t0151','t0151_256052'));

\echo '--- sessions (user_id 匹配测试账号) ---'
SELECT s.jti, s.user_id, u.account
FROM sessions s
JOIN users u ON u.id = s.user_id
WHERE s.user_id IN (SELECT id FROM users WHERE organization_id IS NULL AND account IN ('admin','t0151','t0151_256052'));


-- ============================================================================
-- PART 2: 事务化清理 —— 直接 DELETE，不做 SET NULL 或重定向
-- ============================================================================

/*
BEGIN;

-- ========================================================================
-- 阶段 0: 安全门 —— 检测跨账号数据归属
-- ========================================================================

-- 检查：是否有测试账号创建的 patient，其 visit 由保留医生处理？
\echo '=== 安全检查：检测涉及保留用户的数据归属 ==='

-- 检查 visit 中医生是保留用户但患者来自测试用户
DO $$
DECLARE
  conflict_count integer;
BEGIN
  SELECT COUNT(*) INTO conflict_count
  FROM visits v
  JOIN patients p ON p.id = v.patient_id
  WHERE (p.created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
      OR p.updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'))
    AND v.doctor_id NOT IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

  IF conflict_count > 0 THEN
    RAISE EXCEPTION '发现 % 条 visit 其患者由测试用户创建但医生是保留用户。无法安全删除。请检查后调整脚本。', conflict_count;
  END IF;
END $$;

-- 检查：processing_orders 中 created_by 是保留用户但关联测试数据
DO $$
DECLARE
  conflict_count integer;
BEGIN
  SELECT COUNT(*) INTO conflict_count
  FROM processing_orders po
  JOIN prescriptions pr ON pr.id = po.prescription_id
  JOIN visits v ON v.id = pr.visit_id
  JOIN patients p ON p.id = v.patient_id
  WHERE po.created_by NOT IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
    AND (p.created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
      OR p.updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'));

  IF conflict_count > 0 THEN
    RAISE EXCEPTION '发现 % 条 processing_order 其患者来自测试用户但创建者是保留用户。', conflict_count;
  END IF;
END $$;

-- 检查：enterprise_formulas 由测试用户创建的，是否被保留用户引用
DO $$
DECLARE
  conflict_count integer;
BEGIN
  SELECT COUNT(*) INTO conflict_count
  FROM enterprise_formula_items efi
  JOIN enterprise_formulas ef ON ef.id = efi.formula_id
  WHERE ef.created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
     OR ef.updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

  IF conflict_count > 0 THEN
    RAISE EXCEPTION '发现 % 条 enterprise_formula_items 关联测试用户创建的 formula。', conflict_count;
  END IF;
END $$;

-- ========================================================================
-- 阶段 A: 删除企业级公式（无其他表引用，created_by/updated_by 均可 NULL）
-- ========================================================================
DELETE FROM enterprise_formulas
WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
   OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

-- ========================================================================
-- 阶段 B: 删除审计日志
-- ========================================================================
DELETE FROM audit_logs
WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

-- ========================================================================
-- 阶段 C: 删除 app_settings
-- ========================================================================
DELETE FROM app_settings
WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

-- ========================================================================
-- 阶段 D: 删除 common_formulas（先检查是否有 formula_items）
-- ========================================================================
DELETE FROM common_formula_items
WHERE formula_id IN (
  SELECT id FROM common_formulas
  WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
     OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
);

DELETE FROM common_formulas
WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
   OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

-- ========================================================================
-- 阶段 E: 删除 processing_order_events → processing_orders
-- ========================================================================
DELETE FROM processing_order_events
WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

DELETE FROM processing_orders
WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

-- ========================================================================
-- 阶段 F: 删除 prescription_items → prescriptions → visits → patients
-- 仅删除 visit 中 doctor_id 也属于测试账号的（安全门已确认无跨账号数据）
-- ========================================================================

-- F1. 删除 prescription_items（属于测试患者关联的处方）
DELETE FROM prescription_items
WHERE prescription_id IN (
  SELECT pr.id FROM prescriptions pr
  JOIN visits v ON v.id = pr.visit_id
  JOIN patients p ON p.id = v.patient_id
  WHERE (p.created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
      OR p.updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'))
    AND v.doctor_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
);

-- F2. visit_treatments（如果存在，基于 visit）
DELETE FROM visit_treatments
WHERE visit_id IN (
  SELECT v.id FROM visits v
  JOIN patients p ON p.id = v.patient_id
  WHERE (p.created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
      OR p.updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'))
    AND v.doctor_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
);

-- F3. 删除 prescriptions（属于测试 visit 的）
DELETE FROM prescriptions
WHERE visit_id IN (
  SELECT v.id FROM visits v
  JOIN patients p ON p.id = v.patient_id
  WHERE (p.created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
      OR p.updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'))
    AND v.doctor_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
);

-- F4. 删除 visits（医生是测试账号的，且患者属于测试）
DELETE FROM visits
WHERE doctor_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  AND patient_id IN (
    SELECT id FROM patients
    WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
       OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  );

-- F5. 删除 patients（由测试用户创建或更新的，且所有关联 visit 和 prescription 已删除）
DELETE FROM patients
WHERE (created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
    OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'))
  AND id NOT IN (
    -- 排除还有保留医生 visit 的 patient
    SELECT DISTINCT v.patient_id FROM visits v
    WHERE v.doctor_id NOT IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  );

-- ========================================================================
-- 阶段 G: 处理尚存跨账号患者（李四问题）
-- ========================================================================
DO $$
DECLARE
  remaining_patient_count integer;
BEGIN
  SELECT COUNT(*) INTO remaining_patient_count
  FROM patients
  WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
     OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

  IF remaining_patient_count > 0 THEN
    RAISE WARNING '仍有 % 条 patient 由测试用户创建/更新但关联保留医生，这些记录和其 visits/prescriptions 未被删除。如需删除请先手动处理。', remaining_patient_count;
  END IF;
END $$;

-- ========================================================================
-- 阶段 H: 删除剩余外键引用
-- ========================================================================

-- H1. organization_drug_prices（如有）
DELETE FROM organization_drug_prices
WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

-- H2. treatment_items（如有）
DELETE FROM treatment_items
WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
   OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

-- H3. prescription_drafts（如有）
DELETE FROM prescription_drafts
WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
   OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

-- H4. pricing_policy_version（如有）
DELETE FROM pricing_policy_version
WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

-- H5. finance_operation_log（如有）
DELETE FROM finance_operation_log
WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

-- H6. import_jobs（如有）
DELETE FROM import_jobs
WHERE imported_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

-- H7. sessions (user_id 指向测试账号，ON DELETE CASCADE 也可等 DELETE users 时自动处理)
DELETE FROM sessions
WHERE user_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

-- ========================================================================
-- 阶段 I: 最终安全检查 —— 确认没有残留 FK 引用
-- ========================================================================
DO $$
DECLARE
  c integer;
BEGIN
  -- 检查所有可能引用测试用户 ID 的外键列
  SELECT COUNT(*) INTO c FROM patients WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'patients.created_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM patients WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE WARNING 'patients.updated_by 仍有 % 条引用（跨账号数据未删除）', c; END IF;
  SELECT COUNT(*) INTO c FROM visits WHERE doctor_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'visits.doctor_id 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM processing_orders WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'processing_orders.created_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM processing_order_events WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'processing_order_events.operator_id 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM common_formulas WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'common_formulas.created_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM common_formulas WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'common_formulas.updated_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM audit_logs WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'audit_logs.operator_id 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM app_settings WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'app_settings.updated_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM enterprise_formulas WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'enterprise_formulas.created_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM enterprise_formulas WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'enterprise_formulas.updated_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM sessions WHERE user_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'sessions.user_id 仍有 % 条引用', c; END IF;
  -- finance_* 表（如有引用）
  SELECT COUNT(*) INTO c FROM finance_snapshot_event WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'finance_snapshot_event.operator_id 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM finance_adjustment WHERE approved_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'finance_adjustment.approved_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM finance_adjustment WHERE rejected_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'finance_adjustment.rejected_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM finance_adjustment WHERE cancelled_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'finance_adjustment.cancelled_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM finance_adjustment WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'finance_adjustment.operator_id 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM finance_operation_log WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'finance_operation_log.operator_id 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM prescriptions WHERE paid_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'prescriptions.paid_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM import_jobs WHERE imported_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'import_jobs.imported_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM treatment_items WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'treatment_items.created_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM treatment_items WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'treatment_items.updated_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM prescription_drafts WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'prescription_drafts.created_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM prescription_drafts WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'prescription_drafts.updated_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM pricing_policy_version WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'pricing_policy_version.created_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM organization_drug_prices WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'); IF c > 0 THEN RAISE EXCEPTION 'organization_drug_prices.updated_by 仍有 % 条引用', c; END IF;
END $$;

-- ========================================================================
-- 阶段 J: 删除三个测试企业账号
-- ========================================================================
-- 注意：027 触发器可能已创建，也可能未创建。
-- 如果触发器已存在，SET LOCAL app.bypass_enterprise_guard = true 跳过保护；
-- 如果 027 尚未应用，此行被忽略（不影响正常执行）。
SET LOCAL app.bypass_enterprise_guard = 'true';

DELETE FROM users
WHERE id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

-- ========================================================================
-- 阶段 K: 最终验证
-- ========================================================================
\echo ''
\echo '=== 清理后验证 ==='
\echo ''
\echo '--- organization_id IS NULL 的用户 ---'
SELECT id, account, name, role, enabled FROM users WHERE organization_id IS NULL;

\echo ''
\echo '--- 三个测试用户是否不存在 ---'
SELECT COUNT(*) AS test_users_remaining FROM users
WHERE id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

\echo ''
\echo '--- enterprise 用户 enabled=true ---'
SELECT id, account, enabled FROM users WHERE id = '820f37c2-19a6-4f16-a542-5c03fcda89b9';

\echo ''
\echo '--- 不存在指向已删除用户的孤立引用（应全部为0） ---'
SELECT 'patients.created_by' AS fk_check, COUNT(*) AS orphan_count FROM patients WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
UNION ALL SELECT 'patients.updated_by', COUNT(*) FROM patients WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
UNION ALL SELECT 'visits.doctor_id', COUNT(*) FROM visits WHERE doctor_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
UNION ALL SELECT 'sessions.user_id', COUNT(*) FROM sessions WHERE user_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
UNION ALL SELECT 'audit_logs.operator_id', COUNT(*) FROM audit_logs WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

\echo ''
\echo '--- schema_migrations 未被修改（仅用于确认存在） ---'
SELECT COUNT(*) AS migration_count FROM schema_migrations;

-- COMMIT;
-- ROLLBACK; -- 如有任何异常
*/