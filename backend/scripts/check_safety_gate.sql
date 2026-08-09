BEGIN;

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
    RAISE WARNING '安全门: 发现 % 条 visit 其患者由测试用户创建但医生不是测试用户', conflict_count;

    -- 列出具体冲突数据
    RAISE WARNING '=== 跨账号数据明细 ===';
    FOR r IN
      SELECT v.id AS visit_id, p.id AS patient_id, p.name AS patient_name,
             v.doctor_id, u.account AS doctor_account,
             p.created_by AS patient_created_by, uc.account AS patient_creator_account
      FROM visits v
      JOIN patients p ON p.id = v.patient_id
      JOIN users u ON u.id = v.doctor_id
      LEFT JOIN users uc ON uc.id = p.created_by
      WHERE (p.created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
          OR p.updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'))
        AND v.doctor_id NOT IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
    LOOP
      RAISE WARNING '  visit=%, patient=% (%), doctor=%(%), created_by=%(%)',
        r.visit_id, r.patient_id, r.patient_name, r.doctor_id, r.doctor_account,
        r.patient_created_by, r.patient_creator_account;
    END LOOP;

    RAISE NOTICE '=== 结论: 这些记录涉及保留用户，不能自动删除。需手动决策是否删除。 ===';
  ELSE
    RAISE NOTICE '安全门通过: 无跨账号数据冲突';
  END IF;
END $$;

ROLLBACK;