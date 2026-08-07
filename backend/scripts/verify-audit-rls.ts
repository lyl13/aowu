// 验证 020 迁移后 audit_logs 的 RLS 写保护 =「仅 ROOT 可 UPDATE/DELETE」。
// 目标：
//   1) 策略清单：SELECT/INSERT 允许 ROOT 或本机构；UPDATE/DELETE 仅 ROOT；
//   2) 行为验证（维护逃生口）：ROOT 上下文可 DELETE 审计行（测试/维护清理不残留）；
//   3) 行为验证（安全收口）：诊所机构上下文（非 ROOT）DELETE 审计行被 RLS 拒绝（0 行）。
import 'dotenv/config';
import postgres from 'postgres';
import { config } from '../src/config.js';

const sql = postgres(config.DATABASE_URL, { max: 1 });

console.log('audit_logs policies:');
const rows = await sql`
  SELECT polname, polcmd, pg_get_expr(polqual, polrelid) AS using_expr
  FROM pg_policy WHERE polrelid = 'audit_logs'::regclass ORDER BY polname;
`;
for (const r of rows) console.log(`  - ${r.polname}  cmd=${r.polcmd}  using=${r.usingExpr ?? ''}`);

const probeId = crypto.randomUUID();

// 造一行探针（ROOT 上下文）。
await sql.begin(async (tx) => {
  await tx.unsafe(`SET LOCAL app.org_id = 'ROOT'`);
  await tx`
    INSERT INTO audit_logs (organization_id, operator_id, action, target_type, target_id, detail)
    VALUES (NULL, NULL, 'rls_probe', 'probe', ${probeId}::text, '{}'::jsonb)`;
});

// behavior 1：ROOT 上下文 DELETE 应成功（维护/测试清理可用）。
const rootDel = await sql.begin(async (tx) => {
  await tx.unsafe(`SET LOCAL app.org_id = 'ROOT'`);
  return tx`DELETE FROM audit_logs WHERE target_id = ${probeId}::text RETURNING id`;
});
console.log('ROOT DELETE audit row -> returned', rootDel.length, 'row(s) (expect 1: ROOT 可清理)');

// 再造一行探针，换诊所机构上下文验证「诊所不可删」。
await sql.begin(async (tx) => {
  await tx.unsafe(`SET LOCAL app.org_id = 'ROOT'`);
  await tx`
    INSERT INTO audit_logs (organization_id, operator_id, action, target_type, target_id, detail)
    VALUES (NULL, NULL, 'rls_probe', 'probe', ${probeId}::text, '{}'::jsonb)`;
});

// behavior 2：机构（非 ROOT）上下文 DELETE 应被 RLS 拒绝 → 0 行受影响（安全收口）。
const clinicDel = await sql.begin(async (tx) => {
  await tx.unsafe(`SET LOCAL app.org_id = '00000000-0000-0000-0000-000000000000'`);
  return tx`DELETE FROM audit_logs WHERE target_id = ${probeId}::text RETURNING id`;
});
console.log('Clinic(org) DELETE audit row -> returned', clinicDel.length, 'row(s) (expect 0: RLS 拒绝诊所改审计)');

// 清理探针行（ROOT）。
const clean = await sql.begin(async (tx) => {
  await tx.unsafe(`SET LOCAL app.org_id = 'ROOT'`);
  return tx`DELETE FROM audit_logs WHERE target_id = ${probeId}::text RETURNING id`;
});
console.log('ROOT cleanup probe ->', clean.length, 'row(s) touched.');

// 断言
if (rootDel.length !== 1) { console.error('FAIL: ROOT 应能删除审计行（维护/测试清理）'); process.exitCode = 1; }
if (clinicDel.length !== 0) { console.error('FAIL: 诊所上下文不应能删除审计行'); process.exitCode = 1; }
if (clean.length !== 1) { console.error('FAIL: 探针行应被 ROOT 清理'); process.exitCode = 1; }

await sql.end({ timeout: 5 });
