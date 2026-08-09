// 只读诊断：使用与 migrate.ts 完全相同的连接方式
import { sql, closeDatabase } from '../src/db.js';

async function main() {
  // 服务器信息
  const [info] = await sql`
    SELECT version(), current_database() AS db, current_user AS usr,
           inet_server_addr() AS host, inet_server_port() AS port,
           pg_postmaster_start_time() AS started_at
  `;
  console.log('=== 数据库连接信息 ===');
  console.log(JSON.stringify(info, null, 2));

  // 所有企业账号
  const users = await sql`
    SELECT id, account, name, role, organization_id, enabled, created_at
    FROM users WHERE organization_id IS NULL ORDER BY created_at
  `;
  console.log('\n=== 所有 organization_id IS NULL 账号 ===');
  console.table(users);

  // 确认4个账号
  const count = await sql`SELECT COUNT(*)::int AS cnt FROM users WHERE organization_id IS NULL`;
  console.log(`\n共计: ${count[0].cnt} 个企业账号`);

  await closeDatabase();
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});