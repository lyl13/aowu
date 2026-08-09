\echo '===================================================='
\echo 'PART 1: 诊断 -- 每个待清理账号在各表中的引用数量'
\echo '保留: 820f37c2-19a6-4f16-a542-5c03fcda89b9 (enterprise)'
\echo '清理: a59c6194 (admin), 933c9bfb (t0151), c0172b04 (t0151_256052)'
\echo '===================================================='

\echo ''
\echo '=== 当前 organization_id IS NULL 的用户 ==='
SELECT id, account, name, role, enabled, created_at
FROM users
WHERE organization_id IS NULL
ORDER BY created_at;

\echo ''
\echo '=== 逐表诊断（排除enterprise，仅显示ref_count>0）==='

\echo '--- patients.created_by (NOT NULL) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN patients p ON p.created_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- patients.updated_by (NOT NULL) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN patients p ON p.updated_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- visits.doctor_id (NOT NULL) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN visits v ON v.doctor_id = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- organization_drug_prices.updated_by (NOT NULL) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN organization_drug_prices odp ON odp.updated_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- processing_orders.created_by (NOT NULL) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN processing_orders po ON po.created_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- processing_order_events.operator_id (nullable) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN processing_order_events poe ON poe.operator_id = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- common_formulas.created_by (NOT NULL) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN common_formulas cf ON cf.created_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- common_formulas.updated_by (NOT NULL) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN common_formulas cf ON cf.updated_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- audit_logs.operator_id (nullable) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN audit_logs al ON al.operator_id = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- app_settings.updated_by (nullable) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN app_settings s ON s.updated_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- treatment_items.created_by (NOT NULL) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN treatment_items t ON t.created_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- treatment_items.updated_by (NOT NULL) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN treatment_items t ON t.updated_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- prescription_drafts.created_by (NOT NULL) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN prescription_drafts pd ON pd.created_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- prescription_drafts.updated_by (NOT NULL) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN prescription_drafts pd ON pd.updated_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- sessions.user_id (NOT NULL, CASCADE) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN sessions s ON s.user_id = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- pricing_policy_version.created_by (NOT NULL) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN pricing_policy_version ppv ON ppv.created_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- finance_snapshot_event.operator_id (nullable) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN finance_snapshot_event fse ON fse.operator_id = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- finance_adjustment.approved_by (nullable) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN finance_adjustment fa ON fa.approved_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- finance_adjustment.rejected_by (nullable) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN finance_adjustment fa ON fa.rejected_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- finance_adjustment.cancelled_by (nullable) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN finance_adjustment fa ON fa.cancelled_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- finance_adjustment.operator_id (nullable) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN finance_adjustment fa ON fa.operator_id = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- finance_operation_log.operator_id (NOT NULL) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN finance_operation_log fol ON fol.operator_id = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- enterprise_formulas.created_by (nullable) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN enterprise_formulas ef ON ef.created_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- enterprise_formulas.updated_by (nullable) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN enterprise_formulas ef ON ef.updated_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- prescriptions.paid_by (nullable) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN prescriptions p ON p.paid_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo '--- import_jobs.imported_by (NOT NULL) ---'
SELECT u.account, COUNT(*) AS ref_count
FROM users u JOIN import_jobs ij ON ij.imported_by = u.id
WHERE u.organization_id IS NULL AND u.account != 'enterprise'
GROUP BY u.account HAVING COUNT(*) > 0 ORDER BY u.account;

\echo ''
\echo '=== 汇总视图 ==='
WITH refs AS (
  SELECT 'patients.created_by' AS tbl, u.account, COUNT(*) AS cnt FROM users u JOIN patients p ON p.created_by = u.id WHERE u.organization_id IS NULL AND u.account != 'enterprise' GROUP BY u.account
  UNION ALL SELECT 'patients.updated_by', u.account, COUNT(*) FROM users u JOIN patients p ON p.updated_by = u.id WHERE u.organization_id IS NULL AND u.account != 'enterprise' GROUP BY u.account
  UNION ALL SELECT 'visits.doctor_id', u.account, COUNT(*) FROM users u JOIN visits v ON v.doctor_id = u.id WHERE u.organization_id IS NULL AND u.account != 'enterprise' GROUP BY u.account
  UNION ALL SELECT 'organization_drug_prices.updated_by', u.account, COUNT(*) FROM users u JOIN organization_drug_prices odp ON odp.updated_by = u.id WHERE u.organization_id IS NULL AND u.account != 'enterprise' GROUP BY u.account
  UNION ALL SELECT 'processing_orders.created_by', u.account, COUNT(*) FROM users u JOIN processing_orders po ON po.created_by = u.id WHERE u.organization_id IS NULL AND u.account != 'enterprise' GROUP BY u.account
  UNION ALL SELECT 'processing_order_events.operator_id', u.account, COUNT(*) FROM users u JOIN processing_order_events poe ON poe.operator_id = u.id WHERE u.organization_id IS NULL AND u.account != 'enterprise' GROUP BY u.account
  UNION ALL SELECT 'common_formulas.created_by', u.account, COUNT(*) FROM users u JOIN common_formulas cf ON cf.created_by = u.id WHERE u.organization_id IS NULL AND u.account != 'enterprise' GROUP BY u.account
  UNION ALL SELECT 'common_formulas.updated_by', u.account, COUNT(*) FROM users u JOIN common_formulas cf ON cf.updated_by = u.id WHERE u.organization_id IS NULL AND u.account != 'enterprise' GROUP BY u.account
  UNION ALL SELECT 'audit_logs.operator_id', u.account, COUNT(*) FROM users u JOIN audit_logs al ON al.operator_id = u.id WHERE u.organization_id IS NULL AND u.account != 'enterprise' GROUP BY u.account
  UNION ALL SELECT 'app_settings.updated_by', u.account, COUNT(*) FROM users u JOIN app_settings s ON s.updated_by = u.id WHERE u.organization_id IS NULL AND u.account != 'enterprise' GROUP BY u.account
  UNION ALL SELECT 'enterprise_formulas.created_by', u.account, COUNT(*) FROM users u JOIN enterprise_formulas ef ON ef.created_by = u.id WHERE u.organization_id IS NULL AND u.account != 'enterprise' GROUP BY u.account
  UNION ALL SELECT 'enterprise_formulas.updated_by', u.account, COUNT(*) FROM users u JOIN enterprise_formulas ef ON ef.updated_by = u.id WHERE u.organization_id IS NULL AND u.account != 'enterprise' GROUP BY u.account
  UNION ALL SELECT 'sessions.user_id (CASCADE)', u.account, COUNT(*) FROM users u JOIN sessions s ON s.user_id = u.id WHERE u.organization_id IS NULL AND u.account != 'enterprise' GROUP BY u.account
)
SELECT account, tbl, cnt
FROM refs
WHERE cnt > 0
ORDER BY account, tbl;