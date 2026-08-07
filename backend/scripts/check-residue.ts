// 检查测试库是否有残留测试数据（drfv_*/draftorg_*/sched_*/fin_* 机构、rls_probe 审计行）。
// 用法：DATABASE_URL 指向测试库。
const url = process.env.DATABASE_URL ?? '';
if (!url.includes('test')) {
  console.error('ABORT: 此脚本仅用于测试库（DATABASE_URL 须含 "test"）。');
  process.exit(1);
}
import postgres from 'postgres';
const sql = postgres(url, { max: 1 });

await sql.begin(async (tx) => {
  await tx.unsafe(`SET LOCAL app.org_id = 'ROOT'`);
  const [orgs] = await tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM organizations
    WHERE code ~ '^(drfv_|draftorg_|sched_|fin_)'`;
  const [users] = await tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM users
    WHERE account ~ '^(drfdoc_|sched_|finuser_)'`;
  const [patients] = await tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM patients`;
  const [drafts] = await tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM prescription_drafts`;
  const [probe] = await tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM audit_logs WHERE action = 'rls_probe'`;
  const [auditTotal] = await tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM audit_logs`;
  console.log('residue audit:');
  console.log('  test orgs (drfv_/draftorg_/sched_/fin_):', orgs?.n ?? 0);
  console.log('  test users (drfdoc_/sched_/finuser_):', users?.n ?? 0);
  console.log('  patients total:', patients?.n ?? 0);
  console.log('  prescription_drafts total:', drafts?.n ?? 0);
  console.log('  rls_probe audit rows:', probe?.n ?? 0);
  console.log('  audit_logs total:', auditTotal?.n ?? 0);
});
await sql.end({ timeout: 5 });

