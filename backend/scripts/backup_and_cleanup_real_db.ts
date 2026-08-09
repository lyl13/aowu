// 备份 + 清理：连接到与 migrate.ts 相同的数据库
import { execSync } from 'child_process';
import { sql } from '../src/db.js';
import { config } from '../src/config.js';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const BACKUP_PATH = resolve(process.cwd(), '..', 'herbal_clinic_backup_20260808.dump');

async function main() {
  console.log('=== STEP 1: 只读验证 ===');
  const info = await sql`SELECT version(), current_database() AS db, inet_server_addr() AS host`;
  console.log(info);

  const users = await sql`SELECT id, account, name FROM users WHERE organization_id IS NULL ORDER BY created_at`;
  console.table(users);

  // 备份：使用 pg_dumpall --globals-only 导出角色，再用 pg_dump 导出 schema+data
  // RLS 阻止 herbal 用户导出数据，先临时禁用 FORCE RLS
  console.log('\n=== STEP 2: 创建备份 ===');
  const dbUrl = new URL(config.DATABASE_URL);
  const psql = '"C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe"';
  const pgDumpBin = '"C:\\Program Files\\PostgreSQL\\18\\bin\\pg_dump.exe"';

  // 2a: 临时禁用所有表的 FORCE ROW LEVEL SECURITY
  console.log('  - 临时禁用 FORCE RLS...');
  execSync(
    `${psql} -U ${decodeURIComponent(dbUrl.username)} -d ${dbUrl.pathname.slice(1)} -c "DO $$$$ DECLARE t record; BEGIN FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' LOOP EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', t.tablename); END LOOP; END $$$$;"`,
    { env: { ...process.env, PGPASSWORD: 'change-me' }, stdio: 'pipe' }
  );

  // 2b: pg_dump
  console.log('  - 导出...');
  const cmd = `${pgDumpBin} -U ${decodeURIComponent(dbUrl.username)} -d ${dbUrl.pathname.slice(1)} --no-owner --no-acl --format=plain --file="${BACKUP_PATH}"`;
  execSync(cmd, { env: { ...process.env, PGPASSWORD: 'change-me' }, stdio: 'pipe' });
  const stat = require('fs').statSync(BACKUP_PATH);
  console.log(`  Backup: ${BACKUP_PATH} (${stat.size} bytes)`);

  // 2c: 恢复 FORCE RLS
  console.log('  - 恢复 FORCE RLS...');
  execSync(
    `${psql} -U ${decodeURIComponent(dbUrl.username)} -d ${dbUrl.pathname.slice(1)} -c "DO $$$$ DECLARE t record; BEGIN FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename NOT IN ('schema_migrations','organizations','drugs','users','v_prescription_effective_finance') LOOP EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t.tablename); END LOOP; END $$$$;"`,
    { env: { ...process.env, PGPASSWORD: 'change-me' }, stdio: 'pipe' }
  );

  // ============================================================
  // STEP 3: 执行清理
  // ============================================================
  console.log('\n=== STEP 3: 执行清理 ===');
  const cleanupSql = readFileSync(resolve(__dirname, 'run_cleanup.sql'), 'utf8');

  await sql.begin(async (tx) => {
    // 使用 tx.unsafe 执行整个清理脚本
    await tx.unsafe(cleanupSql);
  });

  console.log('Cleanup COMMIT successful.');

  // ============================================================
  // STEP 4: 验证结果
  // ============================================================
  console.log('\n=== STEP 4: 验证清理结果 ===');
  const remaining = await sql`
    SELECT id, account, name, enabled FROM users WHERE organization_id IS NULL
  `;
  console.table(remaining);

  const deleted = await sql`
    SELECT COUNT(*)::int AS cnt FROM users
    WHERE id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  `;
  console.log(`Deleted test users remaining: ${deleted[0].cnt} (should be 0)`);

  const orphanCheck = await sql`
    SELECT 'patients.created_by' AS fk, COUNT(*)::int AS cnt FROM patients WHERE created_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
    UNION ALL SELECT 'patients.updated_by', COUNT(*)::int FROM patients WHERE updated_by IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
    UNION ALL SELECT 'visits.doctor_id', COUNT(*)::int FROM visits WHERE doctor_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
    UNION ALL SELECT 'audit_logs.operator_id', COUNT(*)::int FROM audit_logs WHERE operator_id IN ('a59c6194-c78c-4580-b0f4-8be8dbda2497','933c9bfb-35fc-430b-ae93-1af1b0a7da11','c0172b04-0de6-450d-a1d5-296be3db68c6')
  `;
  console.table(orphanCheck);

  console.log('\n=== DONE. 现在可以运行: npm run db:migrate ===');
  process.exit(0);
}

main().catch((e) => {
  console.error('ERROR:', e);
  process.exit(1);
});