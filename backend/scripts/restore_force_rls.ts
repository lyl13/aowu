import { sql } from '../src/db.js';

async function main() {
  const tables = await sql`
    SELECT tablename FROM pg_tables WHERE schemaname='public'
    AND tablename NOT IN ('schema_migrations','organizations','drugs','users','v_prescription_effective_finance','visit_completion_idempotency','privacy_cleanup_logs')
  `;
  for (const { tablename } of tables) {
    await sql.unsafe(`ALTER TABLE ${tablename} FORCE ROW LEVEL SECURITY`);
  }
  console.log(`FORCE RLS restored on ${tables.length} tables`);
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });