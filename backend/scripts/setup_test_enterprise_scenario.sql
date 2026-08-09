-- ============================================================================
-- 临时脚本：构造问题场景 —— 4个企业账号 + 关联测试数据
-- 仅用于本地开发数据库的一次性诊断+清理演练
-- ============================================================================

BEGIN;

-- ========================================================================
-- 1. 创建 4 个企业账号（organization_id IS NULL）
-- ========================================================================
INSERT INTO users (id, organization_id, account, password_hash, name, phone, role, permissions, must_change_password, enabled)
VALUES
('820f37c2-19a6-4f16-a542-5c03fcda89b9', NULL, 'enterprise',       '$argon2id$v=19$m=65536,t=3,p=4$OA2y+Q+uzmbmKa2jgRaF1w$CCUKRra6P2HO4I/qM9BovkAqUM9oKqrLZy7IdLZYAXQ', '企业管理员',     '', 'enterprise_admin', '{}', true, true),
('a59c6194-c78c-4580-b0f4-8be8dbda2497', NULL, 'admin',           '$argon2id$v=19$m=65536,t=3,p=4$OA2y+Q+uzmbmKa2jgRaF1w$CCUKRra6P2HO4I/qM9BovkAqUM9oKqrLZy7IdLZYAXQ', '旧演示管理员',   '', 'enterprise_admin', '{}', true, true),
('933c9bfb-35fc-430b-ae93-1af1b0a7da11', NULL, 't0151',           '$argon2id$v=19$m=65536,t=3,p=4$OA2y+Q+uzmbmKa2jgRaF1w$CCUKRra6P2HO4I/qM9BovkAqUM9oKqrLZy7IdLZYAXQ', '测试t0151',      '', 'enterprise_admin', '{}', true, true),
('c0172b04-0de6-450d-a1d5-296be3db68c6', NULL, 't0151_256052',    '$argon2id$v=19$m=65536,t=3,p=4$OA2y+Q+uzmbmKa2jgRaF1w$CCUKRra6P2HO4I/qM9BovkAqUM9oKqrLZy7IdLZYAXQ', '测试t0151_256052','', 'enterprise_admin', '{}', true, true);

-- ========================================================================
-- 2. 创建 test 组织
-- ========================================================================
INSERT INTO organizations (id, code, name, address, phone)
VALUES
('00000000-0000-0000-0000-000000000001', 'test_org', '测试诊所', '测试地址', '13800000000');

-- 在该组织下创建诊所医生
INSERT INTO users (id, organization_id, account, password_hash, name, phone, role, permissions, must_change_password, enabled)
VALUES
('00000000-0000-0000-0000-000000000010', '00000000-0000-0000-0000-000000000001', 'doctor01', '$argon2id$v=19$m=65536,t=3,p=4$OA2y+Q+uzmbmKa2jgRaF1w$CCUKRra6P2HO4I/qM9BovkAqUM9oKqrLZy7IdLZYAXQ', '医生', '', 'doctor', '{}', true, true);

-- ========================================================================
-- 3. 创建测试药物
-- ========================================================================
INSERT INTO drugs (id, internal_code, name, specification, unit)
VALUES
('10000000-0000-0000-0000-000000000001', 'D001', '黄芪', '饮片', 'g'),
('10000000-0000-0000-0000-000000000002', 'D002', '当归', '饮片', 'g');

-- ========================================================================
-- 4. 创建 patients（created_by/updated_by 指向 admin 账号）
-- ========================================================================
INSERT INTO patients (id, organization_id, name, sex, age_text, phone, created_by, updated_by)
VALUES
('20000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', '张三', 1, '35', '13900000001', 'a59c6194-c78c-4580-b0f4-8be8dbda2497', 'a59c6194-c78c-4580-b0f4-8be8dbda2497'),
('20000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001', '李四', 2, '28', '13900000002', 'a59c6194-c78c-4580-b0f4-8be8dbda2497', 'c0172b04-0de6-450d-a1d5-296be3db68c6');

-- ========================================================================
-- 5. 创建 visits（doctor_id 指向 admin 或医生）
-- ========================================================================
INSERT INTO visits (id, organization_id, patient_id, doctor_id, status, patient_snapshot)
VALUES
('30000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', 'a59c6194-c78c-4580-b0f4-8be8dbda2497', 'completed', '{"name":"张三"}'),
('30000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000010', 'completed', '{"name":"李四"}');

-- ========================================================================
-- 6. 创建 prescriptions（与 visits 关联）
-- ========================================================================
INSERT INTO prescriptions (id, organization_id, visit_id, prescription_no, status)
VALUES
('40000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000001', 'P0001', 'completed'),
('40000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000002', 'P0002', 'completed');

