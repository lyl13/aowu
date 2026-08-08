# 中药电子开方系统 · 架构总览（给代码审查者 / 架构评估用）

> 本文件是**当前代码库的权威架构入口**。请优先读本文件 + `PROJECT_SUMMARY.md`，再按需深入。
> 注意：`docs/` 下部分审查/审计报告是**历史快照**，其中对"未实现/占位"的描述可能已过时。**「四、哪些旧报告已过时」**给出了对照。

---

## 一、这是什么

一套**中医诊所开方 + 企业（药企/代煎中台）管理**系统：

- **诊所端**：接诊开方（饮片）、理疗项目、历史/常用处方、患者档案、待生产代加工队列、统计、打印。
- **企业端**：诊所管理、账号、药品目录、诊所结算价、加工配送配置、生产订单、处方上传监控、财务对账、操作日志。

## 二、技术栈

| 层 | 技术 |
|---|---|
| 后端 | TypeScript + **Fastify 5** + PostgreSQL（`postgres` npm 库）+ **zod** 校验 |
| DB 多租户 | **PostgreSQL RLS（FORCE ROW LEVEL SECURITY）** + 请求级事务 `SET LOCAL app.org_id` |
| 前端 | 单文件 `download-package/index.html`（内联 HTML/CSS/JS，已对接后端 `/api/*`）+ DOMPurify |
| 认证 | JWT + HttpOnly Cookie + CSRF 双提交 + **Refresh Token 轮换** + 服务端会话吊销 |
| 部署 | nginx 反代 + HTTPS，域名 `qindiyuan.com` |
| 运行时 | Node ≥ 22，pg 17 |

## 三、目录结构

```
backend/
  src/
    server.ts          Fastify 装配：中间件/安全头/错误归一化/静态托管/后台任务
    config.ts          zod 强校验环境变量
    db.ts              postgres 连接池
    auth.ts            鉴权：authenticate / requireRole / requirePermission
    errors.ts          统一错误码系统（AppError + normalizeError）
    migrate.ts / seed.ts / retention.ts
    routes/            各业务路由（auth/patients/visits/prescriptions/...）
    services/          领域服务（pricing、finance-*、miaoying、csrf、processing-scheduler、cleanup-task、alert、desensitize）
    types/             Fastify 类型扩展
  migrations/          001~027 SQL 迁移（幂等）
  tests/               vitest 单测 / 集成测试
download-package/      前端单文件 index.html + assets
docs/                  当前有效文档 + _archive 历史归档
```

---

## 四、核心机制（当前代码的真实实现）

### 1. 多租户隔离（RLS）
- 业务表 `FORCE ROW LEVEL SECURITY`；`SET LOCAL app.org_id` 在请求级事务内设置。
- 企业账号（`organization_id IS NULL`）→ `app.org_id='ROOT'`，可跨机构读写；诊所 → 本机构读写；未设上下文 → fail-closed（0 行）。
- 豁免表：`users`/`organizations`/`sessions`/`drugs`（登录前置鉴权所需）。

### 2. 认证 / 会话
- JWT access token（HttpOnly cookie）+ CSRF 双提交。
- `sessions` 表记录每次签发；**刷新令牌**（refresh token，SHA-256 哈希存储，`026` 迁移）轮换，`POST /api/auth/refresh` 自动续期。
- 改密即失效（`token_version+1`）+ 服务端吊销会话 + 强制下线。

### 3. 审计完整性
- `audit_logs` FORCE RLS，UPDATE/DELETE 仅 ROOT 可做（`020` 迁移）。
- 普通成员所见 `detail`/`ip` 经 `services/desensitize.ts` 脱敏（手机号/地址/IP）。

### 4. 财务快照（014–020，关键设计）
- **不可变事实源**：完成接诊在事务内生成 `prescription_finance_snapshot`（head/item/fee），金额由 `finance-rounding` 单源舍入，`016` 触发器禁止改金额/删除。
- 计价来源唯一为 `pricing_policy_version`（机构两步查询，禁读 `app_settings`）。
- 企业月对账 `GET /enterprise/finance/monthly` **统一读快照 `org_total`**（冻结口径，已不再实时重算）。

### 5. 代煎 / 中台（妙应）
- `POST /api/processing-orders/:id/action` 提交时真实调用 `services/miaoying.ts`（`pushOrder`），回写 `external_order_no`/`submission_attempts` 等。
- 冷静期状态机由后台任务推进（`processing-scheduler`，每 60s + advisory lock 多实例互斥）。
- 后台清理任务（`cleanup-task`，每小时）清理过期幂等记录与会话。

### 6. 后台任务 / 扩展性
- 处理调度 + 清理任务均用 **PostgreSQL advisory lock** 实现多实例互斥，支持水平扩展。
- 监控告警：可选 `ALERT_WEBHOOK_URL`，关键失败事件推送。

### 7. 对象存储
- `POST /api/uploads`（图片/PDF 白名单）+ `/uploads` 静态托管，供 Logo/证照。

### 8. 安全加固
- Argon2 密码；登录连败锁定；首登强制改密；`requirePermission` 细粒度鉴权。
- **企业端单账号**：`027` 迁移唯一索引保证 `organization_id IS NULL` 至多一个，且触发器禁止删除/停用（逃生 GUC `app.bypass_enterprise_guard`）。

### 9. 时区口径
- 统计/月对账/审计日期过滤显式 `AT TIME ZONE 'Asia/Shanghai'`，不依赖数据库会话时区。

---

## 五、当前状态（截至打包时）

- `npm run typecheck` / `npm run build` 通过。
- 单测 66 项全绿；集成测试 `draft-org-validation.test.ts` 需独立测试库 `herbal_clinic_test`（本机未配，安全拒绝运行，**非代码 bug**）。
- git：`main`（本地新仓 `d55bd69`），工作树干净。
- **尚未真实部署上线**；中台真实回调/对账链路（S3，见下）仍未实现。

---

## 六、哪些 `docs/` 报告已过时 / 仍适用

> 排查旧报告时请以本清单为准，避免据过时结论误判架构。

| 文档 | 状态 | 说明 |
|---|---|---|
| `docs/ARCHITECTURE_REVIEW_V2.md`、`docs/上线前审计_第二轮.md` | ⚠️ **部分过时** | 其中 **S1**（财务对账实时重算）、**中台"占位/503"** 的表述对应**旧代码**，当前已修复/已真实实现。**S3**（中台回调/对账扫描缺失）**仍适用**（未做）。连接池/多实例、refresh token、对象存储等项大多已补齐。 |
| `docs/TRANSACTION_L1.md`、`docs/ERROR_CODES.md` | ✅ 仍适用 | 事务收尾规范、错误码手册 |
| `docs/处方财务快照系统设计_V3.1.1.md`、`docs/财务快照模块_Migration实施方案.md` | ✅ 仍适用（设计基线） | 财务快照设计依据 |
| `docs/_archive/**` | 历史归档 | 早期设计/会话交接，仅作上下文参考 |
