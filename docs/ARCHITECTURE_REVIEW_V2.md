# 中药电子开方系统 · 架构二次核验报告（V2）

> 性质：对上一版架构审查（未成文）的修订核验。基于源码逐行走查
> （`backend/src/**`、`backend/migrations/**`、`DEPLOY.md`），未修改任何代码。
> 所有结论标注：
> - **A** 已由源码确认
> - **B** 需压测/运行数据确认
> - **C** 架构建议而非现有漏洞
> - **D** 上一版判断错误（已更正）
>
> 适用范围：50 家诊所长期运行目标。作为后续整改措施的依据。

---

## 〇、最重要的全局确认（先读）

**全局 `sql` 连接池仅在三个源文件出现**：
- `backend/src/auth.ts` —— 读取豁免表 `sessions` / `users`，发生在 `requestDb` 之前（登录前置鉴权）
- `backend/src/services/db-scope.ts` —— `requestDb()`/`closeRequestDb()` 本身（`sql.reserve()`）
- `backend/src/services/processing-scheduler.ts` —— 后台任务，自行 `reserve()` + 显式 `SET LOCAL 'ROOT'`

**没有任何业务路由直接用全局连接访问 RLS 业务表。** 因此当前不存在"同一请求的业务查询脱离 `requestDb`、跑到另一条无租户上下文连接上"的代码路径。**A**

---

## 一、连接池（原判断更正）

**结论：D + B**

- 上一版"`sql.max=10` 只代表并发可能排队，不等于第 11 个请求失败" —— **接受**。
- `db.ts`：`sql = postgres(..., { max: 10, idle_timeout: 20, connect_timeout: 10 })`。
  - `connect_timeout: 10` 是 TCP **建连**超时（秒），**不是**连接池排队超时。
  - postgres.js 池满时**排队等待空闲连接**，无默认排队上限 → 不会因"第 11 个请求"立刻失败，而是**排队阻塞、延迟累积**。
- 每个 `requestDb()` `sql.reserve()` 独占一条连接，**持有到 `onResponse`**（`closeRequestDb` COMMIT/ROLLBACK + release）。业务为**短事务**。
- **结论**：真实风险是"池被并发排满 → 延迟变长"，而非硬失败。**当前无压测数据，不能断定 50 家触顶，也不能盲目建议调到 30~50。** 需先采集池占用指标（`pg_stat_activity` state=active 计数）+ 真实压测后再决定。

**证据索引**：`backend/src/db.ts`、`backend/src/services/db-scope.ts`、`backend/src/server.ts`（onResponse→closeRequestDb）。

---

## 二、多实例 + RLS（原判断更正）

**结论：D（主要错误）+ C**

- **HTTP 请求由单个应用实例完整处理**，不会横跨多个实例执行 SQL —— 上一版"多实例把同一请求路由到不同实例"**错误**。**D**
- **RLS 生效边界 = "保留连接 + 该连接上的事务"**。`requestDb()` 在 `db-scope.ts` `BEGIN` 后 `SET LOCAL app.org_id`。
- **关键：全库租户上下文设置只用 `SET LOCAL`，没有任何代码用普通 `SET app.org_id`**。`SET LOCAL` 只对当前事务有效，事务 COMMIT/ROLLBACK 自动恢复，不依赖 PgBouncer `server_reset_query` 清理。**A**
  - `db-scope.ts`：`SET LOCAL app.org_id = '${value}'`
  - `processing-scheduler.ts`：`SET LOCAL app.org_id = 'ROOT'`
  - `verify020.ts`（取证脚本）：`set_config('app.org_id', ..., true)`，第三参 `true` = local，等价 `SET LOCAL`
- **多实例真实隐患（C，架构建议非现有漏洞）**：
  1. **PgBouncer transaction pooling**：事务期间绑定同一条 DB 连接，通常与 `SET LOCAL` 兼容；需验证的是"所有上下文设置均走 `SET LOCAL`"这一约束持续成立，且**异常路径始终执行 ROLLBACK + 连接释放**；不得混入普通 `SET`。当前 `closeRequestDb` 在 catch 里兜底回滚 + finally release，符合要求。**A**
  2. **多实例下后台调度任务重复执行**（如 `processing-scheduler` 每实例都跑）：当前靠 `status='cooling'` 状态条件做幂等去重，可接受，但多实例需评估是否需要分布式锁。

