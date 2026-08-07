# 阶段 B（RLS 行级隔离）进度笔记 —— 留给明天继续

> 目标：实现 `SECURITY_PLAN.md` 的阶段 B「RLS 行级隔离」（D1 已定：enterprise 跨机构只读）。
> 本批次按约定**先在 `patients` 单表试点**，跑通「请求级 `SET LOCAL app.org_id`」模式后再铺开到其它表。

---

## 一、本批次已完成（代码已改好，已验证 + 待再次验证）

### 新增/改动文件

| 文件 | 改动 |
|------|------|
| `backend/migrations/009_rls_patients.sql` | **RLS 试点**：`patients` 表 `ENABLE + FORCE ROW LEVEL SECURITY`，建策略函数 `rls_is_root()` / `rls_effective_org()`，建 select/insert/update/delete 四策略 |
| `backend/migrations/010_rls_org_parser.sql` | **修复** `rls_effective_org()`：对非 uuid 值（如 `ROOT`）直接 `::uuid` 会抛 22P02，改为正则先过滤，非法返回 NULL（静默拦截而非 500） |
| `backend/src/services/db-scope.ts` | 新增：`requestDb(request)` 惰性 reserve 一条连接 + `BEGIN` + `SET LOCAL app.org_id`；`closeRequestDb()` 提交/回滚 + 释放 |
| `backend/src/types/fastify.d.ts` | `FastifyRequest` 增加 `rlsDb?: ReservedSql` |
| `backend/src/server.ts` | 注册 `onResponse` 钩子：按 HTTP 状态码 ≥400 → 回滚，否则提交 |
| `backend/src/routes/patients.ts` | 全部 5 个 handler 改用 `const db = await requestDb(request)` 执行 SQL（不再用全局池 `sql`） |
| `backend/src/routes/visits.ts` | `POST /complete` 的 `sql.begin` 事务开头加 `SET LOCAL app.org_id`（因为该事务会读已启用 RLS 的 `patients` 表） |

### 关键设计点（已落实）
- **请求级隔离用 `sql.reserve()` 保留单条连接 + `BEGIN` 事务 + `SET LOCAL app.org_id`**。
  事务结束（COMMIT/ROLLBACK）`SET LOCAL` 自动失效 → 连接回池干净 → **防串实例/防跨请求串号**。
- `app.org_id` 取值约定：
  - 机构账号（organizationId 非空）→ `SET LOCAL app.org_id = '<uuid>'`，本机构读写。
  - 企业账号（organizationId 为 null）→ `SET LOCAL app.org_id = 'ROOT'`，跨机构只读（ROOT 的写策略返回 false，写被静默拦截）。
  - 未设置 `app.org_id` → fail-closed（0 行，不会 500）。
- `FORCE ROW LEVEL SECURITY`：即使表 owner（herbal，即应用连库账号）也受 RLS 约束，杜绝绕过。
- 惰性 reserve：只有真正用了 RLS 的路由才占用连接，避免无谓占尽 `postgres.js max=10` 连接池。

### 已通过的直接 SQL 验证（scripts/verify-rls.ts，测后已删）
```
用例1  clinic（app.org_id=org）读写本机构           → 通过
用例2a enterprise（app.org_id=ROOT）跨机构只读      → 通过（读全量）
用例2b enterprise（app.org_id=ROOT）写被挡          → 通过（42501 行级安全违规）
用例3  未设置 app.org_id 可见 0 行（fail-closed）    → 通过（0）
```
- `npm run typecheck`、`npm run build` 均通过。
- `npm run db:migrate` 已把 009、010 应用到本地 postgres。

---

## 二、⚠️ 最重要的遗留项：onError 崩溃已修复，但**修复尚未运行验证**

**发现的 bug**：
最初在 `server.ts` 里同时注册了 `onError`（回滚）+ `onResponse`（提交）两个钩子来收尾。
运行验证时服务器崩溃：
```
FastifyError: You cannot use `send` inside the `onError` hook  (FST_ERR_SEND_INSIDE_ONERR)
```
原因：Fastify **禁止在 `onError` 钩子里 send**，且 async `onError` 里做 await DB 操作与错误处理器冲突。

**已做的修复**：删掉 `onError` 钩子，改成**只在 `onResponse` 统一收尾**，用 `reply.statusCode >= 400` 判断回滚/提交：
```ts
app.addHook('onResponse', async (request, reply) => {
  const rollback = reply.statusCode >= 400;
  await closeRequestDb(request, rollback);
});
```

**明天要做的第一件事**：重新跑起来验证这个修复是否真的解决了崩溃（当时改完后还没重启验证就收工了）。
跑法见下方「验证步骤」。若复现崩溃，回退方案见「三、回退方案」。

### ✅ 遗留项已复验通过（本次复验）

按下方「验证步骤」重新跑了一遍，**崩溃已确认解决**，无需回退：
- clinic 登录 → 200，token 正常。
- 建患者 → 201，列表可见（demo 机构视角可见该患者）。
- **GET 不存在的患者 /:id → 404，服务器不崩**（原 FST_ERR_SEND_INSIDE_ONERR 触发点）。
- enterprise 后台 `/enterprise/organizations`、`/enterprise/drugs` → 有数据、无 500。
- enterprise 访问 `/api/patients` → 业务层 403「企业账号不能直接操作诊所业务数据」（业务层 + RLS 双层防御之一；RLS 层跨机构只读见 scripts/verify-rls.ts 已跑记录）。
- 全程 `server.err.log` 为空，无 FST_ERR_SEND_INSIDE_ONERR、无其它崩溃，进程稳定存活。
- `npm run typecheck` / `npm run build` 通过；`npm run db:migrate` 幂等应用（schema_migrations 已存在）。

**结论**：`onResponse` 统一收尾方案有效，正式采纳，「三、回退方案」暂不需要。

---

## 三、验证步骤（明天继续）

前置：本地 postgres 在 5432（已在跑），已迁移 009/010，seed 已跑（`clinic`/`enterprise` 账号，密码 `ChangeMe123!`）。

```powershell
cd backend
npm run build
# 启动（后台）
Start-Process -FilePath node -ArgumentList 'dist/src/server.js' `
  -RedirectStandardOutput 'server.out.log' -RedirectStandardError 'server.err.log' -PassThru
```

API 联调（重点：确认 no crash + 全流程正常）：
```powershell
# 1) clinic 登录（org=demo）
$body='{"organizationCode":"demo","account":"clinic","password":"ChangeMe123!"}'
$r=Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/auth/login' -Method Post -ContentType 'application/json' -Body $body
$token=$r.accessToken
$h=@{ Authorization="Bearer $token" }

# 2) 建患者 → 应 201
Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/patients' -Method Post -Headers $h -ContentType 'application/json' -Body '{"name":"测试甲","sex":1,"phone":"13900001111"}'
# 3) 列表 → 应看到刚建患者
Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/patients' -Method Get -Headers $h
# 4) 不存在的患者 GET /:id → 应 404 且**不崩**
Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/patients/00000000-0000-0000-0000-000000000000' -Method Get -Headers $h

# 5) enterprise 登录，测后台接口不空、不大面积 500
$body2='{"organizationCode":"enterprise","account":"enterprise","password":"ChangeMe123!"}'
$r2=Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/auth/login' -Method Post -ContentType 'application/json' -Body $body2
$h2=@{ Authorization="Bearer $r2.accessToken" }
Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/enterprise/organizations' -Method Get -Headers $h2   # 应有数据
Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/enterprise/drugs' -Method Get -Headers $h2          # 应有数据
```
**重点盯第 4 步**：这是之前 `reply.notFound` 触发 onError 崩溃的地方。现在走 onResponse 后应正常返回 404。

跑完后看 `server.err.log` 有没有 `FST_ERR_SEND_INSIDE_ONERR` 或其它崩溃。

以上 1/2/3/5 在修复前都验证通过过；**唯一未复验的是「崩溃是否被 onResponse 方案解决」**。

---

## 四、回退方案（如果崩溃仍在）

如果 404/4xx 路径仍崩溃，回退思路（二选一）：
1. **临时绕开（快）**：在 `onResponse` 里把 `closeRequestDb` 的调用用 `void ...catch()` 包成不阻塞/不上抛，确保它绝不影响响应发送：
   ```ts
   app.addHook('onResponse', async (request, reply) => {
     try { await closeRequestDb(request, reply.statusCode >= 400); }
     catch { /* 绝不让收尾影响响应 */ }
   });
   ```
   （`closeRequestDb` 内部已 try/catch 且 release 在 finally，理论上不会上抛，但多包一层更保险。）
2. **彻底简化**：确认 `closeRequestDb` 的 ROLLBACK/COMMIT 若任何一处不期望的行为出现，干脆把 `onResponse` 钩子也移除，改为在**每个 handler 内部**手动 `try/finally` 里 `closeRequestDb`（侵入性强，但当最后手段）。

不建议回到 `onError` 方案（Fastify 硬限制）。

---

## 五、明天铺开的后续路线（在试点稳定后）

按 `SECURITY_PLAN.md`，验证 patients 试点稳定后：
1. 把 RLS 铺到其它带 `organization_id` 的表：`visits`、`prescriptions`、`prescription_drafts`、`app_settings`、`treatment_items`、`audit_logs`、`enterprise`(暂无 org) 等。
2. 逐个把用到这些表的 handler 换成 `requestDb(request)`，**逐路由联调**，每改一个就重点排查「该路由及其 join 的表是否被 RLS 影响」。
   - 重点坑：某个 handler 在 `sql.begin(tx=>...)` 里 join 了已启用 RLS 的表时，要在该事务开头 `SET LOCAL app.org_id`（visits.ts 已示范）。
3. 全部铺完后，更新 `SECURITY_PLAN.md`：把「阶段 B」勾为完成，写交付记录。
4. 补充自动化测试（`backend/tests` 里加 RLS 隔离用例）。

---

## 六、小提醒 / 顺手清理
- 运行验证时产生的 `server.out.log` / `server.err.log` / 临时脚本，今天已删掉 / 停掉节点进程。
- `dist/` 是 build 产物，`npm run build` 会重生成。
- `backend/src/routes/patients.ts` 里部分中文在中端端显示乱码是 PowerShell 控制台编码导致，**数据本身正确**，别被吓到。
- 本地 postgres 里我删光了 demo 机构的测试患者（现在 0 行），不影响功能。
