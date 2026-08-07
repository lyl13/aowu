# 014/015 Migration · Session 交接（新会话请先读本文件）

> # ⚠️ DEPRECATED （本文件已过时）
>
> 本文件记录的是 014/015 阶段的旧进度快照与 016 的旧设计草稿，**部分内容已失效**。
> 财务快照安全模块（014 / 015 / **015a** / **016**）现已**全部完成并验证**。
>
> **请以最新文档为准：👉 `docs/014-016_财务快照安全模块完成记录.md`**
>
> 本文保留仅作历史上下文参考；下文对已失效状态做了 ⚠️ 标记。

---

> 用途：因本会话多次卡死/挂起，为下一个 session 提供接续指引。
> 业务项目：中药电子处方系统，`backend/`（TypeScript + Fastify 5 + PostgreSQL）。

---

## 一、当前进度快照

- ✅ **014 财务快照基表**：`backend/migrations/014_finance_snapshot_tables.sql` 已生成并**应用成功**（9 张表：pricing_policy_version / prescription_finance_snapshot / _item / _fee / finance_snapshot_event / finance_adjustment / settlement_batch / _items / finance_operation_log）。
- ✅ **015 RLS**：`backend/migrations/015_finance_rls.sql` 已生成并**应用成功**；9 张表全部 `ENABLE + FORCE ROW LEVEL SECURITY`，策略挂载正确（已用 verify015.ts 确认结构，verify015c.ts 确认行为）。
- ✅ **016 已完成并验证**，详情见 `docs/014-016_财务快照安全模块完成记录.md`。（⚠️ 旧状态「016 尚未开始」已失效）
- ⚠️ **新增 `015a_finance_ppv_insert_fix.sql`**（本文件未记载）：修复 `pricing_policy_version` INSERT 权限，详情见最新文档。
- ⏳ **017 索引 / 018 回填 / 019 视图 / 020 service**：未开始（仍有效）。

---

## 二、016 设计（下一步要做的）

> ⚠️ DEPRECATED：本节为 016 的旧设计草稿，016 已按此实现并验证（实际迁移文件为
> `016_finance_immutable_trigger.sql`——本文件所述文件名 `016_finance_protection.sql` 已变更）。
> 仅保留作历史参考。

按 014.2/015 冻结设计，016 负责「财务事实不可变」数据库保护：

| 表 | 禁止 | 放行 |
|---|---|---|
| `prescription_finance_snapshot`（头） | 所有金额列 UPDATE | `status`、`data_quality_level` |
| `prescription_finance_snapshot_item` | 单价/金额/数量/seq/drug_id 等全部 UPDATE | （无） |
| `prescription_finance_snapshot_fee` | 全部金额/unit 价/quantity UPDATE | （无） |
| `finance_snapshot_event` | UPDATE + DELETE（只追加） | （无） |
| `finance_adjustment` | `patient_delta/org_delta/type` UPDATE + 一切 DELETE | `status` + 审批字段（approved_by/at、rejected_*、cancelled_*） |
| `settlement_batch_items` | 全部金额 UPDATE（写入即冻结）+ DELETE | （无） |
| `finance_operation_log` | UPDATE + DELETE（只追加） | （无） |
| `pricing_policy_version` | UPDATE + DELETE | （无，建后不可改） |

实现：`CREATE OR REPLACE FUNCTION finance_immutable_guard()` + 每表 `BEFORE UPDATE` / `BEFORE DELETE` 触发器，逐表 allowlist，幂等（`DROP TRIGGER IF EXISTS`）。输出 `backend/migrations/016_finance_protection.sql`。

---

## 三、⚠️ 卡死根因与解法（重要）

**问题现象**：清理测试数据时 `DELETE FROM organizations ...` 长时间挂起，直到 2 分钟被 kill。

**根因**：执行 `verify015b.ts`（用 `postgres({max:1})` + `sql.unsafe('BEGIN')'`）跑崩/被中断时，**留下了服务端一条 `idle in transaction` 的连接**（`BEGIN` 未 COMMIT/ROLLBACK），它持有行锁，阻塞后续 `DELETE`。

**解决方法**（新 session 第一条先做"清理遗留事务 + 残留测试数据"）：
1. 终止残留的 `idle in transaction` 会话（释放锁）。
2. 删除残留测试机构（code 形如 `v2_/v3_/wz_/vl_/tb_`）及其引用行。