**证据索引**：`backend/src/services/db-scope.ts`、`backend/src/routes/auth.ts`、`backend/src/services/processing-scheduler.ts`、`backend/migrations/010`。

---

## 三、企业月度财务口径（核验 S1）

**结论：A（源确认）+ C（方向修正）**

- **企业月度 `GET /enterprise/finance/monthly` 不读财务快照表**，读的是业务表 `prescription_items` 并实时重算：
  ```sql
  FROM prescriptions p
  LEFT JOIN prescription_items pi ON pi.prescription_id = p.id
  ...
  COALESCE(SUM(pi.single_dose_g * p.doses * COALESCE(pi.settlement_unit_price, pi.patient_unit_price)),0) AS drug_settlement_amount
  ```
  它**不 join** `prescription_finance_snapshot`/`_item`，**不读**快照头 `org_total`。
- 因此它**不是**读当前 `organization_drug_prices`（实时价）。`settlement_unit_price` 在 `visits.ts` 里用 `pi.orgUnitPrice` 于接诊完成时**冻结**写入。**D（纠正"读当前价格"）**
- 但它也**不同于**财务快照的 `org_total`（`Σ org_amount`），是**独立的一套推导口径**。因此"两套报表无勾稽"这一核心结论**仍成立**，精确定位为：**同一笔处方的企业结算额在 `prescription_items`（重算）与 `prescription_finance_snapshot`（冻结 Σ org_amount）两个来源可能不一致，而企业对账用的是前者、无落库勾稽。** **A**
- **财务快照头已保存 `org_total` / `drug_org_total` / `fee_org_total`**（`014` + `finance-snapshot-builder.ts`），且被 `016` 不可变 Trigger 锁死，是**唯一可信、冻结、不可变的 org 口径**。**A**

**修正方向（C）**：让企业对账**统一改读 `prescription_finance_snapshot.org_total`** 替代 `prescription_items` 实时重算。**不要在 `prescriptions` 上再增加重复 `settlement_total` 列**（上一版建议撤回）。存量数据如需对齐，评估基于 `018` 回填数据的 baseline/迁移。

**证据索引**：`backend/src/routes/enterprise.ts`（/finance/monthly）、`backend/migrations/005`、`backend/src/routes/visits.ts`、`backend/src/services/finance-snapshot-builder.ts`、`backend/migrations/014`、`backend/migrations/016`。

---

## 四、margin >= 0（撤回）

**结论：D（撤回原建议）**

- `prescription_finance_snapshot` 明确允许 `margin_flag IN ('POSITIVE','NEGATIVE','ZERO')`（`014`）。
- `assertSnapshotConsistent` 注释：**"不含 patient>=org；负毛差合法"**。
- **允许负毛差的业务原因**：优惠、补贴、赠药、特殊合同价、舍入（逐行 rund）、以及 `patient_price_multiplier<1`（患者价低于结算价）。
- **加 `margin >= 0` CHECK 会拒绝这些合法业务单**，导致入库失败。

**修正（C）**：`margin>=0` 应作为**对账异常告警阈值**（业务层可配置），而非数据库硬约束。现有 `014` 已有恒等 `CHECK (margin = patient_total - org_total)` 与 sign 一致性约束，**足够，不要再叠加大于等于零约束**。

**证据索引**：`backend/src/services/finance-consistency.ts`、`backend/src/services/finance-snapshot-builder.ts`、`backend/migrations/014`。

---

## 五、时区（原判断细化）

**结论：D（细化）+ C**

- **字段类型全部为 `timestamptz`**（`001` 起），内部存 UTC，本身不带时区。**A**
- **冷静期用 `timestamptz` + 绝对时间**，无时区问题：
  - `visits.ts`：`cooling_until = txTimestamp + coolingMinutes*60_000`（事务绝对时间轴）
  - `processing-scheduler`：`cooling_until <= now()`
  两者均为绝对 UTC，与会话时区无关。**A**
- **真正依赖会话时区的只有 `::date` 推导**：
  - `statistics.ts`：`v.created_at::date AS day`、`p.created_at::date`（按会话时区取"当地日期"）
  - `enterprise.ts` `/finance/monthly`：`p.completed_at >= ${start}::date`
  若 DB 会话时区非业务时区，跨午夜（23:00–01:00）的单会被归到错误日期 → 日统计/月对账边界偏差。**B（需确认部署时区）/ A（语义确认）**

