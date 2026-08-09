-- ============================================================================
-- 清理执行脚本 v2（事务化，处理跨账号数据）
-- 策略：删除所有测试用户及其关联数据，包括跨账号的patient/visit/prescription
-- 条件：用户已确认这是本地开发数据库，全部为测试数据
-- ============================================================================
BEGIN;

\echo '===================================================='
\echo '=== 安全门：跨账号数据检测 ==='
\echo '===================================================='

-- 报告所有将删除的跨账号数据
\echo '--- 跨账号 patient/visit（患者来自测试用户，但 doctor 是保留用户） ---'
SELECT p.id AS patient_id, p.name,
       v.id AS visit_id, v.doctor_id, u.account AS doctor_account,
       p.created_by, p.updated_by,
       pr.id AS prescription_id, pr.prescription_no,
       po.id AS proc_order_id, po.created_by AS po_created_by
FROM patients p
JOIN visits v ON v.patient_id = p.id
LEFT JOIN prescriptions pr ON pr.visit_id = v.id
LEFT JOIN processing_orders po ON po.prescription_id = pr.id
JOIN users u ON u.id = v.doctor_id
WHERE (p.created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
    OR p.updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'))
  AND v.doctor_id NOT IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

\echo ''
\echo '===================================================='
\echo '=== 开始清理 ==='
\echo '===================================================='

-- ========================================================================
-- 阶段 A: enterprise_formulas
-- ========================================================================
WITH deleted AS (
  DELETE FROM enterprise_formulas
  WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
     OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  RETURNING *
) SELECT COUNT(*) AS enterprise_formulas_deleted FROM deleted;

-- ========================================================================
-- 阶段 B: audit_logs
-- ========================================================================
WITH deleted AS (
  DELETE FROM audit_logs
  WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  RETURNING *
) SELECT COUNT(*) AS audit_logs_deleted FROM deleted;

-- ========================================================================
-- 阶段 C: app_settings
-- ========================================================================
WITH deleted AS (
  DELETE FROM app_settings
  WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  RETURNING *
) SELECT COUNT(*) AS app_settings_deleted FROM deleted;

-- ========================================================================
-- 阶段 D: common_formula_items + common_formulas
-- ========================================================================
WITH formula_ids AS (
  SELECT id FROM common_formulas
  WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
     OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
),
deleted_items AS (
  DELETE FROM common_formula_items WHERE formula_id IN (SELECT id FROM formula_ids) RETURNING *
),
deleted_formulas AS (
  DELETE FROM common_formulas WHERE id IN (SELECT id FROM formula_ids) RETURNING *
)
SELECT
  (SELECT COUNT(*) FROM deleted_items) AS common_formula_items_deleted,
  (SELECT COUNT(*) FROM deleted_formulas) AS common_formulas_deleted;

-- ========================================================================
-- 阶段 E: processing_order_events + processing_orders
-- ========================================================================
WITH deleted AS (
  DELETE FROM processing_order_events
  WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  RETURNING *
) SELECT COUNT(*) AS proc_order_events_deleted FROM deleted;

WITH deleted AS (
  DELETE FROM processing_orders
  WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  RETURNING *
) SELECT COUNT(*) AS processing_orders_deleted FROM deleted;

-- ========================================================================
-- 阶段 F: 删除跨账号 processing_orders + processing_order_events
-- 删除所有关联测试患者处方的 processing_orders（不论 created_by）
-- ========================================================================
WITH test_patient_ids AS (
  SELECT id FROM patients
  WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
     OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
),
test_prescription_ids AS (
  SELECT pr.id FROM prescriptions pr
  JOIN visits v ON v.id = pr.visit_id
  WHERE v.patient_id IN (SELECT id FROM test_patient_ids)
),
deleted_events AS (
  DELETE FROM processing_order_events
  WHERE processing_order_id IN (
    SELECT id FROM processing_orders WHERE prescription_id IN (SELECT id FROM test_prescription_ids)
    AND created_by NOT IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  ) RETURNING *
),
deleted_orders AS (
  DELETE FROM processing_orders
  WHERE prescription_id IN (SELECT id FROM test_prescription_ids)
    AND created_by NOT IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  RETURNING *
)
SELECT
  (SELECT COUNT(*) FROM deleted_events) AS extra_proc_order_events_deleted,
  (SELECT COUNT(*) FROM deleted_orders) AS extra_proc_orders_deleted;

-- ========================================================================
-- 阶段 G: 删除 prescription_items（关联所有测试患者的处方）
-- ========================================================================
WITH test_patient_ids AS (
  SELECT id FROM patients
  WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
     OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
),
test_prescription_ids AS (
  SELECT pr.id FROM prescriptions pr
  JOIN visits v ON v.id = pr.visit_id
  WHERE v.patient_id IN (SELECT id FROM test_patient_ids)
),
deleted AS (
  DELETE FROM prescription_items WHERE prescription_id IN (SELECT id FROM test_prescription_ids) RETURNING *
) SELECT COUNT(*) AS prescription_items_deleted FROM deleted;

-- ========================================================================
-- 阶段 H: visit_treatments
-- ========================================================================
WITH test_visit_ids AS (
  SELECT v.id FROM visits v
  WHERE v.patient_id IN (
    SELECT id FROM patients
    WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
       OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  )
),
deleted AS (
  DELETE FROM visit_treatments WHERE visit_id IN (SELECT id FROM test_visit_ids) RETURNING *
) SELECT COUNT(*) AS visit_treatments_deleted FROM deleted;

-- ========================================================================
-- 阶段 I: prescriptions
-- ========================================================================
WITH test_visit_ids AS (
  SELECT v.id FROM visits v
  WHERE v.patient_id IN (
    SELECT id FROM patients
    WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
       OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  )
),
deleted AS (
  DELETE FROM prescriptions WHERE visit_id IN (SELECT id FROM test_visit_ids) RETURNING *
) SELECT COUNT(*) AS prescriptions_deleted FROM deleted;

-- ========================================================================
-- 阶段 J: visits（所有关联测试 patient 的 visit）
-- ========================================================================
WITH test_patient_ids AS (
  SELECT id FROM patients
  WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
     OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
),
deleted AS (
  DELETE FROM visits WHERE patient_id IN (SELECT id FROM test_patient_ids) RETURNING *
) SELECT COUNT(*) AS visits_deleted FROM deleted;

-- ========================================================================
-- 阶段 K: patients（所有由测试用户创建/更新的）
-- ========================================================================
WITH deleted AS (
  DELETE FROM patients
  WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
     OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  RETURNING *
) SELECT COUNT(*) AS patients_deleted FROM deleted;

-- ========================================================================
-- 阶段 L: sessions
-- ========================================================================
WITH deleted AS (
  DELETE FROM sessions
  WHERE user_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  RETURNING *
) SELECT COUNT(*) AS sessions_deleted FROM deleted;

-- ========================================================================
-- 阶段 M: 清理其他可能的外键引用（organization_drug_prices, treatment_items 等）
-- ========================================================================
WITH deleted AS (
  DELETE FROM organization_drug_prices
  WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  RETURNING *
) SELECT COUNT(*) FROM deleted;

WITH deleted AS (
  DELETE FROM treatment_items
  WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
     OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  RETURNING *
) SELECT COUNT(*) FROM deleted;

WITH deleted AS (
  DELETE FROM prescription_drafts
  WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
     OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  RETURNING *
) SELECT COUNT(*) FROM deleted;

WITH deleted AS (
  DELETE FROM pricing_policy_version
  WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  RETURNING *
) SELECT COUNT(*) FROM deleted;

WITH deleted AS (
  DELETE FROM finance_operation_log
  WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  RETURNING *
) SELECT COUNT(*) FROM deleted;

WITH deleted AS (
  DELETE FROM import_jobs
  WHERE imported_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  RETURNING *
) SELECT COUNT(*) FROM deleted;

-- ========================================================================
-- 阶段 N: 最终 FK 引用验证
-- ========================================================================
DO $$
DECLARE
  c integer;
BEGIN
  SELECT COUNT(*) INTO c FROM patients WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');
  IF c > 0 THEN RAISE EXCEPTION 'patients.created_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM patients WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');
  IF c > 0 THEN RAISE EXCEPTION 'patients.updated_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM visits WHERE doctor_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');
  IF c > 0 THEN RAISE EXCEPTION 'visits.doctor_id 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM processing_orders WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');
  IF c > 0 THEN RAISE EXCEPTION 'processing_orders.created_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM processing_order_events WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');
  IF c > 0 THEN RAISE EXCEPTION 'proc_order_events.operator_id 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM common_formulas WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');
  IF c > 0 THEN RAISE EXCEPTION 'common_formulas.created_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM common_formulas WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');
  IF c > 0 THEN RAISE EXCEPTION 'common_formulas.updated_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM audit_logs WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');
  IF c > 0 THEN RAISE EXCEPTION 'audit_logs.operator_id 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM app_settings WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');
  IF c > 0 THEN RAISE EXCEPTION 'app_settings.updated_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM enterprise_formulas WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');
  IF c > 0 THEN RAISE EXCEPTION 'enterprise_formulas.created_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM enterprise_formulas WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');
  IF c > 0 THEN RAISE EXCEPTION 'enterprise_formulas.updated_by 仍有 % 条引用', c; END IF;
  SELECT COUNT(*) INTO c FROM sessions WHERE user_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');
  IF c > 0 THEN RAISE EXCEPTION 'sessions.user_id 仍有 % 条引用', c; END IF;