直接贴下面 `cleanup_fix.ts`（用项目 `npx tsx` 跑）即可：

```typescript
// backend/cleanup_fix.ts
import 'dotenv/config';
import postgres from 'postgres';
import { config } from './src/config.js';
const sql = postgres(config.DATABASE_URL, { max: 1, transform: postgres.camel });

// 1) 终止非本级连接的 idle-in-transaction（遗留锁）
const stale = await sql.unsafe<any[]>(`SELECT pid FROM pg_stat_activity
  WHERE datname=current_database() AND state='idle in transaction'`);
for (const s of stale) {
  console.log('terminating stale pid', s.pid);
  await sql.unsafe('SELECT pg_terminate_backend($1)', [s.pid]).catch(()=>{});
}

// 2) ROOT 下清理遗留测试机构及引用
await sql.unsafe('BEGIN');
await sql.unsafe("SET LOCAL app.org_id = 'ROOT'");
await sql.unsafe("DELETE FROM pricing_policy_version WHERE organization_id IN (SELECT id FROM organizations WHERE code ~ '^(v2_|v3_|wz_|vl_|tb_)')");
const left = await sql.unsafe<any[]>(`SELECT id, code FROM organizations WHERE code ~ '^(v2_|v3_|wz_|vl_|tb_)'`);
console.log('orphans:', JSON.stringify(left));
for (const o of left) {
  try { await sql.unsafe('DELETE FROM organizations WHERE id=$1', [o.id]); console.log('del ok', o.code); }
  catch (e:any){ console.log('del skip', o.code, e?.code ?? e?.message); }
}
await sql.unsafe('COMMIT');
await sql.end({ timeout: 5 });
console.log('DONE');
```

> 之后所有验证脚本都要遵守：**用完 `BEGIN` 必须 `COMMIT/ROLLBACK`，脚本结束前 `await sql.end()`**；不要在 `max>1` 的池连接上手动 `BEGIN`（会触发 `UNSAFE_TRANSACTION`）。用 `sql.begin(async tx => {...})` 最稳妥。

---

## 四、验证脚本要点（避免再卡死）

- 结构验证（9 张表 RLS/FORCE/policies）用 `verify015.ts` —— 已通过。
- 行为验证（policy_version 隔离）用 `verify015c.ts` —— 已通过（企业默认可见=2、本机构=1、他机构=0、诊所写被拒 42501、ROOT 写成功）。
- **快照/子表隔离行为测试尚未跑通**，因为当前库 **无 patient/doctor/drug/prescription 数据**（demo 数据已清理）。子表隔离的结构正确性已由 015 的父表 EXISTS 策略 + FORCE 保证；如需行为测试，需先 seed 一条完整业务链（org+user+patient+visit+prescription+drug），**成本较高，建议可延后**。
> 当前状态：该事项已完成验证，详见 `docs/014-016_财务快照安全模块完成记录.md`。

---

## 五、遗留文件（可删）

本 session 在 `backend/` 生成了临时验证脚本，均可用完即删：
`verify015.ts`、`verify015c.ts`、`inspect.ts`、`cleanup015.ts`（或上面建议的 `cleanup_fix.ts`）。

> 迁移文件中保留：`014_finance_snapshot_tables.sql`、`015_finance_rls.sql`、`015a_finance_ppv_insert_fix.sql`、`016_finance_immutable_trigger.sql`（均为已完成成果，别删）。

---

## 六、数据库连接信息（本地验证用）

- `backend/.env`：`DATABASE_URL=postgres://herbal:change-me@127.0.0.1:5432/herbal_clinic`
- 命令：`cd backend; npm run db:migrate`、`npx tsx <script>.ts`
- 说明：`postgres` 驱动默认池 `max:10`；手动事务要 `max:1` 或用 `sql.begin`。

---

## 七、下一步建议（新 session）

> ⚠️ DEPRECATED：第 2 条「开始 016」已完成（016 + 015a 均已应用并验证），跳过。
> 最新进度见 `docs/014-016_财务快照安全模块完成记录.md`。

1. 先跑 `cleanup_fix.ts` 清掉遗留锁与残留测试数据（见第三节，防再卡）。
2. ~~开始 016~~ （⚠️ 已完成：`016_finance_immutable_trigger.sql` + `015a` 均已应用并验证）。
3. 按序 **017 索引 → 018 回填 → 019 视图 → 020 service 接入**（仍有效）。