**修正（C，优于固定全局时区）**：不要简单全局 `SET timezone=...`。应**显式转换**：聚合查询改 `(created_at AT TIME ZONE 'Asia/Shanghai')::date`，或收敛到一个集中 `toLocalDay()` 表达式服务，把业务自然日划分显式注入，不依赖连接默认时区。

**证据索引**：`backend/migrations/001`（timestamptz）、`backend/src/routes/statistics.ts`、`backend/src/routes/enterprise.ts`、`backend/src/routes/visits.ts`。

---

## 六、users / sessions / organizations 无 RLS（重新分析）

**结论：C（从"高隔离敞口"降级为"须权衡的加固项"）**

- **应用 DB 角色 = 表 owner**：`POSTGRES_USER=herbal`、`DATABASE_URL=postgres://herbal:...`，库 `herbal_clinic OWNER herbal`。owner 默认全权，**无 `BYPASSRLS`**（seed/migration 未建 BYPASSRLS 角色）。**A/C**
- **登录前无租户上下文**：`authenticate()` 读 `sessions`/`users` 时 `authUser` 尚未确定。若强行把这两表 FORCE RLS，登录前置鉴权阶段会 fail-closed 读不到 user，**登录本身会被破坏**。这是不能简单 FORCE 的**真实技术原因**。**A/C**
- **企业跨组织管理**：`/enterprise/organizations`、`/organizations/:id/users` 需列出全部诊所，依赖 ROOT 跨组织能力。纳入 RLS 需 ROOT 匹配策略。**A**
- **查询未统一过受控 repository**：业务路由直接 inline `db\`...\``SQL，无 repository 层。"靠 repository 集中控制 org filter"不成立；目前靠"每个 route 手写 `organization_id=${org}`"。经逐一核对现有路由均带 org 条件（`A`），但这是**约定式**，新增路由漏写即无 DB 兜底。**C**

**修正判断**：并非"三张表全部 FORCE RLS"就对。`sessions` 是登录态载体、不含业务数据，隔离价值低；`users` 含 PII 但承担登录查询与企业跨组织管理，不宜直接 FORCE。更务实的是**应用层加固**：返回字段白名单/脱敏（企业视角成员列表去掉 `password_hash` 等）+ 未来新路由一律经受控函数。若真要 DB 兜底，需为 `users` 建仅 `SELECT` 策略 + ROOT 匹配，代价是登录路径要改造成"先建临时上下文"，**开销大、收益需权衡，非阻断**。**C**

**证据索引**：`docker-compose.yml`、`backend/.env`、`DEPLOY.md`、`backend/src/auth.ts`、`backend/src/routes/enterprise.ts`。

---

## 七、enterprise_admin root 权限（区分管理 vs 不可变数据）

**结论：C（既有机制确认）+ 明确需补项**

- **跨机构管理 = 产品设计**（组织/用户/价格/订单/对账/审计），RLS ROOT 旁路在此是特性而非漏洞。**A**
- **"可修改不可变财务数据"不成立**：财务快照三表 + `settlement_batch_items` + `processing_order_events` + `finance_operation_log` + `pricing_policy_version` 全部被 `016` `finance_immutable_guard()` **BEFORE UPDATE/DELETE** Trigger 锁死，**连 owner/ROOT 也无法 UPDATE/DELETE**（Trigger 不受 RLS/角色限制）。**A**
- **真正可被 ROOT 影响的是可变业务表**（机构 enabled、用户密码、机构结算价、药品结算价）—— 均为常规管理操作，`pricing_policy_version` 亦不可变（只能新建版本）。**A**
- **缺失的安全控制（C，架构建议非现有漏洞）**：
  - 无 MFA / step-up auth / 重复认证（`auth.ts` 仅 JWT）
  - 重置密码/停用机构/调结算价**无二次确认**
  - **无"至少保留一名有效 enterprise_admin"保护**（比诊所更空，见第十节）

**修正建议（C）**：ROOT 写能力本身是设计；重点是加**高风险企业操作的安全控制**（调价/停用/重置密码加 step-up 或二次确认）+ **最后一名 admin 保护**。不可变财务数据已有 016 兜底，无需改。

**证据索引**：`backend/src/services/processing-state.ts`、`backend/migrations/016`、`backend/src/routes/enterprise.ts`、`backend/src/auth.ts`。

---

## 八、prescription_no 碰撞概率（原判断夸大）

**结论：D（从主要风险移除）**

- `visits.ts`：`prescriptionNo = ${dateStamp}-${visit.id.slice(0,8)}-${index+1}`，`visit.id = randomUUID()`，8 位前缀 = **32 bits 随机**。
- **唯一约束按机构生效**：`001` `UNIQUE (organization_id, prescription_no)`。只比较**同机构、同一天**内不同 visit 的前缀碰撞。
- **概率（生日问题）**：同机构同日 n 个 visit 共享 32-bit 前缀 ≈ n²/(2×2³²)。即便某机构一天 1000 单（巨量），P ≈ 10⁶/8.6×10⁹ ≈ **0.012%（约 1/8300 天）**。极低概率，且命中时被 `UNIQUE` 捕获回滚，**不产生脏数据**。
- **结论**：列为主要风险不成立。实际影响仅是极偶发回滚 + 重试；"展示号非全局唯一"属展示设计（C）。后续若有需要改为 DB sequence 做内部唯一标识，也仅是为消除展示歧义，**非修复崩溃**。

**证据索引**：`backend/src/routes/visits.ts`、`backend/migrations/001`。

---

## 九、中台提交链路与备份恢复（确认 + 区分）

### 9.1 中台提交是否仍为占位 —— **A（确认，占位）**
`processing-orders.ts` `POST /:id/action` submit 分支写死：
```sql
UPDATE processing_orders SET status='submission_failed', submission_error='生产接口尚未配置' WHERE id=${id}
...
return reply.code(503).send(...)
```
无真实网关调用。**A**

### 9.2 outbox / 幂等 / 重试 / 回调验签 / 定时对账 —— **A（均不存在）**
- 无 outbox 表、无回调端点、无 `external_order_no` 回填逻辑（字段存在但未用）、无重试、无定时对账任务。`processing-scheduler.ts` 仅做冷静期推进，与中台无关。
- **注意区分**：`visits.complete` 的客户端幂等（`visit_completion_idempotency`，`007`）已实现且良好——那是"防重复开方"的幂等，**不是**"中台提交"的幂等。两者勿混淆。**A**
- 这些在真实对接前**全缺**（S3，阻断级）。**A**

### 9.3 备份 / PITR / 恢复演练 —— **A（文档规划）/ B（未执行验证）**
- `DEPLOY.md` 有每日 `pg_dump` + "必须做恢复演练"提示。
- 但无 WAL/PITR 配置（`pg_dump` 非 `pg_basebackup`/持续 WAL 归档），`DEPLOY.md` 自标"最多丢 24h"。无异地备份、无恢复演练留痕。**B/C（上线执行硬项）**

**证据索引**：`backend/src/routes/processing-orders.ts`、`backend/migrations/007`、`backend/src/services/processing-scheduler.ts`、`DEPLOY.md`。

---

## 十、最后一名 enterprise_admin 保护 —— **A（确认，无保护）**

`enterprise.ts` `PATCH /users/:id` 可把唯一可用 admin `enabled=false`，**无"至少保留一名"约束**。
- 对比诊所侧 `members.ts` 有 `if (id === operator.id && input.enabled === false) return reply.conflict('不能停用当前登录账号')`——只保护"当前登录"。
- 企业侧连"当前登录不可停用"的保护都**没有**。**A**
- 这是 H5 里最有价值的修复点之一。**A**

**证据索引**：`backend/src/routes/enterprise.ts`、`backend/src/routes/members.ts`。

---

## 十一、草稿 patientId 校验与审计日志 RLS（确认）

### 11.1 草稿 patientId 缺同机构校验 —— **A（确认，真实漏洞）**
`drafts.ts` `POST /` & `PUT /:id`：直接写 `patient_id=${input.patientId ?? null}`，**无 `SELECT ... FROM patients WHERE id=... AND organization_id=...` 校验**。
- 对比 `visits.ts` `buildVisitCompletion` 对 patient 有 `AND organization_id=${organizationId}` 校验。
- 草稿有 FORCE RLS（org 取本机构），但 `patient_id` 是客户端任意 uuid，可指向他机构患者 → **数据挂靠污染**。低工作量高价值，建议优先补（H2）。**A**