END $$;

-- ========================================================================
-- 阶段 O: 删除三个测试企业账号
-- ========================================================================
SET LOCAL app.bypass_enterprise_guard = 'true';

WITH deleted AS (
  DELETE FROM users
  WHERE id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  RETURNING account
) SELECT COUNT(*) AS users_deleted FROM deleted;

\echo ''
\echo '===================================================='
\echo '=== 验证 ==='
\echo '===================================================='

\echo '--- organization_id IS NULL 的用户 ---'
SELECT id, account, name, enabled FROM users WHERE organization_id IS NULL;

\echo '--- 测试用户残留（应为0） ---'
SELECT COUNT(*) FROM users WHERE id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

\echo '--- enterprise enabled=true ---'
SELECT id, account, enabled FROM users WHERE id = '820f37c2-19a6-4f16-a542-5c03fcda89b9';

\echo '--- 孤立引用检查 ---'
SELECT 'patients' AS tbl, COUNT(*) FROM patients WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6') OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
UNION ALL SELECT 'visits', COUNT(*) FROM visits WHERE doctor_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6');

\echo '--- schema_migrations ---'
SELECT COUNT(*) AS migration_count FROM schema_migrations;

\echo '--- 剩余数据概览 ---'
SELECT 'organizations' AS tbl, COUNT(*) AS remaining FROM organizations
UNION ALL SELECT 'users', COUNT(*) FROM users
UNION ALL SELECT 'patients', COUNT(*) FROM patients
UNION ALL SELECT 'visits', COUNT(*) FROM visits
UNION ALL SELECT 'prescriptions', COUNT(*) FROM prescriptions
UNION ALL SELECT 'drugs', COUNT(*) FROM drugs
UNION ALL SELECT 'sessions', COUNT(*) FROM sessions
UNION ALL SELECT 'enterprise_formulas', COUNT(*) FROM enterprise_formulas;

COMMIT;
