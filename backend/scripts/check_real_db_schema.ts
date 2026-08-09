// 检查实际数据库的schema状态
import { sql } from '../src/db.js';

async function main() {
  console.log('=== schema_migrations ===');
  const migrations = await sql`SELECT name FROM schema_migrations ORDER BY name`;
  console.table(migrations);

  console.log('\n=== 所有表 ===');
  const tables = await sql`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' ORDER BY table_name
  `;
  console.table(tables);

  // 检查关键表是否存在
  const checks = [
    'sessions', 'enterprise_formulas', 'enterprise_formula_items',
    'app_settings', 'treatment_items', 'prescription_drafts',
    'pricing_policy_version', 'finance_snapshot_event', 'finance_adjustment',
    'finance_operation_log', 'import_jobs', 'visit_treatments',
    'common_formula_items', 'organization_drug_prices', 'prescription_items',
    'prescriptions', 'processing_order_events', 'processing_orders',
    'common_formulas', 'audit_logs', 'patients', 'visits', 'drugs', 'users',
    'organizations', 'schema_migrations'
  ];
  
  for (const tbl of checks) {
    const [r] = await sql`
      SELECT EXISTS (
        SELECT FROM information_schema.tables WHERE table_schema='public' AND table_name=${tbl}
      ) AS exists
    `;
    console.log(`${tbl}: ${r.exists ? '✅' : '❌ MISSING'}`);
  }

  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });