# RLS 铺开 —— 接续文档（新 session 从这里继续）

> 用途：跨 session 接续工作。新 session 先读本文件 + `PHASE_B_RLS_PROGRESS.md` + 相关源代码，再继续动工。
> 🚨 **先读「一点五、本次 session（2026-08-04）关键修复」**，再看下面章节。

---

## 一点五、本次 session（2026-08-04）关键修复（勿重复做 / 勿回退）

### ⚠️ 认知修正（推翻旧假设）：`audit_logs` FORCE 后，`writeAudit` 走全局 `sql` 会 **抛 42501 → 500**，**不是**"静默丢审计行、不崩"！
- 旧文档在「四」里写"可能被拦或写到错误上下文"——**实测是写操作直接 500**。INSERT 违反 FORCE RLS（全局连接无 `app.org_id`）→ 抛 `PostgresError 42501`。
- 后果波及：`settings / treatments / drafts / formulas / catalog` 的写操作全部 500（它们主表未 FORCE，但共享的 `audit_logs` 已 FORCE）。

### 已改动文件（均已 typecheck + 运行时验证）
| 文件 | 改动 |
|------|------|
| `backend/src/services/db-scope.ts` | `requestDb(request, orgOverride?)` 增加可选第 2 参（登录时 authUser 未就绪，需显式传待登录用户机构号）。默认仍 `request.authUser?.organizationId ?? null`。 |
| `backend/src/routes/auth.ts` | 修复登录 500：login 用 `requestDb(request, user.organizationId)`；`change-password`、`revoke` 用 `requestDb(request)`；三处 `writeAudit` 传对应 `db`。`logout` 不写审计未动。 |
| `backend/src/routes/organizations.ts` | 补完 typecheck 报错（`Cannot find name 'sql'`）：`GET/PATCH /current` 改 `requestDb(request)`，`writeAudit` 改传 `db`。 |
| `backend/src/routes/treatments.ts` | 4 个 handler 全改 `requestDb`，`writeAudit(db, …)`。（曾严重 mangle，最终用 PowerShell here-string 整文件重写，当前正确） |
| `backend/src/routes/settings.ts` | GET 列表/单 key/PUT 改 `requestDb`，`writeAudit(db, …)`。 |
| `backend/src/routes/drafts.ts` | 全部 handler 改 `requestDb`，`writeAudit(db, …)`。 |
| `backend/src/routes/formulas.ts` | 改 `requestDb`；`saveFormula` 由「内部 `sql.begin(tx=>…)`」重构为「接收 `db` 直接执行」（不再嵌套独立事务，共享 requestDb 事务 + RLS 作用域），签名加 `db`。 |
| `backend/src/routes/catalog.ts` | GET + 两个 PUT 改 `requestDb`；`loadPatientPriceMultiplier` 加 `db` 参；两处 `writeAudit(db, …)`。 |

### 运行时验证（全部通过）
- clinic 登录 200；建患者 201；`POST /visits/complete` 201（写 visits/prescriptions/audit_logs 全 FORCE）；处方列表/详情/作废/负载、接诊详情、统计 summary 非空；
- **treatments / settings / drafts / formulas / catalog 写操作现在 200/201**（此前 500）；
- clinic `GET /audit-logs` count=26（审计可见，writeAudit 走 requestDb 生效）；
- enterprise：登录 → organizations / processing-orders / finance/monthly / audit-logs 全 200 有数据（ROOT 旁路生效）；
- 不存在 patient/visit/prescription → 404 不崩；`server.err.log` 空、进程稳定。

### 伺服/环境状态（交接时）
- server 正在跑（`node dist/src/server.js`，PID 见运行终端），`dist/` 已 build，typecheck 通过，migration 011 已应用，seed 已跑。
- ⚠️ backend 根目录有**孤立残留** `backend/prescriptions.ts`（旧处方路由副本，非 `src/routes/` 那份，未被引用）——死代码，可安全删除（本次未动，仅备注）。
- 第 4 步「应用迁移 + 验证」已实质完成。

---

---

## 一、最终决策（已由用户拍板，勿再重议）

1. **企业账号 `enterprise_admin` 统一全权旁路** —— 开发者管理场所，能读写一切。**不拆角色**，不加只读运营（曾考虑拆分，用户最终否定）。
2. **企业边界 = 控制谁能登录企业后台 + 审计留痕**，技术层不限；企业账号可创建多个（彻底放开）。
3. **RLS 策略**：
   - `app.org_id = 'ROOT'`（企业）→ **读写全放行**（原本 009 里是"只读"，011 已改为全放行）。
   - `app.org_id = <机构 uuid>`（诊所）→ 仅本机构读写。
   - 未设置 → fail-closed（0 行，不 500）。
4. **豁免表（不上 FORCE）**：`users`、`organizations`、`sessions`、`drugs`、`visit_completion_idempotency`。
5. **上 FORCE**：`patients`(已做)、`visits`、`prescriptions`、`audit_logs`、`prescription_drafts`、`processing_orders`、`treatment_items`、`common_formulas`、`organization_drug_prices`。
6. **不单独上（无 org 列，靠父表）**：`prescription_items`、`visit_treatments`、`common_formula_items`。
7. **分批推进，每批验证**（clinic 读写、enterprise 读写、不崩、不空表）。

---

## 二、当前已完成的工作（别再重复做）

### 已创建 migration：`backend/migrations/011_rls_rollout_visits_prescriptions_audit.sql`
- 重定义 `rls_is_root()`（ROOT 判断）语义：现同时用于读写放行。
- 重定义 `rls_effective_org()`：合法 uuid 才返回，否则 NULL。
- **第一批**：对 `visits`、`prescriptions`、`audit_logs` 三表 `ENABLE + FORCE ROW LEVEL SECURITY`，部署 select/insert/update/delete 策略，每策略 `rls_is_root() OR organization_id = rls_effective_org()`。
- `audit_logs` 特殊：`organization_id` 可 NULL，策略为 `rls_is_root() OR (organization_id IS NOT NULL AND organization_id = rls_effective_org())`。
- 已清理掉误加的 `rls_any_visible()` 函数。

### 已改路由：`backend/src/routes/prescriptions.ts` ✅（已通过 typecheck）
- import 增加 `requestDb`。
- 4 处全局 `sql` → `requestDb(request)` 的 `db`：
  1. `GET /`（列表）
  2. `GET /:id/production-payload`（两处 select，含 items）
  3. `GET /:id`（详情，items + treatments）
  4. `POST /:id/void` —— **把 `sql.begin(tx=>…)` 改成直接 `requestDb` 的 `db`**（因 requestDb 已在请求级事务内 SET LOCAL，onResponse 统一提交/回滚，不再嵌套 begin）。
- ⚠️ 期间 tool 调用被 mangle 造成 import 路径(`dcontope.js`)和 void handler 被破坏，**已修复**：import 已改回 `db-scope.js`，void handler 已完整重写为 `requestDb` 版本、补齐结尾 `});};`。
- ✅ **`npm run typecheck` 已通过**，无类型/syntax 错误。别再改此文件该部分。
> ✅ 已完成运行时验证（clinic + enterprise 全通过，见「一点五」）。

### ✅ 已创建 migration：`backend/migrations/012_rls_rollout_drafts_orders_treatments.sql`（本次 session 2026-08-05 完成）
- 对 `prescription_drafts` / `processing_orders` / `treatment_items` / `common_formulas` / `organization_drug_prices` 五张表 `ENABLE + FORCE ROW LEVEL SECURITY`，每表部署 select/insert/update/delete 四策略，策略沿用 `rls_is_root() OR organization_id = rls_effective_org()`。
- 这五张表 `organization_id` 均为 NOT NULL，策略与 011 的 visits/prescriptions 完全一致，不涉及 audit_logs 那种 NULL 处理。
- 子表 `common_formula_items` / `processing_order_events`（无 org 列）**不上 FORCE**，靠父表约束。
- ✅ 已应用（schema_migrations 已记录 012）；typecheck / build 通过。`rls_is_root()` / `rls_effective_org()` 复用 009~011，未重复创建。
- ✅ 全量运行时验证通过（本次 session）：
  - clinic：drafts 创建 201+列表、formulas 创建 201+列表、treatments 创建 201+列表、catalog 价格（organization_drug_prices）写入成功。
  - enterprise（ROOT 旁路）：organizations（join prescriptions）、org 价格读/写、processing-orders、finance/monthly（join prescriptions+prescription_items）、audit-logs 全 200 有数据。
  - 隔离性（SQL 级 countWith）：机构 001 与 demo 互不可见、各见己有、ROOT 全量、未设置 app.org_id → fail-closed 全 0 且不 500。
  - 4xx（不存在的 resource → 404）不崩，`server.err.log` 空、进程稳定（PID 见运行终端）。
- ⚠️ 验证时在 demo 机构新增了测试数据（治疗项目、常用方、草稿、一条药品患者单价）。属开发测试数据，如需上线前清理可删 / 或保留作演示。
- ⚠️ `visits.ts` `POST /complete` 用 `requestDb(request)` 的 db（已 SET LOCAL 本机构 org），事务内插入 `processing_orders` 走 RLS 放行，无需额外改动（该表 FORCE 后仍正常）。

---

## 三、下一步待办（按序）

> ✅ 第 1~4 步已在本次 session（08-04）完成（audit-logs / visits 改 requestDb、enterprise 接 ROOT、migration 011 应用 + 全量验证）。**第 5 步（012 FORCE 铺开）也已在本次 session（08-05）完成并验证。** 下面标记为 ✅ 的可全部跳过。

### 第 5 步：后续批次（已完成 012，剩余子项待定）
- 阶段 B 目标表已全部 FORCE 并验证。可能的后续见下方小字。

---

## 四、注意事项 / 坑

- **FORCE 后全局 `sql` 查询 FORCE 表 = 读到 0 行**（因应用连接角色无 `BYPASSRLS`，且无 `app.org_id` 上下文）。这是最常见的"静默空数据"坑。
- `writeAudit` 用的是传入的 db：必须是 `requestDb` 的 db（同一作用域），不能混用全局 `sql`，否则 audit_logs 写入可能因 FORCE 被拦或写到错误上下文。
- `visits.ts` `loadPricingRule` 读 `app_settings`（豁免表），用 requestDb 亦可。
- `prescriptions.ts` void 已改，别在后续 session 里重复改。
- enterprise 管理员若需要"以某机构身份"做定向写，当前 `requestDb` 只支持 ROOT 或自机构；如需 enterprise 对任意机构定向写，可能要给 `requestDb` 加参数（暂未做，看业务是否需要）。

---

## 五、迁移文件命名记录（沿用 schema_migrations 幂等）
- `011_rls_rollout_visits_prescriptions_audit.sql`（已建，第一批）
- `012_rls_rollout_drafts_orders_treatments.sql`（已建，第二批，含 prescription_drafts/processing_orders/treatment_items/common_formulas/organization_drug_prices）
- 阶段 B 已全部 FORCE 目标表；后续若要铺 app_settings / 补测试，另开 013。