-- ========================================================================
-- 7. 创建 prescription_items
-- ========================================================================
INSERT INTO prescription_items (id, prescription_id, sequence_no, drug_id, drug_name_snapshot, drug_code_snapshot, single_dose_g, patient_unit_price, amount)
VALUES
('50000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', 1, '10000000-0000-0000-0000-000000000001', '黄芪', 'D001', 10, 2.5, 25),
('50000000-0000-0000-0000-000000000002', '40000000-0000-0000-0000-000000000001', 2, '10000000-0000-0000-0000-000000000002', '当归', 'D002', 8, 3.0, 24);

-- ========================================================================
-- 8. 创建 processing_orders（created_by 指向 t0151）
-- ========================================================================
INSERT INTO processing_orders (id, organization_id, prescription_id, status, settlement_mode, cooling_minutes, cooling_until, created_by)
VALUES
('60000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', 'submitted', 'paid_confirmed', 10, now() + interval '30 minutes', '933c9bfb-35fc-430b-ae93-1af1b0a7da11'),
('60000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000002', 'cooling', 'clinic_guarantee', 10, now() + interval '30 minutes', '00000000-0000-0000-0000-000000000010');

-- ========================================================================
-- 9. 创建 processing_order_events（operator_id 指向 t0151_256052）
-- ========================================================================
INSERT INTO processing_order_events (processing_order_id, event_type, operator_id)
VALUES
('60000000-0000-0000-0000-000000000001', 'submitted', 'c0172b04-0de6-450d-a1d5-296be3db68c6');

-- ========================================================================
-- 10. 创建 audit_logs（operator_id 指向多个测试账号）
-- ========================================================================
INSERT INTO audit_logs (organization_id, operator_id, action, target_type, target_id)
VALUES
('00000000-0000-0000-0000-000000000001', 'a59c6194-c78c-4580-b0f4-8be8dbda2497', 'login', 'user', 'a59c6194-c78c-4580-b0f4-8be8dbda2497'),
('00000000-0000-0000-0000-000000000001', '933c9bfb-35fc-430b-ae93-1af1b0a7da11', 'create_patient', 'patient', '20000000-0000-0000-0000-000000000001'),
(NULL, 'a59c6194-c78c-4580-b0f4-8be8dbda2497', 'enterprise_login', 'user', 'a59c6194-c78c-4580-b0f4-8be8dbda2497'),
(NULL, '820f37c2-19a6-4f16-a542-5c03fcda89b9', 'enterprise_login', 'user', '820f37c2-19a6-4f16-a542-5c03fcda89b9');

-- ========================================================================
-- 11. 创建 app_settings（updated_by 指向 admin）
-- ========================================================================
INSERT INTO app_settings (organization_id, setting_key, setting_value, updated_by)
VALUES
('00000000-0000-0000-0000-000000000001', 'clinic_name', '{"value":"测试诊所"}'::jsonb, 'a59c6194-c78c-4580-b0f4-8be8dbda2497');

-- ========================================================================
-- 12. 创建 common_formulas（created_by/updated_by 指向 admin 和 t0151）
-- ========================================================================
INSERT INTO common_formulas (id, organization_id, name, created_by, updated_by)
VALUES
('70000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', '感冒方', 'a59c6194-c78c-4580-b0f4-8be8dbda2497', 'a59c6194-c78c-4580-b0f4-8be8dbda2497'),
('70000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001', '补气方', '933c9bfb-35fc-430b-ae93-1af1b0a7da11', '933c9bfb-35fc-430b-ae93-1af1b0a7da11');

-- ========================================================================
-- 13. 创建 enterprise_formulas（created_by 指向 t0151_256052）
-- ========================================================================
INSERT INTO enterprise_formulas (id, name, diagnosis, created_by, updated_by)
VALUES
('80000000-0000-0000-0000-000000000001', '止咳方', '咳嗽', 'c0172b04-0de6-450d-a1d5-296be3db68c6', 'c0172b04-0de6-450d-a1d5-296be3db68c6'),
('80000000-0000-0000-0000-000000000002', '清热解毒方', '热病', '820f37c2-19a6-4f16-a542-5c03fcda89b9', '820f37c2-19a6-4f16-a542-5c03fcda89b9');

-- ========================================================================
-- 14. 创建 sessions（关联各测试账号）
-- ========================================================================
INSERT INTO sessions (jti, user_id, expires_at)
VALUES
('90000000-0000-0000-0000-000000000001', 'a59c6194-c78c-4580-b0f4-8be8dbda2497', now() + interval '7 days'),
('90000000-0000-0000-0000-000000000002', '933c9bfb-35fc-430b-ae93-1af1b0a7da11', now() + interval '7 days'),
('90000000-0000-0000-0000-000000000003', 'c0172b04-0de6-450d-a1d5-296be3db68c6', now() + interval '7 days'),
('90000000-0000-0000-0000-000000000004', '820f37c2-19a6-4f16-a542-5c03fcda89b9', now() + interval '7 days');

COMMIT;

-- 验证当前场景
\echo '=== 场景已创建 ==='
SELECT id, account, name, role, organization_id, enabled FROM users WHERE organization_id IS NULL ORDER BY account;