### 11.2 audit_logs 允许业务账号 UPDATE/DELETE —— ✅ **已修复（migration 020）**
- `migration 011` 曾对 `audit_logs` 建了 `_update`/`_delete` 策略，写口径为"ROOT 或本机构"，使**诊所账号**可对本机构审计行 UPDATE/DELETE，削弱审计完整性。
- **✅ 已修复**：`migration 020_audit_logs_remove_update_delete_rls.sql` 将 `audit_logs` 的 UPDATE/DELETE 收紧为**仅 ROOT 可写**（`USING (rls_is_root())`）。诊所账号（机构 uuid 上下文）无法再经 RLS 改/删审计行 ✓；ROOT/维护可清理审计行（**保留测试清理与数据库维护逃生口**，避免 FORCE RLS 下"无策略 → 连 ROOT 也无法删 → 测试永久残留"）。
- 参照既有"仅维护可写"模式（migration 015 的 `pricing_policy_version`）。
- 验证：`backend/scripts/verify-audit-rls.ts` 实测——ROOT 上下文 DELETE 审计行返回 1 行（可清理），诊所机构上下文 DELETE 返回 0 行（被拒）；`tests/draft-org-validation.test.ts` 清理无残留。

**证据索引**：`backend/src/routes/drafts.ts`、`backend/src/routes/visits.ts`、`backend/src/routes/audit-logs.ts`、`backend/migrations/011`、`backend/migrations/020`、`backend/migrations/015`（对照 ppv 模式）。

---

## 十二、修订后整改优先级（按实际价值）

按**已源码确认**的高价值项优先：

1. **中台提交链路**：Outbox、幂等、重试、回调验签、定时对账 —— A，阻断级，真实对接前必修。
2. **企业月度财务统一改读不可变财务快照 `org_total`**，替代 `prescription_items` 实时重算 —— A/C，消除两套口径无勾稽。
3. **草稿 `patientId` 同机构校验** —— A，低工作量高价值。
4. **删除 `audit_logs` 的 UPDATE/DELETE RLS 对诊所账号的放行**（并同步文档）—— ✅ 已完成（migration 020，UPDATE/DELETE 收紧为 ROOT-only）。
5. **最后一名 `enterprise_admin` 保护** —— A，真实缺口。
6. **企业调价 / 停用机构 / 重置他人密码增加重新验密或 step-up authentication** —— C。
7. **修复统计/月对账的 `::date` 时区日期转换**（显式 AT TIME ZONE）—— C。
8. **做真实压测后再决定连接池大小**（不盲目 30~50）—— B。
9. **上线前落实备份、PITR、恢复演练** —— B/C，部署执行硬项。

> 更早被定级的事项处置：
> - `prescription_no` 碰撞 —— D，从主要风险移除，仅作展示号设计备注。
> - `margin >= 0` 数据库约束 —— D，撤回，负毛差为合法业务态。
> - `users/sessions/organizations` 直接 FORCE RLS —— C，改为须权衡的应用层加固，非阻断。
> - 多实例"跨实例路由" —— D，纠正为不存在。
> - 连接池"第 11 个请求失败" —— D，纠正为排队延迟，需压测。

---

## 十三、证据索引汇总

| 维度 | 关键文件 |
|---|---|
| 全局连接池使用点 | `backend/src/auth.ts`、`src/services/db-scope.ts`、`src/services/processing-scheduler.ts` |
| 连接池配置 | `backend/src/db.ts` |
| 请求级事务/RLS | `backend/src/services/db-scope.ts`、`backend/src/server.ts` |
| 租户上下文 SET LOCAL | `db-scope.ts`、`processing-scheduler.ts`、`verify020.ts` |
| 企业月度财务 | `backend/src/routes/enterprise.ts`（/finance/monthly） |
| 财务快照构造/一致/舍入 | `src/services/finance-snapshot-builder.ts`、`finance-consistency.ts`、`finance-rounding.ts`、`finance-query.ts` |
| 财务表结构与约束 | `migrations/014`（含 margin 负值 CHECK）|
| 财务不可变 Trigger | `migrations/016` |
| 财务 RLS | `migrations/015` |
| 业务表结构 | `migrations/001`、`005`（settlement_unit_price）、`007`（幂等）、`008`（sessions）|
| 核心时序字段/冷静期 | `migrations/001`、`src/routes/visits.ts`、`processing-scheduler.ts` |
| 统计 `::date` | `backend/src/routes/statistics.ts` |
| 草稿校验 | `backend/src/routes/drafts.ts` |
| 审计日志 RLS | `migrations/011`、`migrations/020`、`src/routes/audit-logs.ts`、`scripts/verify-audit-rls.ts` |
| 企业/成员 admin 保护 | `backend/src/routes/enterprise.ts`、`members.ts` |
| 备份/部署 | `DEPLOY.md` |

---

*文档版本：V2（二次核验修订版）。基于源码审查，未改代码。*
