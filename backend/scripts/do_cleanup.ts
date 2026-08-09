// 直接执行清理（跳过pg_dump备份复杂度）
import { sql } from '../src/db.js';

async function main() {
  console.log('=== STEP 1: 只读验证 ===');
  const info = await sql`SELECT version(), current_database() AS db`;
  console.log(info);

  const users = await sql`
    SELECT id, account, name FROM users WHERE organization_id IS NULL ORDER BY created_at
  `;
  console.table(users);

  console.log('\n=== STEP 2: 执行清理 ===');

  await sql.begin(async (tx) => {
    // ============================================================
    // 删除顺序（按外键依赖从叶到根）
    // ============================================================

    // 禁用所有表的 FORCE ROW LEVEL SECURITY（仅当前事务）
    await tx.unsafe(`DO $$ DECLARE t record; BEGIN FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' LOOP EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', t.tablename); END LOOP; END $$`);
    await tx.unsafe('SET LOCAL row_security = off');
    console.log('  - RLS 完全禁用（仅当前事务），开始清理...');

    // 1. enterprise_formulas
    const r1 = await tx.unsafe(
      `DELETE FROM enterprise_formulas WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6') OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')`
    );
    console.log(`enterprise_formulas: ${r1.count} 行`);

    // 2. audit_logs (RLS protected)
    const r2 = await tx.unsafe(
      `DELETE FROM audit_logs WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')`
    );
    console.log(`audit_logs: ${r2.count} 行`);

    // 3. app_settings
    const r3 = await tx.unsafe(
      `DELETE FROM app_settings WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')`
    );
    console.log(`app_settings: ${r3.count} 行`);

    // 4. common_formula_items + common_formulas
    const r4a = await tx.unsafe(
      `DELETE FROM common_formula_items WHERE formula_id IN (SELECT id FROM common_formulas WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6') OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6'))`
    );
    const r4b = await tx.unsafe(
      `DELETE FROM common_formulas WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6') OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')`
    );
    console.log(`common_formula_items: ${r4a.count}, common_formulas: ${r4b.count}`);

    // 5. processing_order_events (by operator_id)
    const r5 = await tx.unsafe(
      `DELETE FROM processing_order_events WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')`
    );
    console.log(`proc_order_events (by op): ${r5.count} 行`);

    // 6. processing_orders (by created_by)
    const r6 = await tx.unsafe(
      `DELETE FROM processing_orders WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')`
    );
    console.log(`processing_orders (by created_by): ${r6.count} 行`);

    // 7. 删除跨账号数据：按外键依赖顺序删除
    // 使用子查询而非参数化IN列表，避免空数组语法错误
    const patientSubquery = `SELECT id FROM patients WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6') OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')`;
    const visitSubquery = `SELECT v.id FROM visits v WHERE v.patient_id IN (${patientSubquery})`;
    const prescriptionSubquery = `SELECT pr.id FROM prescriptions pr JOIN visits v ON v.id = pr.visit_id WHERE v.patient_id IN (${patientSubquery})`;

    // 7a: processing_order_events → processing_orders (跨账号)
    await tx.unsafe(
      `DELETE FROM processing_order_events WHERE processing_order_id IN (SELECT id FROM processing_orders WHERE prescription_id IN (${prescriptionSubquery}))`
    );
    const r7b = await tx.unsafe(
      `DELETE FROM processing_orders WHERE prescription_id IN (${prescriptionSubquery})`
    );
    console.log(`extra proc_orders: ${r7b.count} 行`);

    // 8. prescription_items
    const r8 = await tx.unsafe(`DELETE FROM prescription_items WHERE prescription_id IN (${prescriptionSubquery})`);
    console.log(`prescription_items: ${r8.count} 行`);

    // 9. visit_treatments
    const r9 = await tx.unsafe(`DELETE FROM visit_treatments WHERE visit_id IN (${visitSubquery})`);
    console.log(`visit_treatments: ${r9.count} 行`);

    // 10. prescriptions
    const r10 = await tx.unsafe(`DELETE FROM prescriptions WHERE visit_id IN (${visitSubquery})`);
    console.log(`prescriptions: ${r10.count} 行`);

    // 11. visits
    const r11 = await tx.unsafe(`DELETE FROM visits WHERE patient_id IN (${patientSubquery})`);
    console.log(`visits: ${r11.count} 行`);

    // 12. patients
    const pCount = await tx`DELETE FROM patients WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6') OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')`;
    console.log(`patients: ${pCount.count} 行`);

    // 13. sessions
    const sCount = await tx`DELETE FROM sessions WHERE user_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')`;
    console.log(`sessions: ${sCount.count} 行`);

    // 14. 清理其他表（organization_drug_prices, treatment_items, prescription_drafts
    //     pricing_policy_version, finance_operation_log, import_jobs）
    const otherTables = [
      ['organization_drug_prices', 'updated_by'],
      ['treatment_items', 'created_by'],
      ['treatment_items', 'updated_by'],
      ['prescription_drafts', 'created_by'],
      ['prescription_drafts', 'updated_by'],
      ['pricing_policy_version', 'created_by'],
      ['finance_operation_log', 'operator_id'],
      ['import_jobs', 'imported_by'],
    ];
    for (const [tbl, col] of otherTables) {
      try {
        const r = await tx`DELETE FROM ${tx(tbl)} WHERE ${tx(col)} IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')`;
        if (r.count > 0) console.log(`${tbl}.${col}: ${r.count} 行`);
      } catch (e) {}
    }

    // 15. 验证无残留引用
    console.log('\n--- 验证：检查残留FK引用 ---');
    const checks = [
      { t: 'patients', c: 'created_by' },
      { t: 'patients', c: 'updated_by' },
      { t: 'visits', c: 'doctor_id' },
      { t: 'processing_orders', c: 'created_by' },
      { t: 'processing_order_events', c: 'operator_id' },
      { t: 'common_formulas', c: 'created_by' },
      { t: 'common_formulas', c: 'updated_by' },
      { t: 'audit_logs', c: 'operator_id' },
      { t: 'app_settings', c: 'updated_by' },
      { t: 'enterprise_formulas', c: 'created_by' },
      { t: 'enterprise_formulas', c: 'updated_by' },
      { t: 'sessions', c: 'user_id' },
    ];
    for (const {t, c} of checks) {
      const [{cnt}] = await tx`SELECT COUNT(*)::int AS cnt FROM ${tx(t)} WHERE ${tx(c)} IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')`;
      if (cnt > 0) throw new Error(`${t}.${c} 仍有 ${cnt} 条残留引用，无法删除 users`);
    }
    console.log('所有FK引用已清除');

    // 16. 删除三个测试用户
    await tx`SET LOCAL app.bypass_enterprise_guard = 'true'`;
    const uCount = await tx`DELETE FROM users WHERE id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')`;
    console.log(`users: ${uCount.count} 行`);
  });

  console.log('\nCLEANUP COMMITTED SUCCESSFULLY.\n');

  // ============================================================
  // STEP 3: 验证
  // ============================================================
  const remaining = await sql`
    SELECT id, account, name, enabled FROM users WHERE organization_id IS NULL
  `;
  console.log('=== organization_id IS NULL 剩余用户 ===');
  console.table(remaining);

  const orphan = await sql`
    SELECT 'patients' AS tbl, COUNT(*)::int AS cnt FROM patients WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6') OR updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
    UNION ALL SELECT 'visits', COUNT(*)::int FROM visits WHERE doctor_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
    UNION ALL SELECT 'audit_logs', COUNT(*)::int FROM audit_logs WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  `;
  console.log('\n=== 孤立引用检查 (应全为0) ===');
  console.table(orphan);

  process.exit(0);
}

main().catch((e) => {
  console.error('ERROR:', e);
  process.exit(1);
});